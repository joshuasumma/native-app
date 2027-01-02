import React, { useCallback, useEffect, useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import { SyncSection } from "@/components/SyncSection";
import { PasswordSection } from "@/components/PasswordSection";
import { Button, Card, Page, useTheme } from "@/components/ui";
import { BackupStatus } from "@/local/BackupService";
import { GRACE_CHOICES } from "@/local/lock";
import { Session } from "@/local/session";

/** The backup, the sync and the lock: what the app decides, not the WebView */
export function BackupScreen({
  session,
  onLock,
  onClose,
}: {
  session: Session;
  onLock: () => void;
  onClose: () => void;
}) {
  const { backup } = session;
  const { styles } = useTheme();
  const [grace, setGrace] = useState(session.lock.minutes);
  const [status, setStatus] = useState<BackupStatus>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();

  const refresh = useCallback(() => backup.status().then(setStatus), [backup]);
  useEffect(() => {
    refresh();
  }, [refresh]);

  const run = async (work: () => Promise<boolean | void>, done: string) => {
    setBusy(true);
    setMessage(undefined);
    try {
      if ((await work()) !== false) setMessage(done);
    } catch (error) {
      setMessage(
        `Das hat nicht geklappt: ${error instanceof Error ? error.message : error}`,
      );
    }
    await refresh();
    setBusy(false);
  };

  const exportOpen = () =>
    Alert.alert(
      "Unverschlüsselt exportieren?",
      "Die Datei enthält alle Aufgaben im Klartext. Wer sie bekommt, kann alles lesen.",
      [
        { text: "Abbrechen", style: "cancel" },
        {
          text: "Exportieren",
          style: "destructive",
          onPress: () => run(() => backup.exportOpen(), "Exportiert."),
        },
      ],
    );

  return (
    <Page title="Sicherung, Sync und Sperre" onBack={onClose}>
      <Card title="Sicherung">
        <Text style={styles.text}>
          Die Sicherung ist verschlüsselt. Zum Einspielen brauchst du deinen
          Wiederherstellungsschlüssel. Lege sie nicht nur auf diesem Gerät ab.
        </Text>
        {status && (
          <Text style={styles.text}>
            {status.lastAt
              ? `Zuletzt gesichert: ${status.lastAt.toLocaleString("de-DE")}`
              : "Noch nie gesichert."}
            {status.changed && status.lastAt ? "\nSeitdem geändert." : ""}
            {status.automatic === "on"
              ? "\nAutomatische Kopie ist an."
              : status.automatic === "unsupported"
                ? "\nAutomatisch geht auf diesem Gerät nicht; DAEX erinnert dich."
                : ""}
          </Text>
        )}
        {message && <Text style={styles.text}>{message}</Text>}
        <Button
          label="Sicherung speichern …"
          disabled={busy}
          onPress={() => run(() => backup.saveToFolder(), "Gesichert.")}
        />
        {status?.automatic === "off" && (
          <Button
            label="Automatisch in einen Ordner …"
            light
            disabled={busy}
            onPress={() =>
              run(() => backup.startAutomatic(), "Gesichert und eingerichtet.")
            }
          />
        )}
        {status?.automatic === "on" && (
          <Button
            label="Automatische Kopie ausschalten"
            light
            disabled={busy}
            onPress={() => run(() => backup.stopAutomatic(), "Ausgeschaltet.")}
          />
        )}
        <Button
          label="Unverschlüsselt exportieren (JSON) …"
          light
          disabled={busy}
          onPress={exportOpen}
        />
      </Card>
      <SyncSection session={session} onBackup={refresh} />
      <Card title="Sperre">
        <Text style={styles.text}>
          DAEX sperrt, wenn du die App länger als so verlässt:
        </Text>
        <View style={styles.choices}>
          {GRACE_CHOICES.map((minutes) => (
            <Pressable
              key={minutes}
              accessibilityRole="radio"
              accessibilityState={{ checked: grace === minutes }}
              onPress={() =>
                session.setGraceMinutes(minutes).then(() => setGrace(minutes))
              }
              style={[
                styles.button,
                styles.choice,
                grace !== minutes && styles.buttonLight,
              ]}
            >
              <Text style={styles.buttonText}>
                {minutes === 0 ? "Sofort" : `${minutes} min`}
              </Text>
            </Pressable>
          ))}
        </View>
        <Button light label="Jetzt sperren" disabled={busy} onPress={onLock} />
        <PasswordSection password={session.password} />
      </Card>
    </Page>
  );
}
