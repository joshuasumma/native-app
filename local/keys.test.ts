/// <reference types="node" />
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { describe, expect, it } from "vitest";
import { Database, SqlConnection } from "./database";
import { KeyPorts, KeyVault } from "./keys";
import { openOnce } from "./openOnce";
import { formatRecoveryKey, parseRecoveryKey } from "./recoveryKey";

const sha256 = async (data: Uint8Array) =>
  new Uint8Array(createHash("sha256").update(data).digest());

/** A device: what it stores, and how its biometrics behave */
function device() {
  const state = {
    record: null as string | null,
    entry: null as string | null,
    database: null as string | null,
    enrolled: true,
    cancels: false,
  };
  const ports: KeyPorts = {
    random: async (bytes) => new Uint8Array(randomBytes(bytes)),
    sha256,
    seal: async (key, data) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(data), cipher.final()]);
      return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
    },
    unseal: async (key, sealed) => {
      const all = Buffer.from(sealed, "base64");
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        all.subarray(0, 12),
      );
      decipher.setAuthTag(all.subarray(-16));
      return new Uint8Array(
        Buffer.concat([
          decipher.update(all.subarray(12, -16)),
          decipher.final(),
        ]),
      );
    },
    record: {
      read: async () => state.record,
      write: async (value) => void (state.record = value),
    },
    biometrics: {
      available: () => state.enrolled,
      save: async (value) => {
        if (state.cancels) throw new Error("Cancelled");
        // As on iOS: an entry is not simply overwritten
        if (state.entry !== null) throw new Error("Exists");
        state.entry = value;
      },
      load: async () => {
        if (state.cancels) throw new Error("Cancelled");
        return state.entry;
      },
      remove: async () => void (state.entry = null),
    },
    database: {
      exists: async () => state.database !== null,
      delete: async () => void (state.database = null),
    },
  };
  // Stands for the encrypted file: remembers the key it was made with
  const create = async (key: string) => void (state.database = key);
  return { state, ports, vault: new KeyVault(ports), create };
}

const setUp = async () => {
  const phone = device();
  const setup = await phone.vault.prepareSetup();
  const done = await setup.confirm(setup.recoveryKey, phone.create);
  return { ...phone, recoveryKey: setup.recoveryKey, key: done!.key };
};

describe("KeyVault", () => {
  it("sets up a database that the biometrics open", async () => {
    const { state, vault, key, recoveryKey } = await setUp();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(state.database).toBe(key);
    expect(await vault.status()).toBe("locked");
    expect(await vault.unlockWithBiometrics()).toEqual({ key });
    // Neither key is readable in what is stored openly
    expect(state.record).not.toContain(key);
    expect(state.record).not.toContain(recoveryKey);
  });

  it("stores nothing until the recovery key is typed back", async () => {
    const { state, vault, create } = device();
    const setup = await vault.prepareSetup();
    const other = (await vault.prepareSetup()).recoveryKey;
    expect(await setup.confirm(other, create)).toBeNull();
    expect(await setup.confirm("", create)).toBeNull();
    expect(state).toMatchObject({ record: null, database: null, entry: null });
  });

  it("starts over after a setup that did not finish", async () => {
    const { state, vault, create } = device();
    const first = await vault.prepareSetup();
    await expect(
      first.confirm(first.recoveryKey, async (key) => {
        await create(key);
        throw new Error("Killed");
      }),
    ).rejects.toThrow("Killed");
    expect(await vault.status()).toBe("new");

    const second = await vault.prepareSetup();
    const done = await second.confirm(second.recoveryKey, create);
    expect(state.database).toBe(done!.key);
    expect(await vault.status()).toBe("locked");
  });

  it("makes no second key over a database", async () => {
    const { state, vault, create } = device();
    const first = await vault.prepareSetup();
    const second = await vault.prepareSetup();
    await first.confirm(first.recoveryKey, create);
    const before = { ...state };
    await expect(second.confirm(second.recoveryKey, create)).rejects.toThrow(
      "locked",
    );
    await expect(vault.prepareSetup()).rejects.toThrow("locked");
    expect(state).toEqual(before);
  });

  it.each([
    { lost: "record", status: "record-missing" },
    { lost: "database", status: "database-missing" },
  ] as const)("creates nothing when the $lost is gone", async (test) => {
    const { state, vault } = await setUp();
    state[test.lost] = null;
    expect(await vault.status()).toBe(test.status);
    await expect(vault.prepareSetup()).rejects.toThrow(test.status);
    await expect(vault.unlockWithBiometrics()).rejects.toThrow(test.status);
  });

  it("does not take a damaged record for a new device", async () => {
    const { state, vault } = await setUp();
    state.record = "{";
    expect(await vault.status()).toBe("record-missing");
  });

  it("needs the recovery key once the biometrics changed", async () => {
    const { state, vault, key, recoveryKey } = await setUp();
    state.entry = null;
    expect(await vault.unlockWithBiometrics()).toEqual({
      key: null,
      reason: "none",
    });
    // Typed by hand: small letters, spaces
    const typed = recoveryKey.toLowerCase().replaceAll("-", " ");
    expect(await vault.unlockWithRecoveryKey(typed)).toEqual({ key });
    expect(await vault.unlockWithBiometrics()).toEqual({ key });
  });

  it("tells a cancelled prompt from a lost entry", async () => {
    const { state, vault } = await setUp();
    state.cancels = true;
    expect(await vault.unlockWithBiometrics()).toEqual({
      key: null,
      reason: "failed",
    });
    expect(state.entry).not.toBeNull();
  });

  it("works without biometrics, and keeps no old entry", async () => {
    const phone = device();
    phone.state.entry = "f".repeat(64);
    phone.state.enrolled = false;
    const setup = await phone.vault.prepareSetup();
    const done = await setup.confirm(setup.recoveryKey, phone.create);
    expect(phone.state.entry).toBeNull();
    expect(await phone.vault.unlockWithRecoveryKey(setup.recoveryKey)).toEqual({
      key: done!.key,
    });
  });

  it("opens with the recovery key when saving is cancelled", async () => {
    const { state, vault, key, recoveryKey } = await setUp();
    state.cancels = true;
    expect(await vault.unlockWithRecoveryKey(recoveryKey)).toEqual({ key });
  });

  it("refuses a mistyped and a foreign recovery key", async () => {
    const { vault, recoveryKey } = await setUp();
    const last = recoveryKey.at(-1) === "0" ? "1" : "0";
    expect(
      await vault.unlockWithRecoveryKey(recoveryKey.slice(0, -1) + last),
    ).toEqual({ key: null, reason: "typo" });
    const foreign = await formatRecoveryKey(new Uint8Array(20), sha256);
    expect(await vault.unlockWithRecoveryKey(foreign)).toEqual({
      key: null,
      reason: "wrong",
    });
  });
});

describe("recovery key", () => {
  it("is nine groups that give the same bytes back", async () => {
    for (let run = 0; run < 100; run++) {
      const secret = new Uint8Array(randomBytes(20));
      const text = await formatRecoveryKey(secret, sha256);
      expect(text).toMatch(
        /^([0-9A-HJKMNP-TV-Z]{4}-){8}[0-9A-HJKMNP-TV-Z]{4}$/,
      );
      expect(await parseRecoveryKey(text, sha256)).toEqual(secret);
    }
  });

  it("reads O as 0, I and L as 1", async () => {
    const secret = new Uint8Array(20);
    secret[0] = 8;
    const text = await formatRecoveryKey(secret, sha256);
    const sloppy = text.replace(/0/g, "o").replace(/1/g, "l");
    expect(sloppy).not.toBe(text);
    expect(await parseRecoveryKey(sloppy, sha256)).toEqual(secret);
  });
});

describe("opening and closing", () => {
  const database = () => {
    const calls: string[] = [];
    const connection: SqlConnection = {
      exec: async (sql) => void calls.push(sql),
      run: async () => 0,
      all: async () => [],
      close: async () => void calls.push("close"),
    };
    return { database: new Database(connection), calls };
  };

  it("finishes what is running, then takes no more work", async () => {
    const { database: db, calls } = database();
    const running = db.transaction(async (c) => c.exec("WRITE"));
    const closed = db.close();
    await expect(db.use(async () => {})).rejects.toThrow("closed");
    await Promise.all([running, closed, db.close()]);
    expect(calls).toEqual(["BEGIN IMMEDIATE", "WRITE", "COMMIT", "close"]);
  });

  it("opens a name once, and again after closing", async () => {
    let opened = 0;
    const get = openOnce(async () => {
      opened++;
      return database().database;
    });
    const [first, second] = await Promise.all([
      get("local", "a"),
      get("local", "a"),
    ]);
    expect(second).toBe(first);
    await expect(get("local", "b")).rejects.toThrow("key");

    await first.close();
    const [third, fourth] = await Promise.all([
      get("local", "a"),
      get("local", "a"),
    ]);
    expect(third).not.toBe(first);
    expect(fourth).toBe(third);
    expect(opened).toBe(2);
  });

  it("tries again after a failed opening", async () => {
    let fail = true;
    const get = openOnce(async () => {
      if (fail) throw new Error("Wrong key");
      return database().database;
    });
    await expect(get("local", "a")).rejects.toThrow("Wrong key");
    fail = false;
    await expect(get("local", "a")).resolves.toBeInstanceOf(Database);
  });
});
