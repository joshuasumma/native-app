import React, { useCallback, useEffect, useState } from "react";
import { Alert, ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Button, styles } from "@/components/LocalGate";
import { BackupService, BackupStatus } from "@/local/BackupService";

export function BackupScreen({
  backup,
  onClose,
}: {
  backup: BackupService;
  onClose: () => void;
}) {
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
    <SafeAreaView style={styles.page}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Sicherung</Text>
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
            disabled={busy}
            onPress={() =>
              run(() => backup.startAutomatic(), "Gesichert und eingerichtet.")
            }
          />
        )}
        {status?.automatic === "on" && (
          <Button
            label="Automatische Kopie ausschalten"
            disabled={busy}
            onPress={() => run(() => backup.stopAutomatic(), "Ausgeschaltet.")}
          />
        )}
        <Button
          label="Unverschlüsselt exportieren (JSON) …"
          disabled={busy}
          onPress={exportOpen}
        />
        <Button label="Schließen" disabled={busy} onPress={onClose} />
      </ScrollView>
    </SafeAreaView>
  );
}
