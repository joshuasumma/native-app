import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { pickTextFile } from "@/local/expoFolders";
import {
  importInto,
  openDatabase,
  Session,
  startSession,
  vault,
} from "@/local/session";
import { Screen, unlockFlow } from "@/local/unlockFlow";

/**
 * The screens of the unlock flow, in front of the tasks. Kept plain; the design
 * comes with locking (step 6).
 */

const confirm = (title: string, text: string, action: string) =>
  new Promise<boolean>((resolve) => {
    Alert.alert(
      title,
      text,
      [
        { text: "Abbrechen", style: "cancel", onPress: () => resolve(false) },
        { text: action, style: "destructive", onPress: () => resolve(true) },
      ],
      { cancelable: false },
    );
  });

export function LocalGate({
  children,
}: {
  children: (session: Session) => React.ReactNode;
}) {
  // The number gives every screen its own, empty input
  const [shown, setShown] = useState<{ screen: Screen; number: number }>();
  const [session, setSession] = useState<Session>();

  useEffect(() => {
    let number = 0;
    unlockFlow({
      vault,
      openDatabase,
      confirm,
      importInto,
      pickBackup: pickTextFile,
      show: (screen) =>
        setShown(screen ? { screen, number: ++number } : undefined),
      enter: async (database, key) =>
        setSession(await startSession(database, key)),
    }).begin();
  }, []);

  if (session) return <>{children(session)}</>;

  if (!shown) {
    return (
      <View style={[styles.page, styles.center]}>
        <ActivityIndicator />
      </View>
    );
  }

  return <ScreenView key={shown.number} screen={shown.screen} />;
}

function ScreenView({ screen }: { screen: Screen }) {
  const { title, text, recoveryKey, input, actions, error } = screen;
  const [typed, setTyped] = useState("");

  return (
    <SafeAreaView style={styles.page}>
      <KeyboardAvoidingView style={styles.fill} behavior="padding">
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={styles.title}>{title}</Text>
          <Text style={styles.text}>{text}</Text>
          {recoveryKey && <Text style={styles.key}>{recoveryKey}</Text>}
          {error && <Text style={styles.error}>{error}</Text>}
          {input && (
            <>
              <TextInput
                style={styles.input}
                value={typed}
                onChangeText={setTyped}
                placeholder={input.label}
                placeholderTextColor="#888"
                accessibilityLabel={input.label}
                autoCapitalize="characters"
                autoCorrect={false}
                autoComplete="off"
                importantForAutofill="no"
                multiline
              />
              <Button
                label="Weiter"
                disabled={!typed.trim()}
                onPress={() => input.submit(typed)}
              />
            </>
          )}
          {actions?.map(({ label, run }) => (
            <Button key={label} label={label} onPress={run} />
          ))}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

export function Button({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, disabled && styles.disabled]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

export const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: "#151718" },
  fill: { flex: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  content: { flexGrow: 1, justifyContent: "center", padding: 24, gap: 16 },
  title: { color: "#fff", fontSize: 22, fontWeight: "600" },
  text: { color: "#ccc", fontSize: 16, lineHeight: 22 },
  key: {
    color: "#fff",
    fontSize: 20,
    lineHeight: 32,
    fontFamily: "monospace",
    textAlign: "center",
  },
  error: { color: "#ff8a80", fontSize: 15 },
  input: {
    borderWidth: 1,
    borderColor: "#555",
    borderRadius: 8,
    padding: 12,
    color: "#fff",
    fontSize: 16,
  },
  button: {
    backgroundColor: "#2f6f8f",
    borderRadius: 8,
    padding: 14,
    alignItems: "center",
  },
  disabled: { opacity: 0.4 },
  buttonText: { color: "#fff", fontSize: 16, fontWeight: "600" },
});
