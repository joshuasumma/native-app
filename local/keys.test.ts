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
    aside: [] as string[],
    enrolled: true,
    cancels: false,
    closed: 0,
    password: null as { password: string; value: string } | null,
    tries: null as string | null,
    now: Date.parse("2027-01-02T12:00:00.000Z"),
  };
  const ports: KeyPorts = {
    random: async (bytes) => new Uint8Array(randomBytes(bytes)),
    sha256,
    seal: async (key, data) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(data), cipher.final()]);
      return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("hex");
    },
    unseal: async (key, sealed) => {
      const all = Buffer.from(sealed, "hex");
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
      setAside: async () => {
        if (state.record !== null) state.aside.push(state.record);
        state.record = null;
      },
    },
    biometrics: {
      available: () => state.enrolled,
      // As the adapter promises: an old entry stays when saving fails
      save: async (value) => {
        if (state.cancels) throw new Error("Cancelled");
        state.entry = value;
      },
      load: async () => {
        if (state.cancels) throw new Error("Cancelled");
        return state.entry;
      },
      remove: async () => void (state.entry = null),
    },
    password: {
      exists: async () => state.password !== null,
      save: async (password, value) =>
        void (state.password = { password, value }),
      load: async (password) =>
        state.password?.password === password ? state.password.value : null,
      remove: async () => {
        state.password = null;
        state.tries = null;
      },
      tries: {
        read: async () => state.tries,
        write: async (value) => void (state.tries = value),
      },
    },
    database: {
      exists: async () => state.database !== null,
      setAside: async () => {
        state.aside.push(state.database!);
        state.database = null;
      },
    },
  };
  // Stands for the encrypted file: remembers the key it was made with
  const create = async (key: string) => {
    state.database = key;
    return { close: async () => void state.closed++ };
  };
  return { state, ports, vault: new KeyVault(ports, () => state.now), create };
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
    // Nothing is deleted
    expect(state.aside).toHaveLength(1);
    expect(await vault.status()).toBe("locked");
  });

  it("makes no second key over a database", async () => {
    const { state, vault, create } = device();
    const first = await vault.prepareSetup();
    const second = await vault.prepareSetup();
    await first.confirm(first.recoveryKey, create);
    const before = structuredClone(state);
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
    await expect(vault.unlockWithRecoveryKey("")).rejects.toThrow(test.status);
  });

  it("opens with the biometrics without its record, and renews it", async () => {
    const { state, vault, key } = await setUp();
    state.record = null;
    expect(await vault.unlockWithBiometrics()).toEqual({ key });

    const renewal = await vault.prepareNewRecoveryKey(key);
    const open = async (with_: string) => {
      if (with_ !== state.database) throw new Error("Wrong key");
      return "open";
    };
    expect(await renewal.confirm("", open)).toBeNull();
    expect(await renewal.confirm(renewal.recoveryKey, open)).toEqual({
      database: "open",
    });
    expect(await vault.status()).toBe("locked");
    expect(
      await vault.unlockWithRecoveryKey(renewal.recoveryKey),
    ).toMatchObject({ key });
  });

  it("writes no record for a key that does not open", async () => {
    const { state, vault } = await setUp();
    state.record = null;
    const renewal = await vault.prepareNewRecoveryKey("0".repeat(64));
    await expect(
      renewal.confirm(renewal.recoveryKey, async () => {
        throw new Error("Wrong key");
      }),
    ).rejects.toThrow("Wrong key");
    expect(state.record).toBeNull();
  });

  it("creates no database if it cannot read what it encrypts", async () => {
    const { state, ports, vault, create } = device();
    ports.unseal = async () => {
      throw new TypeError("Cannot cast to ByteArray");
    };
    const setup = await vault.prepareSetup();
    await expect(setup.confirm(setup.recoveryKey, create)).rejects.toThrow(
      "ByteArray",
    );
    expect(state).toMatchObject({ record: null, database: null });
  });

  it("does not call the right recovery key wrong on a broken device", async () => {
    const { ports, vault, recoveryKey } = await setUp();
    ports.unseal = async () => {
      throw new Error("Broken");
    };
    await expect(vault.unlockWithRecoveryKey(recoveryKey)).rejects.toThrow(
      "Broken",
    );
  });

  it("does not hand out the key of an earlier installation", async () => {
    const { state, vault, recoveryKey, key } = await setUp();
    state.entry = "f".repeat(64);
    expect(await vault.unlockWithBiometrics()).toEqual({
      key: null,
      reason: "none",
    });
    await vault.unlockWithRecoveryKey(recoveryKey);
    expect(await vault.unlockWithBiometrics()).toEqual({ key });
  });

  it("closes the database if the setup fails at the end", async () => {
    const { state, ports, vault, create } = device();
    const write = ports.record.write;
    ports.record.write = async (value) => {
      if (value.includes('"ready":true')) throw new Error("Disk full");
      await write(value);
    };
    const setup = await vault.prepareSetup();
    await expect(setup.confirm(setup.recoveryKey, create)).rejects.toThrow(
      "Disk full",
    );
    expect(state.closed).toBe(1);
    expect(await vault.status()).toBe("new");
  });

  it("lets the recovery key work while a prompt hangs", async () => {
    const { ports, vault, recoveryKey, key } = await setUp();
    ports.biometrics.load = () => new Promise(() => {});
    void vault.unlockWithBiometrics();
    expect(await vault.unlockWithRecoveryKey(recoveryKey)).toMatchObject({
      key,
    });
  });

  it("starts over without deleting, only when nothing else opens", async () => {
    const { state, vault } = await setUp();
    await expect(vault.startOver()).rejects.toThrow("locked");

    const record = state.record;
    state.record = null;
    const database = state.database;
    await vault.startOver();
    expect(await vault.status()).toBe("new");
    expect(state.aside).toEqual([database]);
    // The biometrics entry is only replaced by the next setup
    expect(state.entry).not.toBeNull();

    state.record = record;
    await vault.startOver();
    expect(state.aside).toEqual([database, record]);
  });

  it("writes a backup that only its recovery key opens", async () => {
    const { vault, key, recoveryKey } = await setUp();
    const data = new TextEncoder().encode("Aufgaben");
    const file = await vault.sealBackup(key, data);
    expect(file).not.toContain(Buffer.from(data).toString("hex"));

    // Another device: nothing but the file and the key
    const other = device();
    const opened = await other.vault.openBackup(recoveryKey, file);
    expect(opened.data && Buffer.from(opened.data).toString()).toBe("Aufgaben");

    const foreign = await (await other.vault.prepareSetup()).recoveryKey;
    const reason = async (typed: string, text: string) => {
      const result = await other.vault.openBackup(typed, text);
      return result.data === null && result.reason;
    };
    expect(await reason(foreign, file)).toBe("wrong");
    expect(await reason("ABCD", file)).toBe("typo");
    expect(await reason(recoveryKey, "PK")).toBe("not-a-backup");
    expect(await reason(recoveryKey, "{}")).toBe("not-a-backup");
    const changed = (patch: object) =>
      JSON.stringify({ ...JSON.parse(file), ...patch });
    expect(await reason(recoveryKey, changed({ version: 2 }))).toBe("newer");
    const { data: sealed } = JSON.parse(file);
    const flipped = sealed.slice(0, -1) + (sealed.endsWith("0") ? "1" : "0");
    expect(await reason(recoveryKey, changed({ data: flipped }))).toBe(
      "damaged",
    );
  });

  it("restores with the recovery key of the backup, under a new key", async () => {
    const first = await setUp();
    const file = await first.vault.sealBackup(first.key, new Uint8Array([1]));
    const second = device();
    const opened = await second.vault.openBackup(first.recoveryKey, file);
    if (opened.data === null) throw new Error(opened.reason);

    await expect(
      second.vault.restore(opened.secret, async () => {
        throw new Error("The import failed");
      }),
    ).rejects.toThrow("import");
    expect(await second.vault.status()).toBe("new");

    const { key } = await second.vault.restore(opened.secret, second.create);
    expect(key).not.toBe(first.key);
    expect(await second.vault.status()).toBe("locked");
    expect(
      await second.vault.unlockWithRecoveryKey(first.recoveryKey),
    ).toMatchObject({ key });
  });

  it("does not write a backup under a key that is not the database's", async () => {
    const { vault } = await setUp();
    await expect(
      vault.sealBackup("0".repeat(64), new Uint8Array()),
    ).rejects.toThrow("does not belong");
  });

  it("does not take a damaged record for a new device", async () => {
    const { state, vault } = await setUp();
    state.record = "{";
    expect(await vault.status()).toBe("record-missing");
  });

  it("starts over if the first record was only half written", async () => {
    const { state, vault } = device();
    state.record = '{"version":1,';
    expect(await vault.status()).toBe("new");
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
    expect(await vault.unlockWithRecoveryKey(typed)).toEqual({
      key,
      biometrics: true,
    });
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
      biometrics: false,
    });
  });

  it.each(["cancels", "locked out"])(
    "keeps the working entry when saving %s",
    async (why) => {
      const { state, vault, key, recoveryKey } = await setUp();
      if (why === "cancels") state.cancels = true;
      else state.enrolled = false;
      expect(await vault.unlockWithRecoveryKey(recoveryKey)).toEqual({
        key,
        biometrics: false,
      });
      expect(state.entry).toBe(key);
    },
  );

  const PASSWORD = "richtig gut";

  it("opens with a password of the user, next to the other ways", async () => {
    const { vault, key, recoveryKey } = await setUp();
    expect(await vault.hasPassword()).toBe(false);
    expect(await vault.unlockWithPassword(PASSWORD)).toEqual({
      key: null,
      reason: "none",
    });
    await expect(vault.setPassword(key, "kurz")).rejects.toThrow("short");
    await expect(vault.setPassword("0".repeat(64), PASSWORD)).rejects.toThrow(
      "does not belong",
    );
    await vault.setPassword(key, PASSWORD);
    expect(await vault.hasPassword()).toBe(true);
    expect(await vault.unlockWithPassword(PASSWORD)).toEqual({ key });
    expect(await vault.unlockWithPassword(PASSWORD + " ")).toEqual({
      key: null,
      reason: "wrong",
    });
    expect(await vault.unlockWithBiometrics()).toEqual({ key });
    expect(await vault.unlockWithRecoveryKey(recoveryKey)).toMatchObject({
      key,
    });
    await vault.removePassword();
    expect(await vault.hasPassword()).toBe(false);
  });

  it("takes an umlaut the same from every keyboard", async () => {
    const { vault, key } = await setUp();
    await vault.setPassword(key, "sch\u00f6n lang");
    expect(await vault.unlockWithPassword("scho\u0308n lang")).toEqual({ key });
  });

  it("makes guessing slow, also after a restart and with another clock", async () => {
    const { state, ports, vault, key } = await setUp();
    await vault.setPassword(key, PASSWORD);
    // At the same time: none slips through uncounted
    const first = await Promise.all(
      Array.from({ length: 6 }, () => vault.unlockWithPassword("falsch")),
    );
    expect(
      first.slice(0, 5).every((r) => "reason" in r && r.reason === "wrong"),
    ).toBe(true);
    expect(first[5]).toEqual({ key: null, reason: "wait", seconds: 30 });

    const restarted = new KeyVault(ports, () => state.now);
    expect(await restarted.unlockWithPassword(PASSWORD)).toMatchObject({
      reason: "wait",
    });
    // Turned back a year: no longer than it would have been
    state.now -= 365 * 86_400_000;
    expect(await restarted.unlockWithPassword(PASSWORD)).toEqual({
      ...{ key: null, reason: "wait", seconds: 30 },
    });
    state.now += 30_000;
    expect(await restarted.unlockWithPassword("falsch")).toMatchObject({
      reason: "wrong",
    });
    expect(await restarted.unlockWithPassword(PASSWORD)).toMatchObject({
      seconds: 60,
    });
    state.now += 60_000;
    expect(await restarted.unlockWithPassword(PASSWORD)).toEqual({ key });
    // Forgotten after the right one
    expect(await restarted.unlockWithPassword("falsch")).toMatchObject({
      reason: "wrong",
    });
    expect(await restarted.unlockWithPassword(PASSWORD)).toEqual({ key });
  });

  it("does not keep a password over a new database", async () => {
    const { state, vault, key, create, recoveryKey } = await setUp();
    await vault.setPassword(key, PASSWORD);
    const file = await vault.sealBackup(key, new Uint8Array([1]));
    state.record = null;
    // Without its record the password still opens it
    expect(await vault.unlockWithPassword(PASSWORD)).toEqual({ key });
    await vault.startOver();
    const opened = await vault.openBackup(recoveryKey, file);
    if (opened.data === null) throw new Error(opened.reason);
    await vault.restore(opened.secret, create);
    expect(await vault.hasPassword()).toBe(false);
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

  it("opens again after closing failed", async () => {
    const get = openOnce(
      async () =>
        new Database({
          exec: async () => {},
          run: async () => 0,
          all: async () => [],
          close: async () => {
            throw new Error("Busy");
          },
        }),
    );
    const first = await get("local", "a");
    await expect(first.close()).rejects.toThrow("Busy");
    expect(await get("local", "a")).not.toBe(first);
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
