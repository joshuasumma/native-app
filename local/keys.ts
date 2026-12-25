import {
  formatRecoveryKey,
  parseRecoveryKey,
  RECOVERY_SECRET_BYTES,
} from "./recoveryKey";

/**
 * The database key (decision 0015): random, and kept twice. Once behind
 * biometrics in the keystore, and once encrypted with the recovery key that
 * only the user has. A lost keystore entry looks like one that never existed,
 * so whether there is a database is recorded separately, and a new key is only
 * ever made when there is none.
 */

export interface KeyPorts {
  random(bytes: number): Promise<Uint8Array>;
  sha256(data: Uint8Array): Promise<Uint8Array>;
  /** AES-256-GCM; unseal throws on the wrong key */
  seal(key: Uint8Array, data: Uint8Array): Promise<string>;
  unseal(key: Uint8Array, sealed: string): Promise<Uint8Array>;
  /** Survives as long as the database does, holds nothing readable */
  record: {
    read(): Promise<string | null>;
    write(value: string): Promise<void>;
  };
  /** The entry only biometrics open */
  biometrics: {
    available(): boolean;
    save(value: string): Promise<void>;
    load(): Promise<string | null>;
    remove(): Promise<void>;
  };
  database: {
    exists(): Promise<boolean>;
    delete(): Promise<void>;
  };
}

export type VaultStatus =
  // Nothing yet, or a setup that was not finished
  | "new"
  | "locked"
  // Both need a restore from a backup; nothing is created over them
  | "database-missing"
  | "record-missing";

export type BiometricUnlock =
  | { key: string }
  // none: no usable entry, only the recovery key helps
  // failed: cancelled or not recognized, may be tried again
  | { key: null; reason: "none" | "failed" };

export type RecoveryUnlock =
  | { key: string }
  // typo: cannot be a recovery key; wrong: not the one of this database
  | { key: null; reason: "typo" | "wrong" };

interface VaultRecord {
  version: 1;
  // False until the database exists
  ready: boolean;
  // The database key, encrypted with the recovery key
  sealed: string;
}

const KEY_BYTES = 32;

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const isKey = (value: string | null): value is string =>
  value !== null && /^[0-9a-f]{64}$/.test(value);

const parseRecord = (text: string): VaultRecord | null => {
  try {
    const record = JSON.parse(text);
    return record?.version === 1 && typeof record.sealed === "string"
      ? record
      : null;
  } catch {
    return null;
  }
};

export class KeyVault {
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly ports: KeyPorts) {}

  async status(): Promise<VaultStatus> {
    const [text, exists] = await Promise.all([
      this.ports.record.read(),
      this.ports.database.exists(),
    ]);
    if (text === null) return exists ? "record-missing" : "new";
    const record = parseRecord(text);
    if (!record) return "record-missing";
    if (!record.ready) return "new";
    return exists ? "locked" : "database-missing";
  }

  /**
   * First start. Nothing is stored until the user has typed the recovery key
   * back, which shows that they have it.
   */
  async prepareSetup() {
    await this.demand("new");
    const secret = await this.ports.random(RECOVERY_SECRET_BYTES);
    const recoveryKey = await formatRecoveryKey(secret, this.ports.sha256);

    return {
      recoveryKey,
      /** Null if `typed` is not the recovery key shown */
      confirm: <T>(
        typed: string,
        createDatabase: (key: string) => Promise<T>,
      ): Promise<{ key: string; database: T } | null> =>
        this.oneAtATime(async () => {
          const parsed = await parseRecoveryKey(typed, this.ports.sha256);
          if (!parsed || toHex(parsed) !== toHex(secret)) return null;
          await this.demand("new");

          const bytes = await this.ports.random(KEY_BYTES);
          const key = toHex(bytes);
          const sealed = await this.ports.seal(
            await this.wrapKey(secret),
            bytes,
          );
          await this.write({ version: 1, ready: false, sealed });
          // Empty, from a setup that stopped here: its key is gone
          if (await this.ports.database.exists()) {
            await this.ports.database.delete();
          }
          const database = await createDatabase(key);
          await this.write({ version: 1, ready: true, sealed });
          await this.remember(key);
          return { key, database };
        }),
    };
  }

  unlockWithBiometrics(): Promise<BiometricUnlock> {
    return this.oneAtATime(async () => {
      await this.demand("locked");
      try {
        const key = await this.ports.biometrics.load();
        return isKey(key) ? { key } : { key: null, reason: "none" };
      } catch {
        return { key: null, reason: "failed" };
      }
    });
  }

  /** Also puts the key behind the biometrics again, e.g. a new fingerprint */
  unlockWithRecoveryKey(typed: string): Promise<RecoveryUnlock> {
    return this.oneAtATime(async () => {
      await this.demand("locked");
      const secret = await parseRecoveryKey(typed, this.ports.sha256);
      if (!secret) return { key: null, reason: "typo" };
      const record = parseRecord((await this.ports.record.read())!)!;
      let key: string;
      try {
        const wrapKey = await this.wrapKey(secret);
        key = toHex(await this.ports.unseal(wrapKey, record.sealed));
      } catch {
        return { key: null, reason: "wrong" };
      }
      await this.remember(key);
      return { key };
    });
  }

  /**
   * Best effort: without biometrics, or if the user cancels, the recovery key
   * keeps opening the database. An old entry never stays: iOS cannot overwrite
   * one of other biometrics, and keeps them when the app is removed.
   */
  private async remember(key: string) {
    try {
      await this.ports.biometrics.remove();
      if (this.ports.biometrics.available()) {
        await this.ports.biometrics.save(key);
      }
    } catch {
      // Asked again after the next unlock with the recovery key
    }
  }

  /** The recovery secret is random, so no slow key derivation is needed */
  private wrapKey(secret: Uint8Array) {
    const label = Array.from("daex:database-key:v1\0", (c) => c.charCodeAt(0));
    return this.ports.sha256(new Uint8Array([...label, ...secret]));
  }

  private write(record: VaultRecord) {
    return this.ports.record.write(JSON.stringify(record));
  }

  private async demand(wanted: VaultStatus) {
    const status = await this.status();
    if (status !== wanted) {
      throw new Error(`Not possible now: the vault is ${status}`);
    }
  }

  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const result = this.last.then(work);
    this.last = result.catch(() => {});
    return result;
  }
}
