import { deleteDatabaseAsync, openDatabaseAsync } from "expo-sqlite";
import { Database, SqlConnection } from "./database";
import { migrate } from "./migrations";
import { openOnce } from "./openOnce";

/**
 * Opens the encrypted database of a workspace with the key from the KeyVault.
 * Close it to lock.
 */
export const openEncryptedDatabase = openOnce(open);

async function open(name: string, key: string): Promise<Database> {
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
    await connection.exec(`PRAGMA key = "x'${key}'"`);
    // A build without SQLCipher ignores the key without a word
    const [cipher] = await connection.all("PRAGMA cipher_version");
    if (!cipher) throw new Error("This build cannot encrypt the database");
    // Fails on a wrong key
    await connection.all("SELECT count(*) FROM sqlite_master");

    const database = new Database(connection);
    await migrate(database, {
      backup: async (version) => {
        const copy = `${name}.v${version}`;
        // Left over from an update that did not finish; usually not there
        await deleteDatabaseAsync(copy).catch(() => {});
        const directory = db.databasePath.slice(
          0,
          db.databasePath.lastIndexOf("/"),
        );
        await connection.run("VACUUM INTO ?", [`${directory}/${copy}`]);
      },
    });
    return database;
  } catch (error) {
    await db.closeAsync().catch(() => {});
    throw error;
  }
}
