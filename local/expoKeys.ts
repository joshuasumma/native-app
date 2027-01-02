import {
  aesDecryptAsync,
  aesEncryptAsync,
  AESEncryptionKey,
  AESSealedData,
  CryptoDigestAlgorithm,
  digest,
  getRandomBytesAsync,
} from "expo-crypto";
import { Directory, File } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { defaultDatabaseDirectory } from "expo-sqlite";
import { Platform } from "react-native";
import { devicePassword } from "./expoPassword";
import { KeyVault } from "./keys";

const ENTRY = "daex.databaseKey";

/** A backup is megabytes of hex: no array of matches in between */
const fromHex = (hex: string) => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
  }
  return bytes;
};

/** The key management of one workspace on this device */
export function deviceKeyVault(
  databaseName: string,
  // Shown by the system when it asks for the biometrics
  prompt: string,
): KeyVault {
  const options: SecureStore.SecureStoreOptions = {
    requireAuthentication: true,
    authenticationPrompt: prompt,
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    keychainService: `${ENTRY}.${databaseName}`,
  };
  const directory = `file://${defaultDatabaseDirectory}`;
  const file = (name: string) => new File(directory, name);
  const record = `${databaseName}.vault.json`;

  return new KeyVault({
    random: getRandomBytesAsync,
    sha256: async (data) =>
      new Uint8Array(
        await digest(CryptoDigestAlgorithm.SHA256, new Uint8Array(data)),
      ),
    // Android takes sealed data as bytes only, whatever the types say
    seal: async (key, data) => {
      const sealed = await aesEncryptAsync(
        data,
        await AESEncryptionKey.import(key),
      );
      const bytes = await sealed.combined();
      return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    },
    unseal: async (key, sealed) =>
      aesDecryptAsync(
        AESSealedData.fromCombined(fromHex(sealed)),
        await AESEncryptionKey.import(key),
      ),
    record: {
      // The new one is left if writing stopped before it replaced the old one
      read: async () => {
        for (const name of [record, `${record}.new`]) {
          if (file(name).exists) return file(name).text();
        }
        return null;
      },
      write: async (value) => {
        // Before the first database there is no directory yet
        new Directory(directory).create({
          idempotent: true,
          intermediates: true,
        });
        const next = file(`${record}.new`);
        next.write(value);
        await next.move(file(record), { overwrite: true });
      },
      setAside: async () => {
        for (const name of [record, `${record}.new`]) {
          const found = file(name);
          if (found.exists) found.rename(`${name}.old-${Date.now()}`);
        }
      },
    },
    biometrics: {
      available: () => SecureStore.canUseBiometricAuthentication(),
      save: async (value) => {
        // iOS cannot overwrite the entry of other biometrics, and does not ask
        // when adding one. Android replaces it, and keeps it if cancelled
        if (Platform.OS === "ios") {
          await SecureStore.deleteItemAsync(ENTRY, options);
        }
        await SecureStore.setItemAsync(ENTRY, value, options);
      },
      load: () => SecureStore.getItemAsync(ENTRY, options),
      remove: () => SecureStore.deleteItemAsync(ENTRY, options),
    },
    password: devicePassword(databaseName),
    database: {
      exists: async () => file(databaseName).exists,
      setAside: async () => {
        const aside = `${databaseName}.unfinished-${Date.now()}`;
        // With the journal: it must not be applied to the next database
        for (const suffix of ["", "-journal", "-wal", "-shm"]) {
          const found = file(databaseName + suffix);
          if (found.exists) found.rename(aside + suffix);
        }
      },
    },
  });
}
