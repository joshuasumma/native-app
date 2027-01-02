import { Directory, File } from "expo-file-system";
import { openDatabaseAsync } from "expo-sqlite";
import { Database, SqlConnection } from "./database";
import { CopyPorts, keepCopy, removeCopies } from "./databaseCopy";
import { migrate } from "./migrations";
import { openOnce } from "./openOnce";

/**
 * Opens the encrypted database of a workspace with the key from the KeyVault.
 * Close it to lock.
 */
export const openEncryptedDatabase = openOnce(open);

/**
 * A connection that has proven to be encrypted with this key. It is the key
 * itself, or a password in hex that SQLCipher derives the key from, slowly.
 */
export async function connect(
  name: string,
  key: string,
  kind: "key" | "password" = "key",
) {
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error("Not a database key");
  // Its own: a shared connection that is open already ignores the key
  const db = await openDatabaseAsync(name, { useNewConnection: true });
  const connection: SqlConnection = {
    exec: (sql) => db.execAsync(sql),
    run: async (sql, params = []) => (await db.runAsync(sql, params)).changes,
    all: <T>(sql: string, params = [] as (string | number | null)[]) =>
      db.getAllAsync<T>(sql, params),
    close: () => db.closeAsync(),
  };
  try {
    await connection.exec(
      kind === "key" ? `PRAGMA key = "x'${key}'"` : `PRAGMA key = '${key}'`,
    );
    // A build without SQLCipher ignores the key without a word
    const [cipher] = await connection.all("PRAGMA cipher_version");
    if (!cipher) throw new Error("This build cannot encrypt the database");
    // Fails on a wrong key
    await connection.all("SELECT count(*) FROM sqlite_master");
  } catch (error) {
    await connection.close().catch(() => {});
    throw error;
  }
  const directory = db.databasePath.slice(0, db.databasePath.lastIndexOf("/"));
  return { connection, directory };
}

/** Copies are written by `connection` and open with the same key */
function copyPorts(
  connection: SqlConnection,
  directory: string,
  key: string,
): CopyPorts {
  const folder = `file://${directory}`;
  return {
    list: () => new Directory(folder).list().map((entry) => entry.name),
    remove: async (name) => {
      const file = new File(folder, name);
      if (file.exists) file.delete();
    },
    replace: (from, to) =>
      new File(folder, from).move(new File(folder, to), { overwrite: true }),
    write: async (name) => {
      await connection.run("VACUUM INTO ?", [`${directory}/${name}`]);
    },
    check: async (name, version) => {
      const copy = (await connect(name, key)).connection;
      try {
        const [found] = await copy.all<{ user_version: number }>(
          "PRAGMA user_version",
        );
        const [state] = await copy.all<{ integrity_check: string }>(
          "PRAGMA integrity_check",
        );
        if (found.user_version !== version || state.integrity_check !== "ok") {
          throw new Error("The copy of the database is damaged");
        }
      } finally {
        await copy.close();
      }
    },
  };
}

async function open(name: string, key: string): Promise<Database> {
  const { connection, directory } = await connect(name, key);
  try {
    const database = new Database(connection);
    const ports = copyPorts(connection, directory, key);
    const outcome = await migrate(database, {
      backup: (version) => keepCopy(ports, name, version),
    });
    if (outcome === "current") {
      // Not worth keeping the user out: the next start tries again
      await removeCopies(ports, name).catch((error) =>
        console.warn(`Old copies of the database stay: ${error}`),
      );
    }
    return database;
  } catch (error) {
    await connection.close().catch(() => {});
    throw error;
  }
}
