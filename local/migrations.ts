import { Database, inTransaction } from "./database";

/**
 * Entry n brings the database from version n to n + 1 (PRAGMA user_version).
 * Released entries are never changed, only followed by new ones, and each old
 * version gets a test with data in it.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL,
    ownerId TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    urgency INTEGER NOT NULL,
    importance INTEGER NOT NULL,
    dueDate TEXT,
    timeEffortMinutes INTEGER,
    kanbanStatus TEXT NOT NULL,
    scheduledStatus TEXT NOT NULL,
    activeStatus TEXT NOT NULL,
    storeStatus TEXT NOT NULL,
    color TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    -- Both set while the task is finished or in the trash
    archiveType TEXT CHECK (archiveType IN ('COMPLETED', 'DELETED')),
    archivedAt TEXT
  );
  CREATE INDEX tasks_owner ON tasks (workspaceId, ownerId, archiveType);

  CREATE TABLE subtasks (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL,
    taskId TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    isFinished INTEGER NOT NULL,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX subtasks_task ON subtasks (taskId);

  -- Activity log today, the queue for the sync later
  CREATE TABLE changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    workspaceId TEXT NOT NULL,
    userId TEXT NOT NULL,
    source TEXT NOT NULL,
    client TEXT,
    action TEXT NOT NULL,
    taskId TEXT NOT NULL,
    before TEXT,
    after TEXT,
    createdAt TEXT NOT NULL
  );
  CREATE INDEX changes_task ON changes (taskId);

  CREATE TABLE settings (
    workspaceId TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (workspaceId, key)
  );
  `,
  `
  -- The log becomes the queue of the sync. opId: so the server carries nothing
  -- out twice. sent: nothing left to do, also for what was emptied
  ALTER TABLE changes ADD COLUMN opId TEXT NOT NULL DEFAULT '';
  ALTER TABLE changes ADD COLUMN sent INTEGER NOT NULL DEFAULT 0;
  -- { reason, message } if the server did not carry it out
  ALTER TABLE changes ADD COLUMN rejected TEXT;
  UPDATE changes SET
    opId = lower(hex(randomblob(16))),
    sent = before IS NULL AND after IS NULL;
  CREATE UNIQUE INDEX changes_op ON changes (opId);
  CREATE INDEX changes_queue ON changes (workspaceId, seq) WHERE sent = 0;
  `,
  `
  -- In the log an area's entries (area.*) have its id in taskId
  CREATE TABLE areas (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL,
    ownerId TEXT NOT NULL,
    name TEXT NOT NULL,
    parentId TEXT REFERENCES areas (id) ON DELETE CASCADE,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE INDEX areas_parent ON areas (parentId);
  ALTER TABLE tasks ADD COLUMN areaId TEXT
    REFERENCES areas (id) ON DELETE SET NULL;
  CREATE INDEX tasks_area ON tasks (areaId);
  `,
  `
  -- On the server with other people: changed there, not here
  ALTER TABLE areas ADD COLUMN isShared INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- Days as YYYY-MM-DD, a week by its Monday
  ALTER TABLE tasks ADD COLUMN plannedWeek TEXT;
  ALTER TABLE tasks ADD COLUMN remainingEffortMinutes INTEGER;
  ALTER TABLE tasks ADD COLUMN waitingFor TEXT;
  ALTER TABLE tasks ADD COLUMN followUpAt TEXT;
  `,
  `
  -- In the log the entries of a project (project.*, list.*, milestone.*,
  -- dependency.*, baseline.*) have its id in taskId
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL,
    ownerId TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    startDate TEXT,
    dueDate TEXT,
    completedAt TEXT,
    cancelledAt TEXT,
    weeklyMinutes INTEGER,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  -- One of them is the inbox. Position: a sort key, see daex-core
  CREATE TABLE lists (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL,
    projectId TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    isInbox INTEGER NOT NULL,
    name TEXT NOT NULL,
    startDate TEXT,
    dueDate TEXT,
    color TEXT,
    storeStatus TEXT NOT NULL,
    position TEXT NOT NULL
  );
  CREATE INDEX lists_project ON lists (projectId);
  CREATE TABLE milestones (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL,
    projectId TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    date TEXT NOT NULL,
    status TEXT NOT NULL
  );
  CREATE INDEX milestones_project ON milestones (projectId);
  -- Without references to the tasks: the sync may bring these later
  CREATE TABLE dependencies (
    workspaceId TEXT NOT NULL,
    projectId TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    blockedId TEXT NOT NULL,
    blockerId TEXT NOT NULL,
    UNIQUE (projectId, blockedId, blockerId)
  );
  CREATE INDEX dependencies_blocker ON dependencies (blockerId);
  CREATE TABLE baselines (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL,
    projectId TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    createdAt TEXT NOT NULL,
    -- The rest as JSON: written once, read as a whole
    data TEXT NOT NULL
  );
  CREATE INDEX baselines_project ON baselines (projectId);
  ALTER TABLE tasks ADD COLUMN listId TEXT
    REFERENCES lists (id) ON DELETE SET NULL;
  ALTER TABLE tasks ADD COLUMN position TEXT;
  CREATE INDEX tasks_list ON tasks (listId);
  `,
  // 7: working hours and absences
  `
  CREATE TABLE planning (
    workspaceId TEXT NOT NULL,
    ownerId TEXT NOT NULL,
    -- As JSON: read and written as a whole
    data TEXT NOT NULL,
    PRIMARY KEY (workspaceId, ownerId)
  );
  `,
  `
  CREATE TABLE slots (
    id TEXT PRIMARY KEY,
    workspaceId TEXT NOT NULL,
    taskId TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    -- For a day: midnight UTC of the day in the user's calendar
    startsAt TEXT NOT NULL,
    endsAt TEXT NOT NULL,
    status TEXT NOT NULL
  );
  CREATE INDEX slots_task ON slots (taskId);
  `,
];

export interface MigrateOptions {
  /** Keeps a copy of the database as it is, before an existing one changes */
  backup: (version: number) => Promise<void>;
  // Other than MIGRATIONS only in tests
  migrations?: readonly string[];
}

/**
 * Brings the database to the current version, one step per transaction. Tells
 * whether there was anything to do.
 */
export function migrate(
  database: Database,
  { backup, migrations = MIGRATIONS }: MigrateOptions,
): Promise<"current" | "updated"> {
  return database.use(async (connection) => {
    const [{ user_version: version }] = await connection.all<{
      user_version: number;
    }>("PRAGMA user_version");
    if (version > migrations.length) {
      throw new Error(
        `The database (version ${version}) is from a newer app, update DAEX`,
      );
    }
    try {
      if (version === migrations.length) return "current";
      if (version > 0) await backup(version);
      // Off while the schema changes: rebuilding a table drops the old one,
      // which would delete everything that refers to it
      await connection.exec("PRAGMA foreign_keys = OFF");
      for (let next = version; next < migrations.length; next++) {
        await inTransaction(connection, async () => {
          await connection.exec(migrations[next]);
          const broken = await connection.all("PRAGMA foreign_key_check");
          if (broken.length) {
            throw new Error(
              `Version ${next + 1} leaves rows without what they belong to`,
            );
          }
          await connection.exec(`PRAGMA user_version = ${next + 1}`);
        });
      }
      return "updated";
    } finally {
      // Off by default in SQLite
      await connection.exec("PRAGMA foreign_keys = ON");
    }
  });
}
