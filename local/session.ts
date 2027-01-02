import { randomUUID } from "expo-crypto";
import { defaultDatabaseDirectory } from "expo-sqlite";
import { excludeFromDeviceBackup } from "@/modules/no-backup";
import { BackupService } from "./BackupService";
import { Database } from "./database";
import { openEncryptedDatabase } from "./expoDatabase";
import { deviceFolders } from "./expoFolders";
import { deviceKeyVault } from "./expoKeys";
import { graceMinutes, LockTimer } from "./lock";
import { LOCAL_USER_ID, LocalGateway } from "./LocalGateway";
import { openServerSignal } from "./serverSignal";
import { SqliteStore } from "./SqliteStore";
import { SyncService } from "./SyncService";
import { Adopted, SyncStore } from "./SyncStore";

/** The one workspace there is so far */
const DATABASE = "daex.db";

export const vault = deviceKeyVault(DATABASE, "DAEX entsperren");

export const openDatabase = async (key: string) => {
  const database = await openEncryptedDatabase(DATABASE, key);
  // Once the directory is there; the device's backup must not take it
  excludeFromDeviceBackup(defaultDatabaseDirectory);
  return database;
};

const WORKSPACE = { workspaceId: "local" };

const storeFor = (database: Database) => new SqliteStore(database, WORKSPACE);

export const importInto = (
  database: Database,
  data: Parameters<SqliteStore["importData"]>[0],
) => storeFor(database).importData(data);

/** What the unlocked app works with */
export interface Session {
  gateway: LocalGateway;
  backup: BackupService;
  sync: SyncService;
  /** What the sync has changed, until the next call replaces the listener */
  onAdopted: (listener: ((adopted: Adopted) => void) | null) => void;
  lock: LockTimer;
  setGraceMinutes: (minutes: number) => Promise<void>;
  /** To unlock on this device, next to the biometrics */
  password: {
    exists: () => Promise<boolean>;
    set: (password: string) => Promise<void>;
    remove: () => Promise<void>;
  };
  /** For locking: nothing reads the database afterwards */
  close: () => Promise<void>;
}

export async function startSession(
  database: Database,
  key: string,
): Promise<Session> {
  const store = storeFor(database);
  await store.purgeTrash();
  const lock = new LockTimer(
    graceMinutes(await store.getSetting("lock.graceMinutes")),
  );
  let adoptedListener: ((adopted: Adopted) => void) | null = null;
  const sync = new SyncService({
    store: new SyncStore(database, {
      ...WORKSPACE,
      userId: LOCAL_USER_ID,
      newId: randomUUID,
    }),
    fetch,
    openSignal: openServerSignal,
    onAdopted: (adopted) => adoptedListener?.(adopted),
  });
  return {
    sync,
    onAdopted: (listener) => {
      adoptedListener = listener;
    },
    lock,
    setGraceMinutes: async (minutes) => {
      await store.setSetting("lock.graceMinutes", String(minutes));
      lock.minutes = minutes;
    },
    password: {
      exists: () => vault.hasPassword(),
      set: (password) => vault.setPassword(key, password),
      remove: () => vault.removePassword(),
    },
    close: () => {
      sync.stop();
      return database.close();
    },
    gateway: new LocalGateway({
      store,
      newId: randomUUID,
      onCommit: () => sync.syncSoon(),
    }),
    backup: new BackupService({
      store,
      folders: {
        ...deviceFolders,
        pick: () => lock.hold(deviceFolders.pick),
      },
      seal: (text) => vault.sealBackup(key, new TextEncoder().encode(text)),
    }),
  };
}
