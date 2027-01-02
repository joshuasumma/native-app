import {
  formatRecoveryKey,
  parseRecoveryKey,
  RECOVERY_SECRET_BYTES,
} from "./recoveryKey";

/**
 * The database key (decision 0015): random, and kept twice. Once behind
 * biometrics in the keystore, and once encrypted with the recovery key that
 * only the user has. If they want, a third time behind a password that works on
 * this device only (decision 0021). A lost keystore entry looks like one that never existed,
 * so whether there is a database is recorded separately, and a new key is only
 * ever made when there is none.
 */

export interface KeyPorts {
  random(bytes: number): Promise<Uint8Array>;
  sha256(data: Uint8Array): Promise<Uint8Array>;
  /** AES-256-GCM, the result as text; unseal throws on the wrong key */
  seal(key: Uint8Array, data: Uint8Array): Promise<string>;
  unseal(key: Uint8Array, sealed: string): Promise<Uint8Array>;
  /**
   * Lies next to the database, so that backups take both or neither. Holds
   * nothing readable.
   */
  record: {
    read(): Promise<string | null>;
    write(value: string): Promise<void>;
    /** Out of the way, without deleting anything */
    setAside(): Promise<void>;
  };
  /** The entry only biometrics open */
  biometrics: {
    available(): boolean;
    /** Replaces the entry; if it fails, a usable old one should stay */
    save(value: string): Promise<void>;
    load(): Promise<string | null>;
    remove(): Promise<void>;
  };
  /** The entry a password opens, on this device only */
  password: {
    exists(): Promise<boolean>;
    /** Replaces the entry; if it fails, the old one stays */
    save(password: string, value: string): Promise<void>;
    /** Slow on purpose. Null if it is the wrong one */
    load(password: string): Promise<string | null>;
    /** With the tries */
    remove(): Promise<void>;
    /** What the vault notes about wrong ones, also across restarts */
    tries: {
      read(): Promise<string | null>;
      write(value: string): Promise<void>;
    };
  };
  database: {
    exists(): Promise<boolean>;
    /** Out of the way, without deleting anything */
    setAside(): Promise<void>;
  };
}

export type VaultStatus =
  // Nothing yet, or a setup that was not finished
  | "new"
  | "locked"
  // Nothing is created over either. Without its record the biometrics may still
  // open the database; otherwise only a backup helps
  | "database-missing"
  | "record-missing";

export type BiometricUnlock =
  | { key: string }
  // none: no usable entry, only the recovery key helps
  // failed: cancelled or not recognized, may be tried again
  | { key: null; reason: "none" | "failed" };

export type RecoveryUnlock =
  // biometrics: whether they open the database from now on
  | { key: string; biometrics: boolean }
  // typo: cannot be a recovery key; wrong: not the one of this database
  | { key: null; reason: "typo" | "wrong" };

export type PasswordUnlock =
  | { key: string }
  // none: there is no password for this database
  | { key: null; reason: "wrong" | "none" }
  // Too many wrong ones: not looked at
  | { key: null; reason: "wait"; seconds: number };

export const MIN_PASSWORD_LENGTH = 8;
/** After this many wrong ones in a row every further one costs time */
const FREE_TRIES = 5;
const WAITS = [30, 60, 5 * 60, 15 * 60];

interface VaultRecord {
  version: 1;
  // False until the database exists
  ready: boolean;
  // The database key, encrypted with the recovery key
  sealed: string;
  // Hashes, to tell a wrong recovery key or a stale entry from a broken device
  keyCheck: string;
  secretCheck: string;
}

const KEY_BYTES = 32;
const BACKUP_FORMAT = "daex-backup";
const BACKUP_VERSION = 1;

/**
 * A backup carries the database key sealed with the recovery key, as the record
 * does, and the data encrypted with a key derived from the database key. So it
 * can be written without the recovery key, and opened with nothing else.
 */
export type OpenedBackup =
  | { data: Uint8Array; secret: Uint8Array }
  | {
      data: null;
      reason: "not-a-backup" | "newer" | "typo" | "wrong" | "damaged";
    };

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const fromHex = (hex: string) =>
  new Uint8Array(hex.match(/../g)!.map((byte) => parseInt(byte, 16)));

const isKey = (value: string | null): value is string =>
  value !== null && /^[0-9a-f]{64}$/.test(value);

const parseRecord = (text: string | null): VaultRecord | null => {
  try {
    const record = JSON.parse(text ?? "null");
    const complete = [record?.sealed, record?.keyCheck, record?.secretCheck];
    return record?.version === 1 &&
      complete.every((value) => typeof value === "string")
      ? record
      : null;
  } catch {
    return null;
  }
};

/** The same password from every keyboard */
const normalized = (password: string) => password.normalize("NFKC");

/** In seconds */
const waitAfter = (failed: number) =>
  failed < FREE_TRIES
    ? 0
    : WAITS[Math.min(failed - FREE_TRIES, WAITS.length - 1)];

const parseTries = (text: string | null) => {
  try {
    const { failed, until } = JSON.parse(text ?? "{}");
    return { failed: Number(failed) || 0, until: Number(until) || 0 };
  } catch {
    return { failed: 0, until: 0 };
  }
};

/** What needs closing again if the setup fails after opening */
interface Closable {
  close(): Promise<void>;
}

export class KeyVault {
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ports: KeyPorts,
    private readonly now: () => number = Date.now,
  ) {}

  async status(): Promise<VaultStatus> {
    const [text, exists] = await Promise.all([
      this.ports.record.read(),
      this.ports.database.exists(),
    ]);
    const record = parseRecord(text);
    // Without a database nothing can be lost, e.g. after a first write that
    // stopped halfway
    if (!record) return exists ? "record-missing" : "new";
    if (!record.ready) return "new";
    return exists ? "locked" : "database-missing";
  }

  /**
   * First start. Nothing is stored until the user has typed the recovery key
   * back, which shows that they have it.
   */
  async prepareSetup() {
    await this.demand("new");
    const { recoveryKey, secret, matches } = await this.newRecoveryKey();

    return {
      recoveryKey,
      /** Null if `typed` is not the recovery key shown */
      confirm: <T extends Closable>(
        typed: string,
        createDatabase: (key: string) => Promise<T>,
      ): Promise<{ key: string; database: T; biometrics: boolean } | null> =>
        this.oneAtATime(async () => {
          if (!(await matches(typed))) return null;
          await this.demand("new");

          return this.create(secret, createDatabase);
        }),
    };
  }

  /** `data` as a backup file of the database this key opens */
  async sealBackup(key: string, data: Uint8Array): Promise<string> {
    const record = parseRecord(await this.ports.record.read());
    // Otherwise the recovery key would not open what is written now
    if (
      !record ||
      record.keyCheck !== (await this.check("key", fromHex(key)))
    ) {
      throw new Error("The stored key does not belong to this database");
    }
    const { sealed, keyCheck, secretCheck } = record;
    return JSON.stringify({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      sealed,
      keyCheck,
      secretCheck,
      data: await this.ports.seal(await this.backupKey(fromHex(key)), data),
    });
  }

  async openBackup(typed: string, text: string): Promise<OpenedBackup> {
    let file;
    try {
      file = JSON.parse(text);
    } catch {
      return { data: null, reason: "not-a-backup" };
    }
    if (file?.format !== BACKUP_FORMAT) {
      return { data: null, reason: "not-a-backup" };
    }
    if (file.version > BACKUP_VERSION) return { data: null, reason: "newer" };
    const fields = [file.sealed, file.keyCheck, file.secretCheck, file.data];
    if (!fields.every((value) => typeof value === "string")) {
      return { data: null, reason: "damaged" };
    }
    const secret = await parseRecoveryKey(typed, this.ports.sha256);
    if (!secret) return { data: null, reason: "typo" };
    if (file.secretCheck !== (await this.check("secret", secret))) {
      return { data: null, reason: "wrong" };
    }
    try {
      const key = await this.ports.unseal(
        await this.wrapKey(secret),
        file.sealed,
      );
      const data = await this.ports.unseal(
        await this.backupKey(key),
        file.data,
      );
      return { data, secret };
    } catch {
      return { data: null, reason: "damaged" };
    }
  }

  /**
   * A new database that keeps the recovery key of a backup, so there is none to
   * write down. `createDatabase` fills it, and has to close it if that fails.
   */
  restore<T extends Closable>(
    secret: Uint8Array,
    createDatabase: (key: string) => Promise<T>,
  ): Promise<{ key: string; database: T; biometrics: boolean }> {
    return this.oneAtATime(async () => {
      await this.demand("new");
      return this.create(secret, createDatabase);
    });
  }

  private async create<T extends Closable>(
    secret: Uint8Array,
    createDatabase: (key: string) => Promise<T>,
  ) {
    const bytes = await this.ports.random(KEY_BYTES);
    const key = toHex(bytes);
    const record = await this.sealRecord(secret, bytes);
    // One of an earlier installation would hold another key
    await this.ports.biometrics.remove().catch(() => {});
    await this.ports.password.remove().catch(() => {});
    await this.write({ ...record, ready: false });
    // From a setup that stopped here
    if (await this.ports.database.exists()) {
      await this.ports.database.setAside();
    }
    const database = await createDatabase(key);
    try {
      await this.write({ ...record, ready: true });
    } catch (error) {
      await database.close().catch(() => {});
      throw error;
    }
    return { key, database, biometrics: await this.remember(key) };
  }

  /**
   * The way on when the database cannot be opened any more. Both files stay
   * under another name; the next start sets up anew.
   */
  startOver(): Promise<void> {
    return this.oneAtATime(async () => {
      const status = await this.status();
      if (status !== "database-missing" && status !== "record-missing") {
        throw new Error(`Not possible now: the vault is ${status}`);
      }
      if (await this.ports.database.exists()) {
        await this.ports.database.setAside();
      }
      await this.ports.record.setAside();
    });
  }

  /**
   * For a lost record, with the key from the biometrics: a new recovery key.
   * `openDatabase` has to fail if the key is not the database's.
   */
  async prepareNewRecoveryKey(key: string) {
    await this.demand("record-missing");
    const { recoveryKey, secret, matches } = await this.newRecoveryKey();

    return {
      recoveryKey,
      confirm: <T>(
        typed: string,
        openDatabase: (key: string) => Promise<T>,
      ): Promise<{ database: T } | null> =>
        this.oneAtATime(async () => {
          if (!(await matches(typed))) return null;
          await this.demand("record-missing");
          const database = await openDatabase(key);
          const record = await this.sealRecord(secret, fromHex(key));
          await this.write({ ...record, ready: true });
          return { database };
        }),
    };
  }

  /**
   * Not in the queue: a prompt that never returns must not keep the recovery
   * key from working.
   */
  async unlockWithBiometrics(): Promise<BiometricUnlock> {
    await this.demandDatabase();
    let key: string | null;
    try {
      key = await this.ports.biometrics.load();
    } catch {
      return { key: null, reason: "failed" };
    }
    return key !== null && (await this.belongs(key))
      ? { key }
      : { key: null, reason: "none" };
  }

  hasPassword(): Promise<boolean> {
    return this.ports.password.exists();
  }

  /** A new one, or another. Takes the key, so the database is open */
  setPassword(key: string, password: string): Promise<void> {
    return this.oneAtATime(async () => {
      if (password.length < MIN_PASSWORD_LENGTH) {
        throw new Error("The password is too short");
      }
      await this.demand("locked");
      if (!(await this.belongs(key))) {
        throw new Error("The stored key does not belong to this database");
      }
      await this.ports.password.save(normalized(password), key);
      await this.noteTries(0);
    });
  }

  removePassword(): Promise<void> {
    return this.oneAtATime(() => this.ports.password.remove());
  }

  unlockWithPassword(typed: string): Promise<PasswordUnlock> {
    return this.oneAtATime(async () => {
      await this.demandDatabase();
      if (!(await this.ports.password.exists())) {
        return { key: null, reason: "none" };
      }
      const { failed, until } = parseTries(
        await this.ports.password.tries.read(),
      );
      const wait = waitAfter(failed) * 1000;
      const left = until - this.now();
      if (wait && left > 0) {
        // A clock that was turned back must not make it longer
        if (left > wait) await this.noteTries(failed);
        const seconds = Math.ceil(Math.min(left, wait) / 1000);
        return { key: null, reason: "wait", seconds };
      }
      // Counted before it is known: closing the app in between saves nothing
      await this.noteTries(failed + 1);
      const key = await this.ports.password.load(normalized(typed));
      if (key === null) return { key: null, reason: "wrong" };
      await this.noteTries(0);
      return (await this.belongs(key))
        ? { key }
        : { key: null, reason: "none" };
    });
  }

  private noteTries(failed: number) {
    const until = this.now() + waitAfter(failed) * 1000;
    return this.ports.password.tries.write(JSON.stringify({ failed, until }));
  }

  /** Not one of an earlier installation, as far as that can be told */
  private async belongs(key: string): Promise<boolean> {
    if (!isKey(key)) return false;
    // Without the record, opening the database is the only check
    const record = parseRecord(await this.ports.record.read());
    return (
      !record || record.keyCheck === (await this.check("key", fromHex(key)))
    );
  }

  /** Also without its record: what opens it may still be there */
  private async demandDatabase() {
    const status = await this.status();
    const lostRecord =
      status === "record-missing" && (await this.ports.database.exists());
    if (status !== "locked" && !lostRecord) {
      throw new Error(`Not possible now: the vault is ${status}`);
    }
  }

  /** Also puts the key behind the biometrics again, e.g. a new fingerprint */
  unlockWithRecoveryKey(typed: string): Promise<RecoveryUnlock> {
    return this.oneAtATime(async () => {
      await this.demand("locked");
      const secret = await parseRecoveryKey(typed, this.ports.sha256);
      if (!secret) return { key: null, reason: "typo" };
      const record = parseRecord(await this.ports.record.read())!;
      if (record.secretCheck !== (await this.check("secret", secret))) {
        return { key: null, reason: "wrong" };
      }
      // It is the right one: a failure from here on is the device's
      const wrapKey = await this.wrapKey(secret);
      const bytes = await this.ports.unseal(wrapKey, record.sealed);
      if (record.keyCheck !== (await this.check("key", bytes))) {
        throw new Error("The stored database key is damaged");
      }
      const key = toHex(bytes);
      return { key, biometrics: await this.remember(key) };
    });
  }

  /** To try again after the biometrics could not be set up, or were lost */
  enableBiometrics(key: string): Promise<boolean> {
    return this.oneAtATime(() => this.remember(key));
  }

  /**
   * Best effort: without biometrics, or if the user cancels, the recovery key
   * keeps opening the database. Where they cannot be used now, e.g. locked
   * after too many tries, the entry stays as it is.
   */
  private async remember(key: string): Promise<boolean> {
    try {
      if (!this.ports.biometrics.available()) return false;
      await this.ports.biometrics.save(key);
      return true;
    } catch {
      return false;
    }
  }

  private async newRecoveryKey() {
    const secret = await this.ports.random(RECOVERY_SECRET_BYTES);
    const recoveryKey = await formatRecoveryKey(secret, this.ports.sha256);
    const matches = async (typed: string) => {
      const parsed = await parseRecoveryKey(typed, this.ports.sha256);
      return parsed !== null && toHex(parsed) === toHex(secret);
    };
    return { recoveryKey, secret, matches };
  }

  /** Opened again right away: nothing is stored that would not open */
  private async sealRecord(secret: Uint8Array, key: Uint8Array) {
    const wrapKey = await this.wrapKey(secret);
    const sealed = await this.ports.seal(wrapKey, key);
    const opened = await this.ports.unseal(wrapKey, sealed);
    if (toHex(opened) !== toHex(key)) {
      throw new Error("This device cannot read what it encrypts");
    }
    return {
      version: 1 as const,
      sealed,
      keyCheck: await this.check("key", key),
      secretCheck: await this.check("secret", secret),
    };
  }

  /** The recovery secret is random, so no slow key derivation is needed */
  private wrapKey(secret: Uint8Array) {
    return this.hash("database-key", secret);
  }

  private backupKey(key: Uint8Array) {
    return this.hash("backup-key", key);
  }

  private async check(of: "key" | "secret", data: Uint8Array) {
    return toHex(await this.hash(`${of}-check`, data));
  }

  private hash(label: string, data: Uint8Array) {
    const prefix = Array.from(`daex:${label}:v1\0`, (c) => c.charCodeAt(0));
    return this.ports.sha256(new Uint8Array([...prefix, ...data]));
  }

  /** Read back: the record is all that the recovery key has to work with */
  private async write(record: VaultRecord) {
    const text = JSON.stringify(record);
    await this.ports.record.write(text);
    if ((await this.ports.record.read()) !== text) {
      throw new Error("The key record was not stored");
    }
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
