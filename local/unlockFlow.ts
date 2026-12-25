import { Database } from "./database";
import { KeyVault } from "./keys";

/**
 * The way from the start to the open database: setting up, unlocking, and every
 * way that can fail. Each step ends in a screen; the texts are what the user
 * reads.
 */

export interface Screen {
  title: string;
  text: string;
  // Written down by the user and typed back
  recoveryKey?: string;
  input?: { label: string; submit: (typed: string) => Promise<void> };
  actions?: { label: string; run: () => Promise<void> }[];
  error?: string;
}

export interface FlowPorts {
  vault: KeyVault;
  openDatabase: (key: string) => Promise<Database>;
  /** Shows a screen; `null` while the flow is working */
  show: (screen: Screen | null) => void;
  /** The end: the app works with this database */
  enter: (database: Database) => Promise<void>;
  /** Asks before something that cannot be taken back */
  confirm: (title: string, text: string, action: string) => Promise<boolean>;
}

export function unlockFlow(ports: FlowPorts) {
  const { vault, openDatabase, show, enter } = ports;

  /** Every failure ends on a screen that offers to start again */
  async function attempt(work: () => Promise<void>): Promise<void> {
    show(null);
    try {
      await work();
    } catch (error) {
      show({
        title: "DAEX konnte nicht geöffnet werden",
        text: "Deine Aufgaben wurden nicht verändert.",
        error: error instanceof Error ? error.message : String(error),
        actions: [{ label: "Erneut versuchen", run: begin }],
      });
    }
  }

  function begin(): Promise<void> {
    return attempt(async () => {
      const status = await vault.status();
      if (status === "new") return setUp();
      if (status === "locked") return biometrics();
      if (status === "record-missing") return lostRecord();
      show({
        title: "Die Datenbank fehlt",
        text: "Die Schlüsseldaten sind da, die Aufgaben nicht. Zurückholen lässt sich das nur aus einer Sicherung.",
        actions: [{ label: "Neu anfangen", run: startOver }],
      });
    });
  }

  async function setUp(): Promise<void> {
    const setup = await vault.prepareSetup();
    newKey(
      "Dein Wiederherstellungsschlüssel",
      "Schreibe ihn auf und bewahre ihn getrennt vom Gerät auf. Ohne ihn und ohne Biometrie sind deine Aufgaben verloren. Er wird nur jetzt angezeigt.",
      setup.recoveryKey,
      async (typed) => (await setup.confirm(typed, openDatabase))?.database,
    );
  }

  function newKey(
    title: string,
    text: string,
    recoveryKey: string,
    confirm: (typed: string) => Promise<Database | undefined>,
    error?: string,
  ): void {
    show({
      title,
      text,
      recoveryKey,
      error,
      input: {
        label: "Zur Kontrolle eingeben",
        submit: (typed) =>
          attempt(async () => {
            const database = await confirm(typed);
            if (database) return enter(database);
            const wrong = "Das stimmt nicht überein.";
            newKey(title, text, recoveryKey, confirm, wrong);
          }),
      },
    });
  }

  function biometrics(): Promise<void> {
    return attempt(async () => {
      const result = await vault.unlockWithBiometrics();
      if (result.key !== null) return enter(await openDatabase(result.key));
      locked(
        result.reason === "none"
          ? "Die Biometrie kann die Daten nicht öffnen. Gib den Wiederherstellungsschlüssel ein."
          : undefined,
      );
    });
  }

  function locked(error?: string): void {
    show({
      title: "DAEX ist gesperrt",
      text: "Entsperre mit Biometrie oder mit dem Wiederherstellungsschlüssel. Nach dem Schlüssel fragt das Gerät eventuell noch einmal nach der Biometrie, um sie wieder einzurichten.",
      error,
      input: { label: "Wiederherstellungsschlüssel", submit: recover },
      actions: [{ label: "Mit Biometrie entsperren", run: biometrics }],
    });
  }

  function recover(typed: string): Promise<void> {
    return attempt(async () => {
      const result = await vault.unlockWithRecoveryKey(typed);
      if (result.key !== null) return enter(await openDatabase(result.key));
      locked(
        result.reason === "typo"
          ? "Darin steckt ein Tippfehler."
          : "Dieser Schlüssel gehört nicht zu diesen Daten.",
      );
    });
  }

  function lostRecord(error?: string): void {
    show({
      title: "Ein Teil der Schlüsseldaten fehlt",
      text: "Mit Biometrie lassen sich deine Aufgaben vielleicht noch öffnen. Du bekommst dann einen neuen Wiederherstellungsschlüssel.",
      error,
      actions: [
        { label: "Mit Biometrie öffnen", run: repair },
        { label: "Neu anfangen", run: startOver },
      ],
    });
  }

  function repair(): Promise<void> {
    return attempt(async () => {
      const result = await vault.unlockWithBiometrics();
      if (result.key === null) {
        return lostRecord("Die Biometrie hat die Daten nicht geöffnet.");
      }
      const renewal = await vault.prepareNewRecoveryKey(result.key);
      newKey(
        "Neuer Wiederherstellungsschlüssel",
        "Der alte gilt nicht mehr. Schreibe den neuen auf.",
        renewal.recoveryKey,
        async (typed) => (await renewal.confirm(typed, openDatabase))?.database,
      );
    });
  }

  async function startOver(): Promise<void> {
    const sure = await ports.confirm(
      "Neu anfangen?",
      "DAEX beginnt leer. Die vorhandenen Dateien werden nicht gelöscht, die App kann sie aber nicht mehr öffnen.",
      "Neu anfangen",
    );
    if (!sure) return;
    await attempt(async () => {
      await vault.startOver();
      await setUp();
    });
  }

  return { begin };
}
