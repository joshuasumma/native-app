import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  aesDecryptAsync,
  aesEncryptAsync,
  AESEncryptionKey,
  AESSealedData,
  CryptoDigestAlgorithm,
  digest,
  getRandomBytesAsync,
} from "expo-crypto";
import { File } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { defaultDatabaseDirectory, deleteDatabaseAsync } from "expo-sqlite";
import { KeyVault } from "./keys";

const ENTRY = "daex.databaseKey";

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
  const record = `daex.vault.${databaseName}`;
  const file = () =>
    new File(`file://${defaultDatabaseDirectory}`, databaseName);

  return new KeyVault({
    random: getRandomBytesAsync,
    sha256: async (data) =>
      new Uint8Array(
        await digest(CryptoDigestAlgorithm.SHA256, new Uint8Array(data)),
      ),
    seal: async (key, data) => {
      const sealed = await aesEncryptAsync(
        data,
        await AESEncryptionKey.import(key),
      );
      return sealed.combined("base64");
    },
    unseal: async (key, sealed) =>
      aesDecryptAsync(
        AESSealedData.fromCombined(sealed),
        await AESEncryptionKey.import(key),
      ),
    record: {
      read: () => AsyncStorage.getItem(record),
      write: (value) => AsyncStorage.setItem(record, value),
    },
    biometrics: {
      available: () => SecureStore.canUseBiometricAuthentication(),
      save: (value) => SecureStore.setItemAsync(ENTRY, value, options),
      load: () => SecureStore.getItemAsync(ENTRY, options),
      remove: () => SecureStore.deleteItemAsync(ENTRY, options),
    },
    database: {
      exists: async () => file().exists,
      delete: () => deleteDatabaseAsync(databaseName),
    },
  });
}
