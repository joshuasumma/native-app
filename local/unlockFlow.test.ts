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
  const flow = unlockFlow({
    vault: vault as unknown as KeyVault,
    openDatabase,
    confirm,
    show: (screen) => screens.push(screen),
    enter: async (database: Database) => void entered.push(database),
  });
  return { flow, screen: () => screens.at(-1)!, entered, confirm };
}

const status = (value: VaultStatus) => async () => value;

describe("unlockFlow", () => {
  it("shows the recovery key until it is typed back", async () => {
    const database = {} as Database;
    const { flow, screen, entered } = setup({
      status: status("new"),
      prepareSetup: async () => ({
        recoveryKey: "KEY",
        confirm: async (typed: string) =>
          typed === "KEY" ? { database } : null,
      }),
    });
    await flow.begin();
    expect(screen().recoveryKey).toBe("KEY");

    await screen().input!.submit("other");
    expect(screen().error).toBeDefined();
    expect(screen().recoveryKey).toBe("KEY");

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

  it("starts over only after asking", async () => {
    const startOver = vi.fn(async () => {});
    const { flow, screen, confirm } = setup({
      status: status("database-missing"),
      startOver,
      prepareSetup: async () => ({ recoveryKey: "NEW" }),
    });
    await flow.begin();
    confirm.mockResolvedValueOnce(false);
    await screen().actions![0].run();
    expect(startOver).not.toHaveBeenCalled();

    await screen().actions![0].run();
    expect(startOver).toHaveBeenCalled();
    expect(screen().recoveryKey).toBe("NEW");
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
