import * as ScreenCapture from "expo-screen-capture";
import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Image,
  Platform,
  Share,
  Text,
  View,
} from "react-native";
import {
  Button,
  Card,
  Input,
  Page,
  PasswordInput,
  useTheme,
} from "@/components/ui";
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
 * The screens of the unlock flow, in front of the tasks, and the lock that
 * brings them back.
 */

/** Nothing of the app in the app switcher, on Android no screenshots either */
function hideFromSystem() {
  ScreenCapture.preventScreenCaptureAsync().catch(() => {});
  if (Platform.OS === "ios") {
    ScreenCapture.enableAppSwitcherProtectionAsync(1).catch(() => {});
  }
}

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
  children: (session: Session, lock: () => void) => React.ReactNode;
}) {
  // The number gives every screen its own, empty input
  const [shown, setShown] = useState<{ screen: Screen; number: number }>();
  const [session, setSession] = useState<Session>();
  const { styles } = useTheme();

  // Once: everything it gets stays the same
  const [flow] = useState(() => {
    let number = 0;
    return unlockFlow({
      vault,
      openDatabase,
      confirm,
      importInto,
      pickBackup: pickTextFile,
      share: async (message) => void (await Share.share({ message })),
      show: (screen) =>
        setShown(screen ? { screen, number: ++number } : undefined),
      enter: async (database, key) =>
        setSession(await startSession(database, key)),
    });
  });

  useEffect(() => {
    hideFromSystem();
    flow.begin();
  }, [flow]);

  /** Takes the tasks and the WebView off the screen, then closes and asks */
  const lock = useCallback(async () => {
    if (!session) return;
    setSession(undefined);
    // Closing fails only if it is gone already; the way back stays open
    await session.close().catch(() => {});
    await flow.begin();
  }, [session, flow]);

  useEffect(() => {
    if (!session) return;
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background") session.lock.leave();
      if (state === "active" && session.lock.returned()) lock();
    });
    return () => sub.remove();
  }, [session, lock]);

  if (session) return <>{children(session, lock)}</>;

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
  const [repeated, setRepeated] = useState("");
  const { styles } = useTheme();
  const submit = () => {
    if (typed.trim()) input?.submit(typed, repeated);
  };
  // With an input "Weiter" is the main action. With a new key it is the last
  // one: going on once the key is safe
  const main = input ? -1 : recoveryKey ? (actions?.length ?? 0) - 1 : 0;

  return (
    <Page>
      <Image
        source={require("../assets/images/logo.png")}
        style={{
          width: 96,
          height: 96,
          borderRadius: 20,
          alignSelf: "center",
        }}
        resizeMode="contain"
        accessible={false}
      />
      <Card>
        <Text accessibilityRole="header" style={styles.title}>
          {title}
        </Text>
        <Text style={styles.text}>{text}</Text>
        {recoveryKey && <Text style={styles.key}>{recoveryKey}</Text>}
        {error && <Text style={styles.error}>{error}</Text>}
        {input && (
          <>
            {input.password ? (
              <PasswordInput
                label={input.label}
                value={typed}
                onChangeText={setTyped}
                onSubmit={input.repeat ? undefined : submit}
              />
            ) : (
              <Input
                value={typed}
                onChangeText={setTyped}
                placeholder={input.label}
                accessibilityLabel={input.label}
                autoCapitalize="characters"
                autoCorrect={false}
                autoComplete="off"
                importantForAutofill="no"
                multiline
              />
            )}
            {input.repeat && (
              <PasswordInput
                label={input.repeat}
                value={repeated}
                onChangeText={setRepeated}
                onSubmit={submit}
              />
            )}
            <Button
              label={input.repeat ? "Passwort festlegen" : "Weiter"}
              disabled={!typed.trim()}
              onPress={submit}
            />
          </>
        )}
        {actions?.map(({ label, run }, index) => (
          <Button
            key={label}
            label={label}
            light={index !== main}
            onPress={run}
          />
        ))}
      </Card>
    </Page>
  );
}
