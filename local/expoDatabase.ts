import { deleteDatabaseAsync, openDatabaseAsync } from "expo-sqlite";
import { Database, SqlConnection } from "./database";
import { migrate } from "./migrations";

/**
 * Opens the encrypted database of a workspace. The key (32 bytes as hex) comes
 * from the key management, which is still to be built.
 */
export async function openEncryptedDatabase(
  name: string,
  key: string,
): Promise<Database> {
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error("Not a database key");
  const db = await openDatabaseAsync(name);
  const connection: SqlConnection = {
    exec: (sql) => db.execAsync(sql),
    run: async (sql, params = []) => (await db.runAsync(sql, params)).changes,
    all: <T>(sql: string, params = [] as (string | number | null)[]) =>
      db.getAllAsync<T>(sql, params),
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
