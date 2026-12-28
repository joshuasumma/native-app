import Constants from "expo-constants";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Text, TextInput } from "react-native";
import { Button, styles } from "@/components/LocalGate";
import { Session } from "@/local/session";
import {
  ConnectProblem,
  Offer,
  SyncFailure,
  SyncStatus,
} from "@/local/SyncService";
import { RejectedChange } from "@/local/SyncStore";

/**
 * Connecting to a DAEX server and what became of it. Here and not in the
 * WebView, which knows neither the server nor its credentials.
 */

const PROBLEMS: Record<ConnectProblem, string> = {
  OFFLINE: "Der Server ist gerade nicht erreichbar.",
  REMOVED:
    "Dieses Gerät wurde auf dem Server entfernt. Trenne es und verbinde es neu, die Aufgaben bleiben.",
  OUTDATED:
    "App und Server passen nicht zusammen. Aktualisiere, was von beiden älter ist.",
  FAILED: "Der Server hat nicht richtig geantwortet.",
  ADDRESS:
    "Unter dieser Adresse ist kein DAEX-Server. Gib nur die Domain ein, z. B. daex.example.org.",
  CODE: "Der Code ist falsch oder abgelaufen. Erzeuge im Browser einen neuen.",
  TOO_OFTEN: "Zu viele Versuche. Warte eine Stunde.",
};

const REASONS: Record<string, string> = {
  GONE: "Auf dem Server endgültig gelöscht",
  FORBIDDEN: "Gehört dort zu einem anderen Konto",
  CONFLICT:
    "Mit anderen geteilt oder dort gerade geändert. Den Bereich einer geteilten Aufgabe änderst du im Browser",
  INVALID: "Vom Server nicht angenommen",
};
const AREA_REASONS: Record<string, string> = {
  GONE: "Auf dem Server gelöscht, oder der Bereich darüber",
  FORBIDDEN:
    "Dort sind auch andere dabei. Ändern kannst du den Bereich im Browser",
  CONFLICT:
    "Darin sind Ziele oder eine Verbindung zu einer anderen App. Löschen kannst du ihn im Browser",
  INVALID: "Vom Server nicht angenommen",
};

const count = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;
const tasks = (n: number) => count(n, "Aufgabe", "Aufgaben");
const PROJECT_REASONS: Record<string, string> = {
  GONE: "Auf dem Server gelöscht, oder inzwischen mit anderen geteilt",
  FORBIDDEN: "Dafür fehlt dir das Recht",
  CONFLICT: "Zwei Aufgaben hätten aufeinander gewartet",
  INVALID: "Vom Server nicht angenommen",
};

/** "2 Aufgaben und 1 Bereich", and whether that is more than one */
const contents = (nTasks: number, nAreas: number, nProjects: number) => {
  const others = [
    nProjects && count(nProjects, "Projekt", "Projekte"),
    nAreas && count(nAreas, "Bereich", "Bereiche"),
  ].filter((part) => !!part);
  const parts = [tasks(nTasks), ...others];
  const last = parts.length > 1 ? ` und ${parts.pop()}` : "";
  return {
    text: parts.join(", ") + last,
    isOne: nTasks === 1 && !others.length,
  };
};

const problemOf = (error: unknown) =>
  error instanceof SyncFailure
    ? PROBLEMS[error.problem]
    : "Das hat nicht geklappt.";

export function SyncSection({
  session,
  onBackup,
}: {
  session: Session;
  /** A backup was made */
  onBackup: () => void;
}) {
  const { sync, backup } = session;
  const [status, setStatus] = useState<SyncStatus>();
  const [rejected, setRejected] = useState<RejectedChange[]>([]);
  const [form, setForm] = useState<{ address: string; code: string }>();
  const [offer, setOffer] = useState<Offer>();
  const codeInput = useRef<TextInput>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const refresh = useCallback(
    () =>
      Promise.all([sync.status(), sync.listRejected()]).then(
        ([newStatus, newRejected]) => {
          setStatus(newStatus);
          setRejected(newRejected);
        },
        // Only once the database is locked, and this is gone then as well
        () => {},
      ),
    [sync],
  );

  useEffect(() => {
    refresh();
    const stop = sync.subscribe(refresh);
    return () => {
      stop();
      // Closed without an answer
      sync.decline();
    };
  }, [sync, refresh]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (reason) {
      setError(problemOf(reason));
    }
    await refresh();
    setBusy(false);
  };

  const look = () =>
    run(async () => {
      const name = Constants.deviceName ?? "Handy";
      setOffer(await sync.prepare(form!.address, form!.code, name));
    });

  const connect = () =>
    run(async () => {
      const { changed, lastAt } = await backup.status();
      if (changed || !lastAt) {
        // Cancelled: nothing is connected without it
        if (!(await backup.saveToFolder())) return;
        onBackup();
      }
      await sync.accept();
      setOffer(undefined);
      setForm(undefined);
    });

  const cancel = () => {
    setOffer(undefined);
    setForm(undefined);
    run(() => sync.decline());
  };

  const disconnect = () =>
    Alert.alert(
      "Vom Server trennen?",
      "Die Aufgaben bleiben auf diesem Gerät und auf dem Server, gleichen sich aber nicht mehr ab.",
      [
        { text: "Abbrechen", style: "cancel" },
        {
          text: "Trennen",
          style: "destructive",
          onPress: () => run(() => sync.disconnect()),
        },
      ],
    );

  const toServer =
    offer &&
    contents(offer.toServer, offer.areas.toServer, offer.projects.toServer);
  const toDevice =
    offer &&
    contents(offer.toDevice, offer.areas.toDevice, offer.projects.toDevice);

  return (
    <>
      <Text style={styles.title}>Sync</Text>
      {status?.server ? (
        <>
          <Text style={styles.text}>
            {`Verbunden mit ${status.server.replace("https://", "")}`}
            {status.email ? `\nKonto: ${status.email}` : ""}
            {`\n${
              status.running
                ? "Gleicht gerade ab …"
                : status.lastAt
                  ? `Zuletzt abgeglichen: ${status.lastAt.toLocaleString("de-DE")}`
                  : "Noch nicht abgeglichen."
            }`}
            {status.waiting
              ? `\n${count(status.waiting, "Änderung wartet", "Änderungen warten")} auf den Abgleich.`
              : ""}
          </Text>
          {status.problem && !status.running && (
            <Text style={styles.error}>{PROBLEMS[status.problem]}</Text>
          )}
          <Button
            label="Jetzt abgleichen"
            disabled={busy || status.running}
            onPress={() => run(() => sync.syncNow())}
          />
          <Button
            label="Vom Server trennen …"
            disabled={busy}
            onPress={disconnect}
          />
        </>
      ) : offer ? (
        <>
          <Text style={styles.text}>
            {`${offer.server.replace("https://", "")}, Konto ${offer.email}\n\n`}
            {offer.isOther
              ? `Dieses Handy war mit einem anderen Konto verbunden. ${toServer!.text} von hier ${
                  toServer!.isOne ? "wird" : "werden"
                } in dieses Konto kopiert. Gehst du später zum alten Konto zurück, sind sie dort doppelt.`
              : `${toServer!.text} nur auf diesem Gerät: ${
                  toServer!.isOne ? "kommt" : "kommen"
                } auf den Server.`}
            {`\n${toDevice!.text} nur auf dem Server: ${
              toDevice!.isOne ? "kommt" : "kommen"
            } auf dieses Gerät.`}
            {offer.toDelete
              ? `\n${tasks(offer.toDelete)} auf dem Server endgültig gelöscht: ${
                  offer.toDelete === 1 ? "verschwindet" : "verschwinden"
                } auch hier.`
              : ""}
            {offer.projects.toDelete
              ? `\n${count(offer.projects.toDelete, "Projekt", "Projekte")} auf dem Server gelöscht: ${
                  offer.projects.toDelete === 1
                    ? "verschwindet"
                    : "verschwinden"
                } auch hier, die Aufgaben darin bleiben.`
              : ""}
            {offer.areas.toDelete
              ? `\n${count(offer.areas.toDelete, "Bereich", "Bereiche")} auf dem Server gelöscht: ${
                  offer.areas.toDelete === 1 ? "verschwindet" : "verschwinden"
                } auch hier, die Aufgaben darin bleiben.`
              : ""}
            {offer.areas.toServer && offer.areas.toDevice
              ? "\nGleichnamige Bereiche werden nicht zusammengelegt."
              : ""}
            {
              "\n\nErledigte und gelöschte Aufgaben zählen mit. Hat sich seit der letzten Sicherung etwas geändert, fragt die App zuerst nach einem Ordner für eine neue.\n\nWer den Server oder seine Datenbank betreibt, kann die Aufgaben dort lesen."
            }
          </Text>
          <Button label="Verbinden" disabled={busy} onPress={connect} />
          <Button label="Abbrechen" disabled={busy} onPress={cancel} />
        </>
      ) : form ? (
        <>
          <Text style={styles.text}>
            Melde dich im Browser an deinem DAEX-Server an und erzeuge dort in
            den Einstellungen unter „Verbundene Geräte“ einen Code.
          </Text>
          <TextInput
            style={styles.input}
            value={form.address}
            onChangeText={(address) => setForm({ ...form, address })}
            placeholder="Adresse, z. B. daex.example.org"
            placeholderTextColor="#888"
            accessibilityLabel="Adresse des Servers"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="next"
            submitBehavior="submit"
            onSubmitEditing={() => codeInput.current?.focus()}
          />
          <TextInput
            style={styles.input}
            ref={codeInput}
            value={form.code}
            onChangeText={(code) => setForm({ ...form, code })}
            placeholder="Code"
            placeholderTextColor="#888"
            accessibilityLabel="Code"
            autoCapitalize="characters"
            autoCorrect={false}
            autoComplete="off"
          />
          <Button
            label="Weiter"
            disabled={busy || !form.address.trim() || !form.code.trim()}
            onPress={look}
          />
          <Button label="Abbrechen" disabled={busy} onPress={cancel} />
        </>
      ) : (
        <>
          <Text style={styles.text}>
            Deine Aufgaben liegen nur auf diesem Gerät. Mit einem DAEX-Server
            hast du sie auch im Browser und auf anderen Geräten.
          </Text>
          {!!status && (
            <Button
              label="Mit einem Server verbinden …"
              disabled={busy}
              onPress={() => setForm({ address: "", code: "" })}
            />
          )}
        </>
      )}
      {error && <Text style={styles.error}>{error}</Text>}
      {rejected.length > 0 && (
        <>
          <Text style={styles.text}>
            Das hat der Server nicht übernommen. Texte daraus kannst du gedrückt
            halten und kopieren:
          </Text>
          {rejected.map(
            ({ opId, title, reason, text, isOnlyHere, ...about }) => (
              <Text key={opId} selectable style={styles.text}>
                {about.isProject
                  ? `• Projekt ${title ?? ""}: ${PROJECT_REASONS[reason] ?? PROJECT_REASONS.INVALID}`
                  : about.isArea
                    ? `• Bereich ${title}: ${AREA_REASONS[reason] ?? AREA_REASONS.INVALID}`
                    : `• ${title || "Gelöschte Aufgabe"}: ${REASONS[reason] ?? REASONS.INVALID}`}
                {isOnlyHere ? ". Sie bleibt nur auf diesem Gerät." : ""}
                {text && !isOnlyHere ? `\n${text}` : ""}
              </Text>
            ),
          )}
          {rejected.some(({ isOnlyHere }) => !isOnlyHere) && (
            <Button
              label="Gesehen, Hinweise entfernen"
              disabled={busy}
              onPress={() => run(() => sync.dismissRejected())}
            />
          )}
        </>
      )}
    </>
  );
}
