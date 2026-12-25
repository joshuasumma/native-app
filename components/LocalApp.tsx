import React, { useCallback, useEffect, useState } from "react";
import { Alert, AppState, Modal } from "react-native";
import { BackupScreen } from "@/components/BackupScreen";
import { DaexWebView } from "@/components/DaexWebView";
import { Session } from "@/local/session";

/** The unlocked app: the tasks, and the backup on top of them */
export function LocalApp({
  session,
  onLock,
}: {
  session: Session;
  onLock: () => void;
}) {
  const { gateway, backup } = session;
  const [backupOpen, setBackupOpen] = useState(false);
  const openBackup = useCallback(() => setBackupOpen(true), []);

  useEffect(() => {
    // Failures show up as the reminder, once they last
    const copy = () => backup.copyIfChanged().catch(() => {});
    copy().then(async () => {
      if (!(await backup.status()).due) return;
      Alert.alert(
        "Sicherung fällig",
        "Seit über einer Woche gibt es Änderungen, die nur auf diesem Gerät liegen.",
        [
          { text: "Später", style: "cancel" },
          { text: "Sichern", onPress: openBackup },
        ],
      );
    });
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background") copy();
    });
    return () => sub.remove();
  }, [backup, openBackup]);

  return (
    <>
      <DaexWebView gateway={gateway} onOpenBackup={openBackup} />
      <Modal
        visible={backupOpen}
        animationType="slide"
        onRequestClose={() => setBackupOpen(false)}
      >
        <BackupScreen
          session={session}
          onLock={onLock}
          onClose={() => setBackupOpen(false)}
        />
      </Modal>
    </>
  );
}
