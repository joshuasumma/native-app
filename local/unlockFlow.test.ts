import { parseExport } from "daex-core";
import { describe, expect, it, vi } from "vitest";
import { Database } from "./database";
import { KeyVault, VaultStatus } from "./keys";
import { Screen, unlockFlow } from "./unlockFlow";

/** The vault as the flow sees it; keys.test.ts covers the real one */
function setup(vault: Partial<Record<keyof KeyVault, unknown>>) {
  const screens: (Screen | null)[] = [];
  const entered: unknown[] = [];
  const openDatabase = vi.fn(async (key: string) => ({ key }) as never);
  const confirm = vi.fn(async () => true);
  const picked = vi.fn(async (): Promise<string | null> => "file");
  const importInto = vi.fn(async () => {});
  const share = vi.fn(async () => {});
  const flow = unlockFlow({
    vault: { hasPassword: async () => false, ...vault } as never as KeyVault,
    openDatabase,
    confirm,
    show: (screen) => screens.push(screen),
    enter: async (database: Database) => void entered.push(database),
    pickBackup: picked,
    importInto,
    share,
  });
  const screen = () => screens.at(-1)!;
  const tap = (label: string) =>
    screen()
      .actions!.find((action) => action.label === label)!
      .run();
  return { flow, screen, tap, entered, confirm, picked, importInto, share };
}

const status = (value: VaultStatus) => async () => value;

describe("unlockFlow", () => {
  it("lets the recovery key be kept, then asks for it without showing it", async () => {
    const database = {} as Database;
    const { flow, screen, tap, entered, share } = setup({
      status: status("new"),
      prepareSetup: async () => ({
        recoveryKey: "KEY",
        confirm: async (typed: string) =>
          typed === "KEY" ? { database, biometrics: true } : null,
      }),
    });
    await flow.begin();
    await tap("Neu einrichten");
    expect(screen().recoveryKey).toBe("KEY");
    expect(screen().input).toBeUndefined();
    await tap("Schlüssel weitergeben …");
    expect(share).toHaveBeenCalledWith("KEY");

    await tap("Ich habe ihn gesichert");
    expect(screen().recoveryKey).toBeUndefined();
    await screen().input!.submit("other");
    expect(screen().error).toBeDefined();
    expect(screen().recoveryKey).toBeUndefined();

    await tap("Schlüssel noch einmal zeigen");
    expect(screen().recoveryKey).toBe("KEY");
    await tap("Ich habe ihn gesichert");
    await screen().input!.submit("KEY");
    expect(entered).toEqual([database]);
  });

  it("opens with the biometrics without asking anything", async () => {
    const { flow, entered } = setup({
      status: status("locked"),
      unlockWithBiometrics: async () => ({ key: "k" }),
    });
    await flow.begin();
    expect(entered).toEqual([{ key: "k" }]);
  });

  it.each(["none", "failed"])(
    "offers the recovery key when the biometrics say %s",
    async (reason) => {
      const { flow, screen, entered } = setup({
        status: status("locked"),
        unlockWithBiometrics: async () => ({ key: null, reason }),
        unlockWithRecoveryKey: async (typed: string) =>
          typed === "good"
            ? { key: "k", biometrics: true }
            : { key: null, reason: "wrong" },
      });
      await flow.begin();
      await screen().input!.submit("bad");
      expect(screen().error).toContain("gehört nicht");
      await screen().input!.submit("good");
      expect(entered).toEqual([{ key: "k" }]);
    },
  );

  it("offers a password where there are no biometrics", async () => {
    const setPassword = vi.fn(async () => {});
    const { flow, screen, tap, entered } = setup({
      status: status("locked"),
      unlockWithBiometrics: async () => ({ key: null, reason: "none" }),
      unlockWithRecoveryKey: async () => ({ key: "k", biometrics: false }),
      setPassword,
    });
    await flow.begin();
    await screen().input!.submit("KEY");
    expect(entered).toEqual([]);
    expect(screen().input).toMatchObject({ password: true });
    await screen().input!.submit("kurz", "kurz");
    expect(screen().error).toContain("8 Zeichen");
    await screen().input!.submit("lang genug", "anders genug");
    expect(screen().error).toContain("verschieden");
    expect(setPassword).not.toHaveBeenCalled();
    await screen().input!.submit("lang genug", "lang genug");
    expect(setPassword).toHaveBeenCalledWith("k", "lang genug");
    expect(entered).toEqual([{ key: "k" }]);

    await flow.begin();
    await screen().input!.submit("KEY");
    await tap("Ohne Passwort weiter");
    expect(entered).toHaveLength(2);
  });

  it("asks for the password first, and for the recovery key if it is forgotten", async () => {
    const enableBiometrics = vi.fn(async () => true);
    let answer: object = { key: null, reason: "wrong" };
    const { flow, screen, tap, entered } = setup({
      status: status("locked"),
      hasPassword: async () => true,
      unlockWithBiometrics: async () => ({ key: null, reason: "none" }),
      unlockWithPassword: async () => answer,
      enableBiometrics,
    });
    await flow.begin();
    expect(screen().input!.label).toBe("Passwort");
    await screen().input!.submit("falsch");
    expect(screen().error).toContain("stimmt nicht");
    answer = { key: null, reason: "wait", seconds: 60 };
    await screen().input!.submit("falsch");
    expect(screen().error).toContain("in einer Minute");

    await tap("Passwort vergessen");
    expect(screen().input!.label).toBe("Wiederherstellungsschlüssel");
    await tap("Zurück");
    answer = { key: "k" };
    await screen().input!.submit("richtig");
    expect(entered).toEqual([{ key: "k" }]);
    // A new fingerprint works again from now on
    expect(enableBiometrics).toHaveBeenCalledWith("k");
  });

  it("starts over only after asking", async () => {
    const startOver = vi.fn(async () => {});
    const { flow, screen, tap, confirm } = setup({
      status: status("database-missing"),
      startOver,
      prepareSetup: async () => ({ recoveryKey: "NEW" }),
    });
    await flow.begin();
    confirm.mockResolvedValueOnce(false);
    await tap("Neu anfangen");
    expect(startOver).not.toHaveBeenCalled();

    await tap("Neu anfangen");
    expect(startOver).toHaveBeenCalled();
    expect(screen().recoveryKey).toBe("NEW");
  });

  const EXPORT = JSON.stringify({
    format: "daex-export",
    version: 1,
    exportedAt: "2026-12-25T10:00:00.000Z",
    tasks: [],
    changes: [],
    settings: {},
  });
  const backupVault = (current: () => VaultStatus) => ({
    status: async () => current(),
    openBackup: async (typed: string) =>
      typed === "good"
        ? {
            data: new TextEncoder().encode(EXPORT),
            secret: new Uint8Array(),
          }
        : { data: null, reason: "wrong" },
    restore: async (
      _: Uint8Array,
      create: (key: string) => Promise<never>,
    ) => ({
      key: "new",
      biometrics: true,
      database: await create("new"),
    }),
  });

  it("restores a backup after its key, into a new database", async () => {
    const { flow, screen, tap, entered, picked, importInto, confirm } = setup(
      backupVault(() => "new"),
    );
    await flow.begin();
    picked.mockResolvedValueOnce(null);
    await tap("Sicherung einspielen");
    expect(screen().title).toContain("Willkommen");

    await tap("Sicherung einspielen");
    await screen().input!.submit("bad");
    expect(screen().error).toContain("gehört nicht");
    await screen().input!.submit("good");
    expect(importInto).toHaveBeenCalledWith(
      { key: "new" },
      parseExport(EXPORT),
    );
    expect(entered).toEqual([{ key: "new" }]);
    // Nothing was there to replace
    expect(confirm).not.toHaveBeenCalled();
  });

  it("asks before a backup replaces what is on the device", async () => {
    let current: VaultStatus = "database-missing";
    const startOver = vi.fn(async () => void (current = "new"));
    const { flow, screen, tap, entered, confirm } = setup({
      ...backupVault(() => current),
      startOver,
    });
    await flow.begin();
    await tap("Sicherung einspielen");
    confirm.mockResolvedValueOnce(false);
    await screen().input!.submit("good");
    expect(startOver).not.toHaveBeenCalled();

    await tap("Sicherung einspielen");
    await screen().input!.submit("good");
    expect(startOver).toHaveBeenCalled();
    expect(entered).toEqual([{ key: "new" }]);
  });

  it("ends every failure on a screen with a way on", async () => {
    let broken = true;
    const { flow, screen, entered } = setup({
      status: status("locked"),
      unlockWithBiometrics: async () => {
        if (broken) throw new Error("The database is from a newer app");
        return { key: "k" };
      },
    });
    await flow.begin();
    expect(screen().error).toContain("newer app");
    broken = false;
    await screen().actions![0].run();
    expect(entered).toEqual([{ key: "k" }]);
  });
});
