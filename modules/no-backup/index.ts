import { requireNativeModule } from "expo";
import { Platform } from "react-native";

/**
 * Keeps a directory out of the iOS device backup. Android needs nothing here,
 * the whole app is excluded in its manifest (plugins/withNoDeviceBackup).
 */
export function excludeFromDeviceBackup(directory: string): void {
  if (Platform.OS !== "ios") return;
  requireNativeModule("NoBackup").exclude(directory);
}
