import { DaexExport, parseExport } from "daex-core";
import { Database } from "./database";
import { KeyVault, MIN_PASSWORD_LENGTH, PasswordUnlock } from "./keys";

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
  input?: {
    label: string;
    // Hidden while it is typed
    password?: boolean;
    // The label of a second field, for a new password
    repeat?: string;
    submit: (typed: string, repeated?: string) => Promise<void>;
  };
  actions?: { label: string; run: () => Promise<void> }[];
  error?: string;
}

export interface FlowPorts {
  vault: KeyVault;
  openDatabase: (key: string) => Promise<Database>;
  /** Shows a screen; `null` while the flow is working */
  show: (screen: Screen | null) => void;
  /** The end: the app works with this database and its key */
  enter: (database: Database, key: string) => Promise<void>;
  /** The content of a backup file, null if the user picks none */
  pickBackup: () => Promise<string | null>;
  importInto: (database: Database, data: DaexExport) => Promise<void>;
  /** Asks before something that cannot be taken back */
  confirm: (title: string, text: string, action: string) => Promise<boolean>;
  /** Hands text to whatever the user chooses to keep it with */
  share: (text: string) => Promise<void>;
}

const BACKUP_ERRORS = {
  "not-a-backup": "Die Datei ist keine DAEX-Sicherung.",
  newer: "Die Sicherung stammt aus einer neueren Version von DAEX.",
  typo: "Darin steckt ein Tippfehler.",
  wrong: "Dieser Schlüssel gehört nicht zu dieser Sicherung.",
  damaged: "Die Sicherung ist beschädigt.",
};

/** What is wrong with a new password, for the user; null if nothing is */
export function passwordProblem(
  typed: string,
  repeated: string,
): string | null {
  if (typed.length < MIN_PASSWORD_LENGTH) {
    return `Nimm mindestens ${MIN_PASSWORD_LENGTH} Zeichen.`;
  }
  return typed === repeated ? null : "Die beiden Passwörter sind verschieden.";
}

type NoPassword = Exclude<PasswordUnlock, { key: string }>;

const passwordError = (result: NoPassword) =>
  result.reason === "wait"
    ? `Zu viele falsche Versuche. Versuche es in ${waitText(result.seconds)} wieder.`
    : result.reason === "none"
      ? "Das Passwort hat die Daten nicht geöffnet."
      : "Das Passwort stimmt nicht.";

const waitText = (seconds: number) =>
  seconds < 60
    ? `${seconds} Sekunden`
    : seconds <= 90
      ? "einer Minute"
      : `${Math.ceil(seconds / 60)} Minuten`;

export function unlockFlow(ports: FlowPorts) {
  const { vault, openDatabase, show, enter } = ports;
  // The biometrics have no entry for the database any more
  let lostBiometrics = false;
  let usesPassword = false;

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
      if (status === "new") return welcome();
      if (status === "locked") return biometrics();
      if (status === "record-missing") return lostRecord();
      show({
        title: "Die Datenbank fehlt",
        text: "Die Schlüsseldaten sind da, die Aufgaben nicht. Zurückholen lässt sich das nur aus einer Sicherung.",
        actions: [
          { label: "Sicherung einspielen", run: restore },
          { label: "Neu anfangen", run: startOver },
        ],
      });
    });
  }

  function welcome(): void {
    show({
      title: "Willkommen bei DAEX",
      text: "Deine Aufgaben bleiben verschlüsselt auf diesem Gerät. Fang neu an oder spiele eine Sicherung ein.",
      actions: [
        { label: "Neu einrichten", run: () => attempt(setUp) },
        { label: "Sicherung einspielen", run: restore },
      ],
    });
  }

  /** The file is opened and checked before anything on the device changes */
  function restore(): Promise<void> {
    return attempt(async () => {
      const file = await ports.pickBackup();
      if (file === null) return begin();
      askForBackupKey(file);
    });
  }

  function askForBackupKey(file: string, error?: string): void {
    show({
      title: "Sicherung einspielen",
      text: "Gib den Wiederherstellungsschlüssel ein, der beim Anlegen dieser Sicherung galt. Er gilt danach weiter.",
      error,
      input: {
        label: "Wiederherstellungsschlüssel",
        submit: (typed) => fill(file, typed),
      },
      actions: [{ label: "Abbrechen", run: begin }],
    });
  }

  function fill(file: string, typed: string): Promise<void> {
    return attempt(async () => {
      const opened = await vault.openBackup(typed, file);
      if (opened.data === null) {
        return askForBackupKey(file, BACKUP_ERRORS[opened.reason]);
      }
      const data = parseExport(new TextDecoder().decode(opened.data));
      if ((await vault.status()) !== "new") {
        const sure = await ports.confirm(
          "Sicherung einspielen?",
          "Die Daten auf diesem Gerät werden durch die Sicherung ersetzt. Die vorhandenen Dateien werden nicht gelöscht.",
          "Einspielen",
        );
        if (!sure) return begin();
        await vault.startOver();
      }
      const { database, key, biometrics } = await vault.restore(
        opened.secret,
        async (key) => {
          const database = await openDatabase(key);
          try {
            await ports.importInto(database, data);
          } catch (error) {
            await database.close();
            throw error;
          }
          return database;
        },
      );
      await finish(database, key, biometrics);
    });
  }

  /** Without biometrics the recovery key would be needed every time */
  async function finish(
    database: Database,
    key: string,
    biometrics: boolean,
  ): Promise<void> {
    if (biometrics || (await vault.hasPassword())) return enter(database, key);
    offerPassword(database, key);
  }

  function offerPassword(
    database: Database,
    key: string,
    error?: string,
  ): void {
    show({
      title: "Passwort zum Entsperren",
      text: "DAEX lässt sich hier gerade nicht mit Biometrie öffnen. Mit einem eigenen Passwort brauchst du den langen Wiederherstellungsschlüssel nicht bei jedem Öffnen. Es gilt nur auf diesem Gerät; für Sicherungen und falls du es vergisst, bleibt der Schlüssel nötig.",
      error,
      input: {
        label: "Neues Passwort",
        password: true,
        repeat: "Passwort wiederholen",
        submit: (typed, repeated = "") =>
          attempt(async () => {
            const problem = passwordProblem(typed, repeated);
            if (problem) return offerPassword(database, key, problem);
            await vault.setPassword(key, typed);
            await enter(database, key);
          }),
      },
      actions: [
        {
          label: "Ohne Passwort weiter",
          run: () => attempt(() => enter(database, key)),
        },
      ],
    });
  }

  async function setUp(): Promise<void> {
    const setup = await vault.prepareSetup();
    newKey(
      "Dein Wiederherstellungsschlüssel",
      "Er ist dein Zugang für den Notfall: wenn Biometrie oder Passwort nicht mehr gehen, und um Sicherungen einzuspielen. Sichere ihn außerhalb dieses Geräts: aufschreiben, ausdrucken oder in einen Passwortmanager legen. Zurücksetzen kann ihn niemand, und er wird nur bei der Einrichtung angezeigt.",
      setup.recoveryKey,
      (typed) => setup.confirm(typed, openDatabase),
    );
  }

  function newKey(
    title: string,
    text: string,
    recoveryKey: string,
    confirm: (typed: string) => Promise<{
      database: Database;
      key: string;
      biometrics: boolean;
    } | null>,
  ): void {
    show({
      title,
      text,
      recoveryKey,
      actions: [
        {
          label: "Schlüssel weitergeben …",
          run: () => ports.share(recoveryKey),
        },
        {
          label: "Ich habe ihn gesichert",
          run: async () =>
            prove(() => newKey(title, text, recoveryKey, confirm), confirm),
        },
      ],
    });
  }

  /** Without the key on the screen: it has to come from where it was put */
  function prove(
    again: () => void,
    confirm: Parameters<typeof newKey>[3],
    error?: string,
  ): void {
    show({
      title: "Probe",
      text: "Hol den Wiederherstellungsschlüssel von dort, wo du ihn gesichert hast, und gib ihn ein.",
      error,
      input: {
        label: "Wiederherstellungsschlüssel",
        submit: (typed) =>
          attempt(async () => {
            const done = await confirm(typed);
            if (done) return finish(done.database, done.key, done.biometrics);
            prove(again, confirm, "Das stimmt nicht überein.");
          }),
      },
      actions: [
        { label: "Schlüssel noch einmal zeigen", run: async () => again() },
      ],
    });
  }

  async function open(key: string): Promise<void> {
    await enter(await openDatabase(key), key);
  }

  function biometrics(): Promise<void> {
    return attempt(async () => {
      const result = await vault.unlockWithBiometrics();
      if (result.key !== null) return open(result.key);
      lostBiometrics = result.reason === "none";
      usesPassword = await vault.hasPassword();
      if (usesPassword) return askForPassword();
      locked(
        lostBiometrics
          ? "Die Biometrie kann die Daten nicht öffnen. Gib den Wiederherstellungsschlüssel ein."
          : undefined,
      );
    });
  }

  function askForPassword(error?: string): void {
    show({
      title: "DAEX ist gesperrt",
      text: "Gib dein Passwort ein.",
      error,
      input: {
        label: "Passwort",
        password: true,
        submit: (typed) =>
          attempt(async () => {
            const result = await vault.unlockWithPassword(typed);
            if (result.key === null) return wrongPassword(result);
            // E.g. after a new fingerprint
            if (lostBiometrics) await vault.enableBiometrics(result.key);
            await open(result.key);
          }),
      },
      actions: [
        ...(lostBiometrics
          ? []
          : [{ label: "Mit Biometrie entsperren", run: biometrics }]),
        { label: "Passwort vergessen", run: async () => locked() },
      ],
    });
  }

  function wrongPassword(result: NoPassword): void {
    if (result.reason === "none") {
      usesPassword = false;
      return locked(
        "Das Passwort gilt hier nicht mehr. Gib den Wiederherstellungsschlüssel ein.",
      );
    }
    askForPassword(passwordError(result));
  }

  /** With the recovery key: without a password, or if it is forgotten */
  function locked(error?: string): void {
    show({
      title: "DAEX ist gesperrt",
      text: usesPassword
        ? "Öffne DAEX mit dem Wiederherstellungsschlüssel. Ein neues Passwort legst du danach unter „Sicherung, Sync und Sperre“ fest."
        : "Entsperre mit Biometrie oder mit dem Wiederherstellungsschlüssel. Nach dem Schlüssel fragt das Gerät eventuell noch einmal nach der Biometrie, um sie wieder einzurichten.",
      error,
      input: { label: "Wiederherstellungsschlüssel", submit: recover },
      actions: [
        usesPassword
          ? { label: "Zurück", run: async () => askForPassword() }
          : { label: "Mit Biometrie entsperren", run: biometrics },
      ],
    });
  }

  function recover(typed: string): Promise<void> {
    return attempt(async () => {
      const result = await vault.unlockWithRecoveryKey(typed);
      if (result.key !== null) {
        const database = await openDatabase(result.key);
        return finish(database, result.key, result.biometrics);
      }
      locked(
        result.reason === "typo"
          ? "Darin steckt ein Tippfehler."
          : "Dieser Schlüssel gehört nicht zu diesen Daten.",
      );
    });
  }

  async function lostRecord(error?: string): Promise<void> {
    const hasPassword = await vault.hasPassword();
    show({
      title: "Ein Teil der Schlüsseldaten fehlt",
      text: `Mit Biometrie${hasPassword ? " oder deinem Passwort" : ""} lassen sich deine Aufgaben vielleicht noch öffnen. Du bekommst dann einen neuen Wiederherstellungsschlüssel.`,
      error,
      ...(hasPassword && {
        input: {
          label: "Passwort",
          password: true,
          submit: (typed: string) =>
            attempt(async () => {
              const result = await vault.unlockWithPassword(typed);
              if (result.key !== null) return renew(result.key);
              await lostRecord(passwordError(result));
            }),
        },
      }),
      actions: [
        { label: "Mit Biometrie öffnen", run: repair },
        { label: "Sicherung einspielen", run: restore },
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
      await renew(result.key);
    });
  }

  async function renew(key: string): Promise<void> {
    const renewal = await vault.prepareNewRecoveryKey(key);
    newKey(
      "Neuer Wiederherstellungsschlüssel",
      "Der alte gilt nicht mehr. Schreibe den neuen auf.",
      renewal.recoveryKey,
      async (typed) => {
        const done = await renewal.confirm(typed, openDatabase);
        // However it was opened, it still can be
        return done && { database: done.database, key, biometrics: true };
      },
    );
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
