import {
  applyState,
  CoreError,
  isGone,
  parseOperation,
  SYNC_PAGE,
  SyncAnswer,
  SyncOperation,
  SyncResult,
  TaskState,
} from "daex-core";
import { Database, SqlConnection } from "./database";
import {
  ADOPTED_AT,
  columnsOf,
  LogRow,
  SYNC_ACCOUNT,
  TaskRow,
  toRecord,
} from "./SqliteStore";

/**
 * The device's side of the sync in the database: what is still to be sent, and
 * taking over what the server answers. The credentials stay in here and in
 * SyncService, never in the WebView, a backup or an export.
 */

/** The server takes 5 MB; a character is up to 3 bytes */
const MAX_LENGTH = 1_000_000;

export interface Account {
  // Its address without a path, e.g. https://daex.example.org
  server: string;
  accountId: string;
}

export interface Connection extends Account {
  email: string;
  token: string;
}

export interface Batch {
  server: string;
  token: string;
  cursor: string | null;
  // As JSON values, in order
  operations: { opId: string; taskId: string }[];
  // More are waiting than fit into one request
  more: boolean;
}

/** What connecting would do; nothing has happened yet */
export interface Preview {
  // Tasks only here, copied if `isOther`
  toServer: number;
  // Tasks only there
  toDevice: number;
  // Here, but deleted for good there
  toDelete: number;
  // The tasks were connected to another account before
  isOther: boolean;
}

/** What the user did here and the server did not carry out */
export interface RejectedChange {
  opId: string;
  title: string | null;
  reason: string;
  // What was written and is not on the server
  text: string | null;
  // The task is on this device only
  isOnlyHere: boolean;
}

export interface SyncState {
  server: string | null;
  email: string | null;
  lastAt: Date | null;
  waiting: number;
  rejected: number;
}

type Rejected = NonNullable<SyncResult["rejected"]>;

/** The connection was ended or replaced while the server was answering */
export class NotConnected extends Error {}

export interface SyncStoreOptions {
  workspaceId: string;
  userId: string;
  newId: () => string;
  now?: () => Date;
}

/** An entry of the log as the server wants it, see operationOf in daex-core */
function toMessage({ opId, taskId, action, createdAt, before, after }: LogRow) {
  const parts = [before, after].map((text) => {
    const { subtaskId, ...rest } = JSON.parse(text ?? "{}");
    return { subtaskId, rest };
  });
  const [had, wanted] = parts;
  const subtaskId = had.subtaskId ?? wanted.subtaskId;
  return {
    ...{ opId, taskId, action, at: createdAt },
    ...(subtaskId && { subtaskId }),
    ...(["task.update", "task.note", "subtask.update"].includes(action) && {
      before: had.rest,
      after: wanted.rest,
    }),
    ...(action.endsWith(".create") && { after: wanted.rest }),
  };
}

const marks = (values: unknown[]) => values.map(() => "?").join();

export class SyncStore {
  private readonly now: () => Date;

  constructor(
    private readonly database: Database,
    private readonly options: SyncStoreOptions,
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /**
   * To the same account as before it goes on where it stopped. To another one
   * go copies of the tasks: their ids may belong to the old account there, and
   * what came from the old account is in no log.
   */
  connect(connection: Connection): Promise<void> {
    const { server, accountId, email, token } = connection;
    return this.database.transaction(async (db) => {
      const known = await this.account(db);
      const isOther =
        known && (known.server !== server || known.accountId !== accountId);
      if (isOther) await this.copyAll(db);
      const account = JSON.stringify({ server, accountId, email });
      await this.set(db, SYNC_ACCOUNT, account);
      await this.set(db, "sync.token", token);
      await this.set(db, "sync.cursor", null);
      await this.set(db, "sync.lastAt", null);
    });
  }

  /** `states`: every task there, gone ones too */
  preview(
    { server, accountId }: Account,
    states: { id: string; isGone: boolean }[],
  ): Promise<Preview> {
    return this.database.use(async (db) => {
      const known = await this.account(db);
      const isOther =
        !!known && (known.server !== server || known.accountId !== accountId);
      const rows = await db.all<{ id: string }>(
        "SELECT id FROM tasks WHERE workspaceId = ?",
        [this.options.workspaceId],
      );
      const here = new Set(rows.map(({ id }) => id));
      const there = states.filter((state) => !state.isGone);
      if (isOther) {
        return {
          ...{ toServer: here.size, toDevice: there.length },
          ...{ toDelete: 0, isOther },
        };
      }
      const knownThere = new Set(states.map(({ id }) => id));
      return {
        toServer: [...here].filter((id) => !knownThere.has(id)).length,
        toDevice: there.filter(({ id }) => !here.has(id)).length,
        toDelete: states.filter((s) => s.isGone && here.has(s.id)).length,
        isOther,
      };
    });
  }

  /** The latest first */
  listRejected(): Promise<RejectedChange[]> {
    return this.database.use(async (db) => {
      const rows = await db.all<LogRow & { title: string | null }>(
        `SELECT changes.*, tasks.title AS title
         FROM changes LEFT JOIN tasks ON tasks.id = changes.taskId
         WHERE changes.workspaceId = ? AND rejected IS NOT NULL
         ORDER BY seq DESC`,
        [this.options.workspaceId],
      );
      return rows.map((row) => {
        const { reason } = JSON.parse(row.rejected!) as Rejected;
        const after = JSON.parse(row.after ?? "{}");
        const texts = [after.title, after.description, after.text];
        return {
          opId: row.opId,
          title: row.title,
          reason,
          text: texts.filter(Boolean).join("\n") || null,
          isOnlyHere:
            row.title !== null &&
            row.action === "task.create" &&
            reason !== "GONE",
        };
      });
    });
  }

  /**
   * The user has seen them. Not those of tasks the server did not take: the
   * note keeps these from being deleted here, see wasRefused.
   */
  dismissRejected(): Promise<void> {
    return this.database.transaction(async (db) => {
      const { workspaceId } = this.options;
      await db.run(
        `UPDATE changes SET rejected = NULL
         WHERE workspaceId = ? AND rejected IS NOT NULL
           AND NOT (action = 'task.create'
             AND json_extract(rejected, '$.reason') <> 'GONE'
             AND taskId IN (SELECT id FROM tasks))`,
        [workspaceId],
      );
      await db.run(
        `UPDATE changes SET before = NULL, after = NULL
         WHERE workspaceId = ? AND sent = 1 AND rejected IS NULL
           AND taskId NOT IN (SELECT id FROM tasks)`,
        [workspaceId],
      );
    });
  }

  /** The way to the server, to say goodbye */
  credentials(): Promise<{ server: string; token: string } | null> {
    return this.database.use(async (db) => {
      const token = await this.get(db, "sync.token");
      const account = await this.account(db);
      return token && account ? { server: account.server, token } : null;
    });
  }

  /** The tasks stay */
  disconnect(): Promise<void> {
    return this.database.transaction(async (db) => {
      await this.set(db, "sync.token", null);
      await this.set(db, "sync.cursor", null);
    });
  }

  state(): Promise<SyncState> {
    return this.database.use(async (db) => {
      const account = (await this.get(db, "sync.token"))
        ? await this.account(db)
        : null;
      const lastAt = await this.get(db, "sync.lastAt");
      const [counts] = await db.all<{ waiting: number; rejected: number }>(
        `SELECT (SELECT count(*) FROM changes
                 WHERE workspaceId = ?1 AND ${TO_SEND}) AS waiting,
                (SELECT count(*) FROM changes
                 WHERE workspaceId = ?1 AND rejected IS NOT NULL) AS rejected`,
        [this.options.workspaceId],
      );
      return {
        server: account?.server ?? null,
        email: account?.email ?? null,
        lastAt: lastAt ? new Date(lastAt) : null,
        ...counts,
      };
    });
  }

  /** What to send next, maybe nothing; null if there is no connection */
  nextBatch(): Promise<Batch | null> {
    return this.database.transaction(async (db) => {
      const token = await this.get(db, "sync.token");
      const account = await this.account(db);
      if (!token || !account) return null;

      const rows = await db.all<LogRow>(
        `SELECT * FROM changes
         WHERE workspaceId = ? AND ${TO_SEND}
         ORDER BY seq LIMIT ?`,
        [this.options.workspaceId, SYNC_PAGE + 1],
      );
      const operations: Batch["operations"] = [];
      let length = 0;
      let more = false;
      for (const row of rows) {
        const operation = toMessage(row);
        // Would be refused each time and hold up the rest
        const rejected = refusalOf(operation);
        if (rejected) {
          await this.markSent(db, row.opId, rejected);
          continue;
        }
        length += JSON.stringify(operation).length;
        const isFull = operations.length === SYNC_PAGE || length > MAX_LENGTH;
        if (isFull && operations.length) {
          more = true;
          break;
        }
        operations.push(operation);
      }
      const cursor = await this.get(db, "sync.cursor");
      return { server: account.server, token, cursor, operations, more };
    });
  }

  /**
   * Takes over an answer, all or nothing. What was done here since the request
   * stays on top. Returns the ids of the tasks that look different now.
   */
  adopt(token: string, answer: SyncAnswer): Promise<string[]> {
    return this.database.transaction(async (db) => {
      if ((await this.get(db, "sync.token")) !== token) {
        throw new NotConnected("Not connected to this server any more");
      }
      const unknown = new Set<string>();
      const forbidden = new Set<string>();
      for (const { opId, rejected } of answer.results) {
        const taskId = await this.taskOf(db, opId);
        if (taskId && rejected?.reason === "NOT_FOUND") unknown.add(taskId);
        if (taskId && rejected?.reason === "FORBIDDEN") forbidden.add(taskId);
        await this.markSent(db, opId, rejected);
      }

      const changed: string[] = [];
      for (const state of answer.states) {
        const { id } = state;
        if (isGone(state)) {
          // Not gone but never there, or somebody else's: ours is the only one
          if (forbidden.has(id) || (await this.wasRefused(db, id))) continue;
          if (unknown.has(id)) {
            await this.sendAgain(db, id);
            continue;
          }
        }
        const pending = await this.pendingOf(db, id);
        if (await this.put(db, id, applyState(state, pending))) {
          changed.push(id);
        }
      }
      await this.forgetGone(
        db,
        answer.states.map(({ id }) => id),
      );
      const now = this.now().toISOString();
      if (changed.length) await this.set(db, ADOPTED_AT, now);
      await this.set(db, "sync.cursor", answer.cursor);
      await this.set(db, "sync.lastAt", now);
      return changed;
    });
  }

  // ---- The log ----

  private markSent(
    db: SqlConnection,
    opId: string,
    rejected: Rejected | null,
  ): Promise<number> {
    return db.run(
      `UPDATE changes SET sent = 1, rejected = ?
       WHERE opId = ? AND workspaceId = ? AND sent = 0`,
      [rejected && JSON.stringify(rejected), opId, this.options.workspaceId],
    );
  }

  private async taskOf(db: SqlConnection, opId: string) {
    const [row] = await db.all<{ taskId: string }>(
      "SELECT taskId FROM changes WHERE opId = ? AND workspaceId = ?",
      [opId, this.options.workspaceId],
    );
    return row?.taskId;
  }

  private async pendingOf(
    db: SqlConnection,
    taskId: string,
  ): Promise<SyncOperation[]> {
    const rows = await db.all<LogRow>(
      `SELECT * FROM changes
       WHERE taskId = ? AND workspaceId = ? AND sent = 0 ORDER BY seq`,
      [taskId, this.options.workspaceId],
    );
    return rows
      .map(toMessage)
      .filter((operation) => !refusalOf(operation))
      .map(parseOperation);
  }

  /** The server did not take the task, so it can't know what became of it */
  private async wasRefused(db: SqlConnection, taskId: string) {
    const rows = await db.all<{ rejected: string }>(
      `SELECT rejected FROM changes
       WHERE taskId = ? AND workspaceId = ? AND action = 'task.create'
         AND rejected IS NOT NULL`,
      [taskId, this.options.workspaceId],
    );
    return rows.some(({ rejected }) => JSON.parse(rejected).reason !== "GONE");
  }

  /** The content of deleted tasks leaves the log, unless the user needs it */
  private async forgetGone(db: SqlConnection, ids: string[]) {
    if (!ids.length) return;
    await db.run(
      `UPDATE changes SET before = NULL, after = NULL
       WHERE taskId IN (${marks(ids)}) AND workspaceId = ?
         AND sent = 1 AND rejected IS NULL
         AND taskId NOT IN (SELECT id FROM tasks)`,
      [...ids, this.options.workspaceId],
    );
  }

  /** As if the task had just been made, with everything it has */
  private async sendAgain(db: SqlConnection, taskId: string) {
    const task = await this.read(db, taskId);
    if (!task) return;
    await db.run(
      `UPDATE changes SET sent = 1, rejected = NULL
       WHERE taskId = ? AND workspaceId = ?`,
      [taskId, this.options.workspaceId],
    );
    const { fields, createdAt, subtasks, archive } = task;
    await this.log(db, taskId, "task.create", createdAt, fields);
    for (const { id, ...subtask } of subtasks) {
      const after = { subtaskId: id, ...subtask };
      await this.log(db, taskId, "subtask.create", subtask.createdAt, after);
    }
    if (archive) {
      const isFinished = archive.type === "COMPLETED";
      await this.log(
        ...([db, taskId, isFinished ? "task.finish" : "task.delete"] as const),
        archive.at,
        { archivedTaskId: taskId },
      );
    }
  }

  private async log(
    db: SqlConnection,
    taskId: string,
    action: SyncOperation["action"],
    at: Date,
    after: object,
  ) {
    const { workspaceId, userId } = this.options;
    await db.run(
      `INSERT INTO changes
         (workspaceId, userId, source, action, taskId, after, createdAt, opId)
       VALUES (?, ?, 'sync', ?, ?, ?, ?, lower(hex(randomblob(16))))`,
      [
        ...[workspaceId, userId, action, taskId],
        ...[JSON.stringify(after), at.toISOString()],
      ],
    );
  }

  // ---- The tasks ----

  private async read(db: SqlConnection, id: string): Promise<TaskState | null> {
    const [row] = await db.all<TaskRow>(
      "SELECT * FROM tasks WHERE id = ? AND workspaceId = ?",
      [id, this.options.workspaceId],
    );
    if (!row) return null;
    const { fields, createdAt, updatedAt, archive } = toRecord(row);
    const subtasks = await db.all<{
      id: string;
      text: string;
      isFinished: number;
      createdAt: string;
    }>(
      `SELECT id, text, isFinished, createdAt FROM subtasks
       WHERE taskId = ? ORDER BY createdAt, rowid`,
      [id],
    );
    return {
      ...{ id, fields, createdAt, updatedAt, archive },
      subtasks: subtasks.map((subtask) => ({
        id: subtask.id,
        text: subtask.text,
        isFinished: subtask.isFinished === 1,
        createdAt: new Date(subtask.createdAt),
      })),
    };
  }

  /** False if it was like that already, apart from the time of the change */
  private async put(
    db: SqlConnection,
    id: string,
    task: TaskState | null,
  ): Promise<boolean> {
    const current = await this.read(db, id);
    if (!task) {
      if (current) await db.run("DELETE FROM tasks WHERE id = ?", [id]);
      return current !== null;
    }
    // An area we don't know: the task without it, rather than none at all
    const { areaId } = task.fields;
    const [area] = await db.all("SELECT 1 FROM areas WHERE id = ?", [areaId]);
    const { names, values } = columnsOf({
      ...task.fields,
      areaId: area ? areaId : null,
    });
    const row = {
      ...Object.fromEntries(names.map((name, i) => [name, values[i]])),
      ...{ id, workspaceId: this.options.workspaceId },
      ownerId: this.options.userId,
      createdAt: task.createdAt.toISOString(),
      updatedAt: task.updatedAt.toISOString(),
      archiveType: task.archive?.type ?? null,
      archivedAt: task.archive?.at.toISOString() ?? null,
    };
    const columns = Object.keys(row);
    await db.run(
      `INSERT INTO tasks (${columns.join()}) VALUES (${marks(columns)})
       ON CONFLICT (id) DO UPDATE SET
         ${columns.map((name) => `${name} = excluded.${name}`).join()}`,
      Object.values(row),
    );

    const text = (value: TaskState["subtasks"] = []) =>
      JSON.stringify(
        value.map(({ id, text, isFinished, createdAt }) => [
          ...[id, text, isFinished, createdAt],
        ]),
      );
    const sameSubtasks = text(current?.subtasks) === text(task.subtasks);
    if (!sameSubtasks) {
      await db.run("DELETE FROM subtasks WHERE taskId = ?", [id]);
      for (const subtask of task.subtasks) {
        await db.run(
          `INSERT INTO subtasks
             (id, workspaceId, taskId, text, isFinished, createdAt)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            ...[subtask.id, this.options.workspaceId, id, subtask.text],
            Number(subtask.isFinished),
            subtask.createdAt.toISOString(),
          ],
        );
      }
    }
    if (!current || !sameSubtasks) return true;
    const before = columnsOf(current.fields).values;
    return (
      JSON.stringify([before, current.archive]) !==
      JSON.stringify([values, task.archive])
    );
  }

  /** Every task under a new id, to be sent as a new one */
  private async copyAll(db: SqlConnection) {
    const { workspaceId, newId } = this.options;
    await db.run(
      "UPDATE changes SET sent = 1, rejected = NULL WHERE workspaceId = ?",
      [workspaceId],
    );
    const tasks = await db.all<{ id: string }>(
      "SELECT id FROM tasks WHERE workspaceId = ? ORDER BY createdAt, rowid",
      [workspaceId],
    );
    for (const { id: old } of tasks) {
      const task = (await this.read(db, old))!;
      const id = newId();
      await db.run("DELETE FROM tasks WHERE id = ?", [old]);
      await this.put(db, id, {
        ...task,
        id,
        subtasks: task.subtasks.map((s) => ({ ...s, id: newId() })),
      });
      // So that emptying the trash finds them
      await db.run(
        "UPDATE changes SET taskId = ? WHERE taskId = ? AND workspaceId = ?",
        [id, old, workspaceId],
      );
      await this.sendAgain(db, id);
    }
  }

  // ---- Settings ----

  private async account(
    db: SqlConnection,
  ): Promise<(Account & { email?: string }) | null> {
    const value = await this.get(db, SYNC_ACCOUNT);
    return value ? JSON.parse(value) : null;
  }

  private async get(db: SqlConnection, key: string) {
    const [row] = await db.all<{ value: string }>(
      "SELECT value FROM settings WHERE workspaceId = ? AND key = ?",
      [this.options.workspaceId, key],
    );
    return row?.value ?? null;
  }

  private async set(db: SqlConnection, key: string, value: string | null) {
    const { workspaceId } = this.options;
    await (value === null
      ? db.run("DELETE FROM settings WHERE workspaceId = ? AND key = ?", [
          ...[workspaceId, key],
        ])
      : db.run(
          `INSERT INTO settings (workspaceId, key, value) VALUES (?, ?, ?)
           ON CONFLICT (workspaceId, key) DO UPDATE SET value = excluded.value`,
          [workspaceId, key, value],
        ));
  }
}

// Areas wait until the server takes them (requirements/bereiche-app.md)
const TO_SEND = "sent = 0 AND action NOT LIKE 'area.%'";

function refusalOf(operation: unknown): Rejected | null {
  try {
    parseOperation(operation);
    return null;
  } catch (error) {
    if (!(error instanceof CoreError)) throw error;
    return { reason: error.code, message: error.message };
  }
}
