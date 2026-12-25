import { randomUUID } from "expo-crypto";
import { Database } from "./database";
import { openEncryptedDatabase } from "./expoDatabase";
import { deviceKeyVault } from "./expoKeys";
import { LocalGateway } from "./LocalGateway";
import { SqliteStore } from "./SqliteStore";

/** The one workspace there is so far */
const DATABASE = "daex.db";

export const vault = deviceKeyVault(DATABASE, "DAEX entsperren");

export const openDatabase = (key: string) =>
  openEncryptedDatabase(DATABASE, key);

/** What the unlocked app works with */
export async function startSession(database: Database) {
  const store = new SqliteStore(database, { workspaceId: "local" });
  await store.purgeTrash();
  return new LocalGateway({ store, newId: randomUUID });
}
