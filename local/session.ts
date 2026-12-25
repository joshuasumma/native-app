import { randomUUID } from "expo-crypto";
import { BackupService } from "./BackupService";
import { Database } from "./database";
import { openEncryptedDatabase } from "./expoDatabase";
import { deviceFolders } from "./expoFolders";
import { deviceKeyVault } from "./expoKeys";
import { LocalGateway } from "./LocalGateway";
import { SqliteStore } from "./SqliteStore";

/** The one workspace there is so far */
const DATABASE = "daex.db";

export const vault = deviceKeyVault(DATABASE, "DAEX entsperren");

export const openDatabase = (key: string) =>
  openEncryptedDatabase(DATABASE, key);

const storeFor = (database: Database) =>
  new SqliteStore(database, { workspaceId: "local" });

export const importInto = (
  database: Database,
  data: Parameters<SqliteStore["importData"]>[0],
) => storeFor(database).importData(data);

/** What the unlocked app works with */
export interface Session {
  gateway: LocalGateway;
  backup: BackupService;
}

export async function startSession(
  database: Database,
  key: string,
): Promise<Session> {
  const store = storeFor(database);
  await store.purgeTrash();
  return {
    gateway: new LocalGateway({ store, newId: randomUUID }),
    backup: new BackupService({
      store,
      folders: deviceFolders,
      seal: (text) => vault.sealBackup(key, new TextEncoder().encode(text)),
    }),
  };
}
