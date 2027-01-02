import {
  applyAreas,
  applyPlanning,
  applyProjects,
  applyState,
  AreaState,
  CoreError,
  isGone,
  NEW_PLANNING,
  parseOperation,
  Planning,
  Project,
  ProjectState,
  Slot,
  SYNC_PAGE,
  SyncAnswer,
  SyncOperation,
  SyncResult,
  TaskState,
  updatePlanning,
} from "daex-core";
import { Database, SqlConnection } from "./database";
import { readPlanning, writePlanning } from "./planningRows";
import {
  isAboutProject,
  PART_NAMES,
  readProjects,
  removeProject,
  writeProject,
} from "./projectRows";
import {
  ADOPTED_AT,
  columnsOf,
  LogRow,
  SYNC_ACCOUNT,
  TaskRow,
  toRecord,
} from "./SqliteStore";
import { readSlots, writeSlots } from "./slotRows";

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
  operations: {
    opId: string;
    taskId?: string;
    areaId?: string;
    projectId?: string;
  }[];
  // More are waiting than fit into one request
  more: boolean;
}

interface Counts {
  toServer: number;
  toDevice: number;
  toDelete: number;
}

/** What connecting would do; nothing has happened yet */
export interface Preview {
  // Tasks only here, copied if `isOther`
  toServer: number;
  // Tasks only there
  toDevice: number;
  // Here, but deleted for good there
  toDelete: number;
  // The same for areas and projects
  areas: Counts;
  projects: Counts;
  // The tasks were connected to another account before
  isOther: boolean;
}

/** What an account has, gone tasks too */
export interface Contents {
  tasks: { id: string; isGone: boolean }[];
  areaIds: string[];
  projectIds: string[];
}

/** What looks different now */
export interface Adopted {
  taskIds: string[];
  // Any of them, or that one came or went
  areas: boolean;
  // The same for projects and what is in them
  projects: boolean;
  // Working hours or absences
  planning: boolean;
}

/** What the user did here and the server did not carry out */
export interface RejectedChange {
  opId: string;
  isArea: boolean;
  isProject: boolean;
  isPlanning: boolean;
  // Or the name of the area or project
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

const PLANNING = "planning.update";

const given = (fields: object) =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );

/** An entry of the log as the server wants it, see operationOf in daex-core */
function toMessage({ opId, taskId, action, createdAt, before, after }: LogRow) {
  const parts = [before, after].map((text) => {
    const { subtaskId, slotId, ...rest } = JSON.parse(text ?? "{}");
    return { part: { subtaskId, slotId }, rest };
  });
  const [had, wanted] = parts;
  // Which part of a task it is about, if any
  const part = { ...wanted.part, ...given(had.part) };
  if (isAboutProject(action)) {
    const { rest } = { rest: { ...had.rest, ...wanted.rest } };
    const names = PART_NAMES.filter((name) => name in rest);
    const withoutNames = (fields: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(fields).filter(
          ([name]) => !names.some((known) => known === name),
        ),
      );
    const isUpdate = action.endsWith(".update");
    const isNew =
      action.endsWith(".create") && !action.startsWith("dependency.");
    return {
      // Kept in the same column
      ...{ opId, projectId: taskId, action, at: createdAt },
      ...Object.fromEntries(names.map((name) => [name, rest[name]])),
      ...(isUpdate && { before: withoutNames(had.rest) }),
      ...((isUpdate || isNew) && { after: withoutNames(wanted.rest) }),
    };
  }
  if (action === PLANNING) {
    return {
      ...{ opId, action, at: createdAt },
      ...{ before: had.rest, after: wanted.rest },
    };
  }
  if (action.startsWith("area.")) {
    return {
      // Kept in the same column
      ...{ opId, areaId: taskId, action, at: createdAt },
      ...(action === "area.update" && { before: had.rest }),
      ...(action !== "area.delete" && { after: wanted.rest }),
    };
  }
  return {
    ...{ opId, taskId, action, at: createdAt },
    ...given(part),
    ...((action.endsWith(".update") || action === "task.note") && {
      before: had.rest,
      after: wanted.rest,
    }),
    ...(action.endsWith(".create") && { after: wanted.rest }),
  };
}

/** The entries of all areas, of all projects, or of the working hours */
const ABOUT = {
  areas: "action LIKE 'area.%'",
  planning: `action = '${PLANNING}'`,
  projects: ["project", "list", "milestone", "dependency", "baseline"]
    .map((name) => `action LIKE '${name}.%'`)
    .join(" OR "),
};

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

  preview(
    { server, accountId }: Account,
    { tasks: states, areaIds, projectIds }: Contents,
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
      const areas = await this.compare(db, "areas", "area", areaIds, isOther);
      const projects = await this.compare(
        ...([db, "projects", "project", projectIds, isOther] as const),
      );
      if (isOther) {
        return {
          ...{ toServer: here.size, toDevice: there.length },
          ...{ toDelete: 0, isOther, areas, projects },
        };
      }
      const knownThere = new Set(states.map(({ id }) => id));
      return {
        toServer: [...here].filter((id) => !knownThere.has(id)).length,
        toDevice: there.filter(({ id }) => !here.has(id)).length,
        toDelete: states.filter((s) => s.isGone && here.has(s.id)).length,
        ...{ areas, projects, isOther },
      };
    });
  }

  private async compare(
    db: SqlConnection,
    table: "areas" | "projects",
    kind: "area" | "project",
    there: string[],
    isOther: boolean,
  ): Promise<Counts> {
    const here = await db.all<{ id: string; isNew: number }>(
      `SELECT id, EXISTS (
         SELECT 1 FROM changes
         WHERE taskId = ${table}.id AND action = '${kind}.create' AND sent = 0
       ) AS isNew
       FROM ${table} WHERE workspaceId = ?`,
      [this.options.workspaceId],
    );
    if (isOther) {
      return { toServer: here.length, toDevice: there.length, toDelete: 0 };
    }
    const onlyHere = here.filter(({ id }) => !there.includes(id));
    const newHere = onlyHere.filter(({ isNew }) => isNew);
    return {
      toServer: newHere.length,
      toDevice: there.filter((id) => !here.some((row) => row.id === id)).length,
      toDelete: onlyHere.length - newHere.length,
    };
  }

  /** The latest first */
  listRejected(): Promise<RejectedChange[]> {
    return this.database.use(async (db) => {
      const rows = await db.all<
        LogRow & { title: string | null; projectName: string | null }
      >(
        `SELECT changes.*, tasks.title AS title, projects.name AS projectName
         FROM changes LEFT JOIN tasks ON tasks.id = changes.taskId
           LEFT JOIN projects ON projects.id = changes.taskId
         WHERE changes.workspaceId = ? AND rejected IS NOT NULL
         ORDER BY seq DESC`,
        [this.options.workspaceId],
      );
      return rows.map((row) => {
        const { reason } = JSON.parse(row.rejected!) as Rejected;
        const after = JSON.parse(row.after ?? "{}");
        const texts = [after.title, after.description, after.text];
        const isArea = row.action.startsWith("area.");
        const isProject = isAboutProject(row.action);
        const { name } = { ...JSON.parse(row.before ?? "{}"), ...after };
        // Of a list or milestone: that alone would not say where it was
        const projectName =
          row.projectName ??
          (row.action.startsWith("project.") ? (name ?? null) : null);
        return {
          ...{ opId: row.opId, isArea, isProject },
          isPlanning: row.action === PLANNING,
          title: isArea ? (name ?? null) : isProject ? projectName : row.title,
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
           AND taskId NOT IN (SELECT id FROM tasks)
           AND taskId NOT IN (SELECT id FROM areas)
           AND taskId NOT IN (SELECT id FROM projects)`,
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

  /** The tasks and areas stay. Whom these are shared with is out of sight */
  disconnect(): Promise<void> {
    return this.database.transaction(async (db) => {
      await db.run("UPDATE areas SET isShared = 0 WHERE workspaceId = ?", [
        this.options.workspaceId,
      ]);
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
                 WHERE workspaceId = ?1 AND sent = 0) AS waiting,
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
         WHERE workspaceId = ? AND sent = 0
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
   * stays on top.
   */
  adopt(token: string, answer: SyncAnswer): Promise<Adopted> {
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

      // First, the tasks belong into them
      const areas = await this.putAreas(db, answer.areas);
      const projects = await this.putProjects(db, answer.projects);
      const planning = await this.putPlanning(db, answer.planning);
      const taskIds: string[] = [];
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
        const pending = await this.pendingOf(db, { taskId: id });
        if (await this.put(db, id, applyState(state, pending))) {
          taskIds.push(id);
        }
      }
      await this.forgetGone(
        db,
        answer.states.map(({ id }) => id),
      );
      const now = this.now().toISOString();
      const isAny = taskIds.length > 0 || areas || projects || planning;
      if (isAny) await this.set(db, ADOPTED_AT, now);
      await this.set(db, "sync.cursor", answer.cursor);
      await this.set(db, "sync.lastAt", now);
      return { taskIds, areas, projects, planning };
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

  /** Of a task, or of all areas or projects */
  private async pendingOf(
    db: SqlConnection,
    of: { taskId: string } | keyof typeof ABOUT,
  ): Promise<SyncOperation[]> {
    const rows = await db.all<LogRow>(
      `SELECT * FROM changes
       WHERE (${typeof of === "string" ? ABOUT[of] : "taskId = ?"})
         AND workspaceId = ? AND sent = 0 ORDER BY seq`,
      [
        ...(typeof of === "string" ? [] : [of.taskId]),
        this.options.workspaceId,
      ],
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
    const { fields, createdAt, subtasks, slots, archive } = task;
    await this.log(db, taskId, "task.create", createdAt, fields);
    for (const { id, ...subtask } of subtasks) {
      const after = { subtaskId: id, ...subtask };
      await this.log(db, taskId, "subtask.create", subtask.createdAt, after);
    }
    for (const { id: slotId, ...slot } of slots) {
      const after = { slotId, ...slot };
      await this.log(db, taskId, "slot.create", createdAt, after);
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
    id: string,
    action: SyncOperation["action"],
    at: Date,
    after: object,
    before: object | null = null,
  ) {
    const { workspaceId, userId } = this.options;
    await db.run(
      `INSERT INTO changes
         (workspaceId, userId, source, action, taskId, before, after,
          createdAt, opId)
       VALUES (?, ?, 'sync', ?, ?, ?, ?, ?, lower(hex(randomblob(16))))`,
      [
        ...[workspaceId, userId, action, id],
        before && JSON.stringify(before),
        ...[JSON.stringify(after), at.toISOString()],
      ],
    );
  }

  // ---- Working hours and absences ----

  private async putPlanning(
    db: SqlConnection,
    there: Planning,
  ): Promise<boolean> {
    // Absences are nobody's business: once sent they leave the log
    await db.run(
      `UPDATE changes SET before = NULL, after = NULL
       WHERE ${ABOUT.planning} AND workspaceId = ? AND sent = 1`,
      [this.options.workspaceId],
    );
    const pending = await this.pendingOf(db, "planning");
    const wanted = applyPlanning(there, pending);
    const here = await readPlanning(db, this.options);
    if (!updatePlanning(here, wanted).length) return false;
    await writePlanning(db, this.options, wanted);
    return true;
  }

  /**
   * To be sent as if told long ago: hours the other account has stay, absences
   * from both are kept
   */
  private async copyPlanning(db: SqlConnection) {
    const { userId } = this.options;
    const planning = await readPlanning(db, this.options);
    for (const change of updatePlanning(NEW_PLANNING, planning)) {
      const { action, before, after } = change;
      await this.log(db, userId, action, new Date(0), after, before);
    }
  }

  // ---- The areas ----

  /**
   * All there are on the server, and what is still to be sent. Tells whether
   * anything looks different. The database takes the tasks out of those that
   * are gone; on the server they are out as well.
   */
  private async putAreas(
    db: SqlConnection,
    there: AreaState[],
  ): Promise<boolean> {
    const { workspaceId, userId } = this.options;
    const wanted = applyAreas(there, await this.pendingOf(db, "areas"));
    const rows = await db.all<
      Omit<AreaState, "isShared"> & { isShared: number }
    >("SELECT id, name, parentId, isShared FROM areas WHERE workspaceId = ?", [
      workspaceId,
    ]);
    const here = new Map(rows.map((row) => [row.id, row]));
    const changed = wanted.filter((area) => {
      const row = here.get(area.id);
      here.delete(area.id);
      return !(
        row &&
        row.name === area.name &&
        row.parentId === area.parentId &&
        (row.isShared === 1) === area.isShared
      );
    });
    if (!changed.length && !here.size) return false;

    // One may come before what it belongs to
    await db.run("PRAGMA defer_foreign_keys = ON", []);
    const now = this.now().toISOString();
    for (const { id, name, parentId, isShared } of changed) {
      await db.run(
        `INSERT INTO areas (id, workspaceId, ownerId, name, parentId, isShared,
                            createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name, parentId = excluded.parentId,
           isShared = excluded.isShared, updatedAt = excluded.updatedAt`,
        [
          ...[id, workspaceId, userId, name, parentId],
          ...[Number(isShared), now, now],
        ],
      );
    }
    // Afterwards: what was below them may be somewhere else by now
    for (const id of here.keys()) {
      await db.run("DELETE FROM areas WHERE id = ?", [id]);
    }
    return true;
  }

  /** Under a new id each, to be sent as new ones; those above come first */
  private async copyAreas(db: SqlConnection) {
    const { workspaceId, newId } = this.options;
    await db.run("PRAGMA defer_foreign_keys = ON", []);
    const copyBelow = async (parentId: string | null) => {
      const areas = await db.all<{
        id: string;
        name: string;
        createdAt: string;
      }>(
        `SELECT id, name, createdAt FROM areas
         WHERE workspaceId = ? AND parentId IS ? ORDER BY createdAt, rowid`,
        [workspaceId, parentId],
      );
      for (const { id: old, name, createdAt } of areas) {
        const id = newId();
        await db.run("UPDATE areas SET id = ?, isShared = 0 WHERE id = ?", [
          ...[id, old],
        ]);
        await db.run("UPDATE areas SET parentId = ? WHERE parentId = ?", [
          ...[id, old],
        ]);
        await db.run("UPDATE tasks SET areaId = ? WHERE areaId = ?", [id, old]);
        await this.log(db, id, "area.create", new Date(createdAt), {
          ...{ name, parentId },
        });
        await copyBelow(id);
      }
    };
    await copyBelow(null);
  }

  // ---- The projects ----

  /**
   * The same for the projects. Tasks of what is gone are in no list; the
   * server sends them again if they are somewhere else now.
   */
  private async putProjects(
    db: SqlConnection,
    there: ProjectState[],
  ): Promise<boolean> {
    const pending = await this.pendingOf(db, "projects");
    const wanted = applyProjects(there, pending);
    const here = new Map(
      (await readProjects(db, this.options.workspaceId)).map((project) => [
        project.id,
        project,
      ]),
    );
    let isChanged = false;
    for (const project of wanted) {
      const known = here.get(project.id);
      here.delete(project.id);
      if (known && contentOf(known) === contentOf(project)) continue;
      await writeProject(db, this.options, project, this.now());
      isChanged = true;
    }
    for (const id of here.keys()) {
      isChanged = true;
      await removeProject(db, id);
    }
    return isChanged;
  }

  /**
   * Under new ids, to be sent as new ones. Returns what to do once the tasks
   * have theirs: which waits for which.
   */
  private async copyProjects(db: SqlConnection) {
    const { workspaceId, newId } = this.options;
    const links: {
      projectId: string;
      dependencies: Project["dependencies"];
    }[] = [];
    for (const old of await readProjects(db, workspaceId)) {
      const { ownerId: _, updatedAt: __, id: oldId, ...project } = old;
      const listIds = new Map(
        [old.inboxListId, ...old.lists.map(({ id }) => id)].map((id) => [
          ...([id, newId()] as const),
        ]),
      );
      const copy: Project = {
        ...project,
        id: newId(),
        inboxListId: listIds.get(old.inboxListId)!,
        lists: old.lists.map((l) => ({ ...l, id: listIds.get(l.id)! })),
        milestones: old.milestones.map((m) => ({ ...m, id: newId() })),
        baselines: old.baselines.map((b) => ({ ...b, id: newId() })),
        dependencies: [],
      };
      await writeProject(db, this.options, copy, this.now());
      for (const [from, to] of listIds) {
        await db.run("UPDATE tasks SET listId = ? WHERE listId = ?", [
          ...[to, from],
        ]);
      }
      await removeProject(db, oldId);
      const { id, lists, milestones, baselines, dependencies, ...fields } =
        copy;
      const { createdAt, ...after } = fields;
      const log = (action: SyncOperation["action"], entry: object) =>
        this.log(db, id, action, createdAt, entry);
      await log("project.create", after);
      for (const { id: listId, ...list } of lists) {
        await log("list.create", { listId, ...list });
      }
      for (const { id: milestoneId, ...milestone } of milestones) {
        await log("milestone.create", { milestoneId, ...milestone });
      }
      for (const { id: baselineId, ...baseline } of baselines) {
        await log("baseline.create", { baselineId, ...baseline });
      }
      links.push({ projectId: id, dependencies: old.dependencies });
    }
    return links;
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
      slots: await readSlots(db, id),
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
    const { listId } = task.fields;
    const [list] = await db.all("SELECT 1 FROM lists WHERE id = ?", [listId]);
    const { names, values } = columnsOf({
      ...task.fields,
      areaId: area ? areaId : null,
      ...(!list && { listId: null, position: null }),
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
    const sameSlots =
      JSON.stringify((current?.slots ?? []).map(slotContent)) ===
      JSON.stringify(task.slots.map(slotContent));
    if (!sameSlots) {
      await writeSlots(db, this.options.workspaceId, id, task.slots);
    }
    if (!current || !sameSubtasks || !sameSlots) return true;
    const before = columnsOf(current.fields).values;
    return (
      JSON.stringify([before, current.archive]) !==
      JSON.stringify([values, task.archive])
    );
  }

  /** Every area and task under a new id, to be sent as a new one */
  private async copyAll(db: SqlConnection) {
    const { workspaceId, newId } = this.options;
    await db.run(
      "UPDATE changes SET sent = 1, rejected = NULL WHERE workspaceId = ?",
      [workspaceId],
    );
    await this.copyPlanning(db);
    await this.copyAreas(db);
    const links = await this.copyProjects(db);
    const newIds = new Map<string, string>();
    const tasks = await db.all<{ id: string }>(
      "SELECT id FROM tasks WHERE workspaceId = ? ORDER BY createdAt, rowid",
      [workspaceId],
    );
    for (const { id: old } of tasks) {
      const task = (await this.read(db, old))!;
      const id = newId();
      newIds.set(old, id);
      await db.run("DELETE FROM tasks WHERE id = ?", [old]);
      await this.put(db, id, {
        ...task,
        id,
        subtasks: task.subtasks.map((s) => ({ ...s, id: newId() })),
        slots: task.slots.map((s) => ({ ...s, id: newId() })),
      });
      // So that emptying the trash finds them
      await db.run(
        "UPDATE changes SET taskId = ? WHERE taskId = ? AND workspaceId = ?",
        [id, old, workspaceId],
      );
      await this.sendAgain(db, id);
    }
    for (const { projectId, dependencies } of links) {
      for (const dependency of dependencies) {
        const blockedId = newIds.get(dependency.blockedId);
        const blockerId = newIds.get(dependency.blockerId);
        if (!blockedId || !blockerId) continue;
        await db.run(
          `INSERT INTO dependencies
             (workspaceId, projectId, blockedId, blockerId)
           VALUES (?, ?, ?, ?)`,
          [workspaceId, projectId, blockedId, blockerId],
        );
        await this.log(db, projectId, "dependency.create", this.now(), {
          ...{ blockedId, blockerId },
        });
      }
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

const slotContent = ({ id, start, end, status }: Slot) => [
  ...[id, start, end, status],
];

/** To tell whether anything is different; the order of these has no meaning */
const contentOf = (project: ProjectState) => {
  const sorted = <T>(items: T[], keyOf: (item: T) => string) =>
    [...items].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
  const byId = ({ id }: { id: string }) => id;
  const { lists, milestones, dependencies, baselines } = project;
  return JSON.stringify([
    ...[project.name, project.description, project.weeklyMinutes],
    ...[project.startDate, project.dueDate, project.inboxListId],
    ...[project.completedAt, project.cancelledAt],
    sorted(lists, byId).map((l) => [
      ...[l.id, l.name, l.startDate, l.dueDate, l.color, l.storeStatus],
      l.position,
    ]),
    sorted(milestones, byId).map((m) => [m.id, m.title, m.date, m.status]),
    sorted(
      dependencies.map((d) => `${d.blockedId} ${d.blockerId}`),
      (link) => link,
    ),
    // Never changed once they are there
    sorted(baselines, byId).map(byId),
  ]);
};

function refusalOf(operation: unknown): Rejected | null {
  try {
    parseOperation(operation);
    return null;
  } catch (error) {
    if (!(error instanceof CoreError)) throw error;
    return { reason: error.code, message: error.message };
  }
}
