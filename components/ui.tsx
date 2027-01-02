import { Ionicons } from "@expo/vector-icons";
import * as Updates from "expo-updates";
import React from "react";
import {
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TextInputProps,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

/**
 * The look of the interface for the screens in front of it. Values from
 * daex-frontend: colors.module.scss, buttons.style.scss, structureBar.
 */

/** Loaded in app/_layout.tsx. Each weight is its own family on Android */
export const FONTS = {
  "JosefinSans-Bold": require("../assets/fonts/JosefinSans_700Bold.ttf"),
  "OpenSans-Regular": require("../assets/fonts/OpenSans_400Regular.ttf"),
  "OpenSans-SemiBold": require("../assets/fonts/OpenSans_600SemiBold.ttf"),
};

const LIGHT = {
  white: "#ffffff",
  grey150: "#f8f8f8",
  grey200: "#e5e5e5",
  grey700: "#5a5a5a",
  black: "#000000",
  red500: "#e7363c",
  blue150: "#e9f3fa",
  green150: "#e8fcf1",
  brown150: "#fdebdb",
  brown300: "#f1ceae",
};
const DARK: typeof LIGHT = {
  white: "#111111",
  grey150: "#414141",
  grey200: "#686868",
  grey700: "#d0d0d0",
  black: "#ffffff",
  red500: "#ff6b6b",
  blue150: "#1a2a3a",
  green150: "#193829",
  brown150: "#3e2f28",
  brown300: "#6b4e38",
};

const createStyles = (c: typeof LIGHT) =>
  StyleSheet.create({
    page: {
      flex: 1,
      backgroundColor: c.green150,
      // .bg__noise_daexgreen
      experimental_backgroundImage: `linear-gradient(${c.blue150}, ${c.green150})`,
    },
    // The page of the settings
    plain: {
      backgroundColor: c.grey150,
      experimental_backgroundImage: undefined,
    },
    fill: { flex: 1 },
    center: { alignItems: "center", justifyContent: "center" },
    content: { flexGrow: 1, padding: 15, gap: 10 },
    contentCentered: { justifyContent: "center" },
    contentBelowBar: { paddingTop: 0 },
    bar: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      marginHorizontal: 15,
      marginVertical: 10,
      padding: 10,
      borderRadius: 20,
      backgroundColor: c.white,
    },
    back: {
      width: 42,
      height: 42,
      borderRadius: 21,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: c.brown300,
    },
    card: {
      padding: 20,
      gap: 15,
      borderRadius: 20,
      backgroundColor: c.white,
    },
    title: { color: c.black, fontSize: 24, fontFamily: "JosefinSans-Bold" },
    heading: { color: c.black, fontSize: 20, fontFamily: "JosefinSans-Bold" },
    text: {
      color: c.grey700,
      fontSize: 16,
      lineHeight: 24,
      fontFamily: "OpenSans-Regular",
    },
    small: { fontSize: 13, textAlign: "center" },
    key: {
      color: c.black,
      backgroundColor: c.brown150,
      borderRadius: 15,
      padding: 15,
      fontSize: 20,
      lineHeight: 32,
      fontFamily: "monospace",
      textAlign: "center",
    },
    error: {
      color: c.red500,
      fontSize: 16,
      lineHeight: 24,
      fontFamily: "OpenSans-SemiBold",
    },
    input: {
      minHeight: 48,
      borderWidth: 1,
      borderColor: c.grey200,
      borderRadius: 15,
      paddingHorizontal: 15,
      paddingVertical: 10,
      backgroundColor: c.grey150,
      color: c.black,
      fontSize: 16,
      fontFamily: "OpenSans-Regular",
    },
    button: {
      minHeight: 48,
      borderWidth: 1,
      borderColor: c.brown300,
      borderRadius: 15,
      paddingHorizontal: 15,
      paddingVertical: 10,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: c.brown300,
    },
    buttonLight: { backgroundColor: c.white, borderColor: c.grey200 },
    pressed: { opacity: 0.7 },
    disabled: { opacity: 0.4 },
    buttonText: {
      color: c.black,
      fontSize: 16,
      fontFamily: "OpenSans-SemiBold",
      textAlign: "center",
    },
    choices: { flexDirection: "row", gap: 10 },
    choice: { flex: 1, paddingHorizontal: 4 },
  });

const THEMES = {
  light: { colors: LIGHT, styles: createStyles(LIGHT) },
  dark: { colors: DARK, styles: createStyles(DARK) },
};

export const useTheme = () =>
  THEMES[useColorScheme() === "dark" ? "dark" : "light"];

/** Scrolls, and keeps clear of the keyboard. Centered without a header */
export function Page({
  title,
  onBack,
  children,
}: {
  /** With a bar at the top, like the StructureBar of the interface */
  title?: string;
  onBack?: () => void;
  children: React.ReactNode;
}) {
  const { styles, colors } = useTheme();
  return (
    <SafeAreaView style={[styles.page, title && styles.plain]}>
      {title && (
        <View style={styles.bar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Zurück"
            hitSlop={10}
            onPress={onBack}
            style={styles.back}
          >
            <Ionicons name="caret-back" size={22} color={colors.black} />
          </Pressable>
          <Text numberOfLines={1} style={[styles.heading, styles.fill]}>
            {title}
          </Text>
        </View>
      )}
      <KeyboardAvoidingView style={styles.fill} behavior="padding">
        <ScrollView
          contentContainerStyle={[
            styles.content,
            title ? styles.contentBelowBar : styles.contentCentered,
          ]}
          keyboardShouldPersistTaps="handled"
        >
          {children}
          <TestVersion />
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

/** Which version the test app runs (app.config.js). Nothing in the real app */
function TestVersion() {
  const { styles } = useTheme();
  if (!Updates.isEnabled) return null;
  const at = Updates.createdAt?.toLocaleString("de-DE") ?? "unbekannt";
  return (
    <Text style={[styles.text, styles.small]}>
      {`Testversion, Stand ${at}${Updates.isEmbeddedLaunch ? " (Installation)" : ""}`}
    </Text>
  );
}

export function Card({
  title,
  children,
}: {
  title?: string;
  children: React.ReactNode;
}) {
  const { styles } = useTheme();
  return (
    <View style={styles.card}>
      {title && (
        <Text accessibilityRole="header" style={styles.heading}>
          {title}
        </Text>
      )}
      {children}
    </View>
  );
}

export function Input({
  ref,
  ...props
}: TextInputProps & { ref?: React.Ref<TextInput> }) {
  const { styles, colors } = useTheme();
  return (
    <TextInput
      ref={ref}
      style={styles.input}
      placeholderTextColor={colors.grey700}
      {...props}
    />
  );
}

export function PasswordInput({
  label,
  value,
  onChangeText,
  onSubmit,
}: {
  label: string;
  value: string;
  onChangeText: (text: string) => void;
  onSubmit?: () => void;
}) {
  return (
    <Input
      value={value}
      onChangeText={onChangeText}
      placeholder={label}
      accessibilityLabel={label}
      secureTextEntry
      autoCapitalize="none"
      autoCorrect={false}
      autoComplete="off"
      importantForAutofill="no"
      onSubmitEditing={onSubmit}
    />
  );
}

export function Button({
  label,
  onPress,
  disabled,
  light,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  /** Everything but the main action of a card */
  light?: boolean;
}) {
  const { styles } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        light && styles.buttonLight,
        pressed && styles.pressed,
        disabled && styles.disabled,
      ]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );
}
