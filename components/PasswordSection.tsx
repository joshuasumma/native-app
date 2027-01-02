import React, { useEffect, useState } from "react";
import { Alert, Text } from "react-native";
import { Button, PasswordInput, useTheme } from "@/components/ui";
import { Session } from "@/local/session";
import { passwordProblem } from "@/local/unlockFlow";

/** The password to unlock with on this device: set, change, remove */
export function PasswordSection({
  password,
}: {
  password: Session["password"];
}) {
  const { styles } = useTheme();
  const [exists, setExists] = useState<boolean>();
  const [isOpen, setIsOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [repeated, setRepeated] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();

  useEffect(() => {
    password.exists().then(setExists, () => setExists(false));
  }, [password]);

  const close = () => {
    setIsOpen(false);
    setTyped("");
    setRepeated("");
    setError(undefined);
  };

  const run = async (work: () => Promise<void>, done: string) => {
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      await work();
      close();
      setMessage(done);
    } catch (failure) {
      setError(
        `Das hat nicht geklappt: ${failure instanceof Error ? failure.message : failure}`,
      );
    }
    setExists(await password.exists().catch(() => false));
    setBusy(false);
  };

  const save = () => {
    const problem = passwordProblem(typed, repeated);
    if (problem) return setError(problem);
    run(() => password.set(typed), "Das Passwort gilt ab jetzt.");
  };

  const remove = () =>
    Alert.alert(
      "Passwort entfernen?",
      "DAEX öffnet dann nur noch mit Biometrie oder dem Wiederherstellungsschlüssel.",
      [
        { text: "Abbrechen", style: "cancel" },
        {
          text: "Entfernen",
          style: "destructive",
          onPress: () => run(() => password.remove(), "Entfernt."),
        },
      ],
    );

  if (exists === undefined) return null;

  return (
    <>
      <Text style={styles.text}>
        {exists
          ? "Auf diesem Gerät kannst du auch mit deinem Passwort entsperren."
          : "Mit einem Passwort entsperrst du auch ohne Biometrie, ohne den langen Wiederherstellungsschlüssel. Es gilt nur auf diesem Gerät, nicht für Sicherungen."}
      </Text>
      {isOpen && (
        <>
          <PasswordInput
            label="Neues Passwort"
            value={typed}
            onChangeText={setTyped}
          />
          <PasswordInput
            label="Passwort wiederholen"
            value={repeated}
            onChangeText={setRepeated}
            onSubmit={save}
          />
        </>
      )}
      {error && <Text style={styles.error}>{error}</Text>}
      {message && <Text style={styles.text}>{message}</Text>}
      {isOpen ? (
        <>
          <Button
            label="Passwort speichern"
            disabled={busy || !typed}
            onPress={save}
          />
          <Button light label="Abbrechen" disabled={busy} onPress={close} />
        </>
      ) : (
        <>
          <Button
            light
            label={exists ? "Passwort ändern …" : "Passwort festlegen …"}
            disabled={busy}
            onPress={() => {
              setMessage(undefined);
              setIsOpen(true);
            }}
          />
          {exists && (
            <Button
              light
              label="Passwort entfernen …"
              disabled={busy}
              onPress={remove}
            />
          )}
        </>
      )}
    </>
  );
}
