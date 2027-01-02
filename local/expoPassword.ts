import {
  CryptoDigestAlgorithm,
  digestStringAsync,
  getRandomBytesAsync,
} from "expo-crypto";
import { File } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { defaultDatabaseDirectory } from "expo-sqlite";
import { connect } from "./expoDatabase";
import { KeyPorts } from "./keys";

/**
 * The database key behind a password (decision 0021): in a small encrypted
 * database of its own, since SQLCipher derives its key from a password slowly
 * (PBKDF2, 256,000 rounds) and natively. The password is mixed with a secret
 * from the keystore, so that whoever copies the files cannot try any.
 */
export function devicePassword(databaseName: string): KeyPorts["password"] {
  const options: SecureStore.SecureStoreOptions = {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    keychainService: `daex.password.${databaseName}`,
  };
  const SECRET = "daex.passwordSecret";
  const TRIES = "daex.passwordTries";
  const name = `${databaseName}.password`;
  const next = `${name}.new`;
  const file = (fileName: string) =>
    new File(`file://${defaultDatabaseDirectory}`, fileName);
  const discard = (fileName: string) => {
    for (const suffix of ["", "-journal"]) {
      const found = file(fileName + suffix);
      if (found.exists) found.delete();
    }
  };

  const passphrase = (secret: string, password: string) =>
    digestStringAsync(
      CryptoDigestAlgorithm.SHA256,
      `daex:password:v1:${secret}:${password}`,
    );

  const readFrom = async (fileName: string, phrase: string) => {
    const { connection } = await connect(fileName, phrase, "password");
    try {
      const [row] = await connection.all<{ value: string }>(
        "SELECT value FROM entry",
      );
      return row?.value ?? null;
    } finally {
      await connection.close();
    }
  };

  return {
    exists: async () =>
      file(name).exists &&
      (await SecureStore.getItemAsync(SECRET, options)) !== null,
    save: async (password, value) => {
      let secret = await SecureStore.getItemAsync(SECRET, options);
      if (!secret) {
        const bytes = await getRandomBytesAsync(32);
        secret = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
          "",
        );
        await SecureStore.setItemAsync(SECRET, secret, options);
      }
      const phrase = await passphrase(secret, password);
      // From one that stopped halfway
      discard(next);
      const { connection } = await connect(next, phrase, "password");
      try {
        await connection.exec("CREATE TABLE entry (value TEXT NOT NULL)");
        await connection.run("INSERT INTO entry VALUES (?)", [value]);
      } finally {
        await connection.close();
      }
      // The old password works until the new one has proven to
      if ((await readFrom(next, phrase)) !== value) {
        throw new Error("The password was not stored");
      }
      await file(next).move(file(name), { overwrite: true });
    },
    load: async (password) => {
      const secret = await SecureStore.getItemAsync(SECRET, options);
      if (!secret || !file(name).exists) return null;
      const phrase = await passphrase(secret, password);
      try {
        return await readFrom(name, phrase);
      } catch (error) {
        // SQLite's words for the wrong key
        if (/not a database/i.test(String(error))) return null;
        throw error;
      }
    },
    remove: async () => {
      discard(name);
      discard(next);
      await SecureStore.deleteItemAsync(SECRET, options);
      await SecureStore.deleteItemAsync(TRIES, options);
    },
    tries: {
      read: () => SecureStore.getItemAsync(TRIES, options),
      write: (value) => SecureStore.setItemAsync(TRIES, value, options),
    },
  };
}
