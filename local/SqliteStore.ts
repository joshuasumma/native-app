import {
  Actor,
  AreaChange,
  Change,
  changedMeanwhile,
  changePlanning,
  ChangeResult,
  DaexExport,
  DaexStore,
  DatedSubtask,
  DoneTask,
  LoadedArchivedTask,
  LoadedArea,
  LoadedProject,
  LoadedTask,
  NEW_TASK,
  notFound,
  ObjectiveSummary,
  Planning,
  PlanningChange,
  ProjectChange,
  ProjectTask,
  roleFromDevice,
  Project,
  ScheduleSeries,
  TaskDetails,
  TaskFields,
  TaskSlot,
  TaskSummary,
} from "daex-core";
import { Database, SqlConnection, SqlValue } from "./database";
import { readPlanning, writePlanning } from "./planningRows";
import {
  applyToProject,
  leaveDependencies,
  ProjectRecord,
  readBlockers,
  readProjects,
  toLogged,
  writeProject,
} from "./projectRows";
import { applyToSlot, readSlots, readTaskSlots, writeSlots } from "./slotRows";

/** How long deleted tasks stay (decision 0006); finished ones stay for good */
export const TRASH_DAYS = 30;

/** Exactly these become columns; nothing else gets into the SQL */
const FIELDS = [
  "title",
  ...(Object.keys(NEW_TASK) as (keyof typeof NEW_TASK)[]),
] as const;

export type TaskRow = Omit<TaskFields, "dueDate"> & {
  id: string;
  dueDate: string | null;
  ownerId: string;
  createdAt: string;
  updatedAt: string;
  archiveType: "COMPLETED" | "DELETED" | null;
  archivedAt: string | null;
};

export interface LogRow {
  seq: number;
  userId: string;
  source: string;
  client: string | null;
  action: string;
  taskId: string;
  before: string | null;
  after: string | null;
  createdAt: string;
  opId: string;
  sent: number;
  rejected: string | null;
}

interface SubtaskRow {
  id: string;
  text: string;
  isFinished: number;
}

const toSql = (value: string | number | Date | null): SqlValue =>
  value instanceof Date ? value.toISOString() : value;

const toDate = (value: string | null) =>
  value === null ? null : new Date(value);

const toFields = (row: TaskRow) =>
  Object.fromEntries(
    FIELDS.map((name) => [
      name,
      name === "dueDate" ? toDate(row.dueDate) : row[name],
    ]),
  ) as unknown as TaskFields;

/** The given fields as column names and values */
export const columnsOf = (fields: Partial<TaskFields>) => {
  const names = FIELDS.filter((name) => fields[name] !== undefined);
  return { names, values: names.map((name) => toSql(fields[name]!)) };
};

/** Settings of this device only: where it saves its backups, its way to the server */
const isDeviceSetting = (key: string) => /^(backup|sync)\./.test(key);

/** The account the log is sent to, now or last: { server, accountId } */
export const SYNC_ACCOUNT = "sync.account";
/** When something of the server's was last taken over; not in the log */
export const ADOPTED_AT = "backup.adoptedAt";

/** Ids of operations; made by the database, like in its migration */
const NEW_OP_ID = "lower(hex(randomblob(16)))";

export type ArchiveType = "COMPLETED" | "DELETED";

/** A task with what the interface shows besides what the core decides on */
export interface TaskRecord {
  id: string;
  ownerId: string;
  fields: TaskFields;
  createdAt: Date;
  updatedAt: Date;
  // Null while the task is neither finished nor in the trash
  archive: { type: ArchiveType; at: Date } | null;
}

export interface AreaRecord {
  id: string;
  name: string;
  parentId: string | null;
  // With others on the server: it can be used here, but not changed
  isShared: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface SubtaskRecord {
  id: string;
  text: string;
  isFinished: boolean;
  createdAt: Date;
}

export const toRecord = (row: TaskRow): TaskRecord => ({
  id: row.id,
  ownerId: row.ownerId,
  fields: toFields(row),
  createdAt: new Date(row.createdAt),
  updatedAt: new Date(row.updatedAt),
  archive: row.archiveType
    ? { type: row.archiveType, at: new Date(row.archivedAt!) }
    : null,
});

/** Without what else is kept about it, e.g. the address of its owner */
function toExportedAccount(value: string | undefined): DaexExport["sync"] {
  if (!value) return null;
  const { server, accountId } = JSON.parse(value);
  return { server, accountId };
}

type ExportedProject = Omit<DaexExport["projects"][number], "ownerId">;

function toProject(project: ExportedProject): Project {
  const date = (value: string | null) => value && new Date(value);
  return {
    ...project,
    startDate: date(project.startDate) || null,
    dueDate: date(project.dueDate) || null,
    completedAt: date(project.completedAt) || null,
    cancelledAt: date(project.cancelledAt) || null,
    createdAt: new Date(project.createdAt),
    lists: project.lists.map((list) => ({
      ...list,
      startDate: date(list.startDate) || null,
      dueDate: date(list.dueDate) || null,
    })),
    milestones: project.milestones.map((milestone) => ({
      ...milestone,
      date: new Date(milestone.date),
    })),
    baselines: project.baselines.map((baseline) => ({
      ...baseline,
      createdAt: new Date(baseline.createdAt),
    })),
  };
}

export interface SqliteStoreOptions {
  workspaceId: string;
  now?: () => Date;
  // Unless the settings say otherwise
  timeZone?: string;
}

/**
 * DaexStore on the device. A finished or deleted task stays where it is, marked,
 * and keeps its id: its id in the archive is the task id.
 */
export class SqliteStore implements DaexStore {
  // Not on the device yet
  readonly hasCalendar = false;
  private readonly workspaceId: string;
  private readonly now: () => Date;
  private readonly timeZone: string;

  constructor(
    private readonly database: Database,
    options: SqliteStoreOptions,
  ) {
    this.workspaceId = options.workspaceId;
    this.now = options.now ?? (() => new Date());
    this.timeZone =
      options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  getTask(userId: string, taskId: string): Promise<TaskDetails | null> {
    return this.database.use(async (db) => {
      const task = await this.openTask(db, userId, taskId);
      if (!task) return null;
      const subtasks = await this.subtasksOf(db, taskId);
      const areas = await db.all<{
        id: string;
        name: string;
        parentId: string | null;
      }>("SELECT id, name, parentId FROM areas WHERE id = ?", [task.areaId]);
      const slots = await readSlots(db, taskId);
      const blockers = await readBlockers(db, this.workspaceId);
      const projects = await db.all<{ id: string; name: string }>(
        `SELECT projects.id, projects.name FROM projects
         JOIN lists ON lists.projectId = projects.id WHERE lists.id = ?`,
        [task.listId],
      );
      return {
        id: task.id,
        title: task.title,
        description: task.description,
        urgency: task.urgency,
        importance: task.importance,
        dueDate: toDate(task.dueDate),
        timeEffortMinutes: task.timeEffortMinutes,
        kanbanStatus: task.kanbanStatus,
        plannedWeek: task.plannedWeek,
        remainingEffortMinutes: task.remainingEffortMinutes,
        waitingFor: task.waitingFor,
        followUpAt: task.followUpAt,
        createdAt: new Date(task.createdAt),
        updatedAt: new Date(task.updatedAt),
        isOwner: true,
        canWrite: true,
        subtasks: subtasks.map((s) => ({
          text: s.text,
          done: s.isFinished === 1,
        })),
        areas: areas.map(({ id, name, parentId }) => ({
          type: parentId === null ? "organization" : "group",
          id,
          name,
        })),
        projects,
        blockedBy: blockers.get(taskId) ?? [],
        schedule: slots.map(({ start, end }) => ({ start, end, title: null })),
        // Not on the device yet
        collections: [],
        objective: null,
        keyResult: null,
      };
    });
  }

  loadTask(userId: string, taskId: string): Promise<LoadedTask | null> {
    return this.database.use(async (db) => {
      const task = await this.openTask(db, userId, taskId);
      if (!task) return null;
      const subtasks = await this.subtasksOf(db, taskId);
      return {
        id: taskId,
        role: "OWNER",
        fields: toFields(task),
        subtasks: subtasks.map(({ id, text, isFinished }) => ({
          id,
          text,
          isFinished: isFinished === 1,
        })),
      };
    });
  }

  loadArchivedTask(
    userId: string,
    archivedTaskId: string,
  ): Promise<LoadedArchivedTask | null> {
    return this.database.use(async (db) => {
      const found = await db.all(
        `SELECT id FROM tasks
         WHERE id = ? AND workspaceId = ? AND ownerId = ?
           AND archiveType IS NOT NULL`,
        [archivedTaskId, this.workspaceId, userId],
      );
      return found.length ? { id: archivedTaskId, role: "OWNER" } : null;
    });
  }

  commit(actor: Actor, changes: Change[]): Promise<ChangeResult[]> {
    return this.database.transaction(async (db) => {
      const results: ChangeResult[] = [];
      for (const change of changes) {
        const result = await this.apply(db, actor, change);
        await this.log(db, actor, change, result);
        results.push(result);
      }
      return results;
    });
  }

  async listAreas(userId: string): Promise<LoadedArea[]> {
    const areas = await this.listAreaRecords(userId);
    return areas.map(({ id, name, parentId, isShared }) => ({
      ...{ id, name, parentId },
      role: roleFromDevice(isShared),
    }));
  }

  /** The same with their dates, oldest first */
  listAreaRecords(userId: string): Promise<AreaRecord[]> {
    return this.database.use(async (db) => {
      const rows = await db.all<
        Omit<AreaRecord, "createdAt" | "updatedAt" | "isShared"> & {
          isShared: number;
          createdAt: string;
          updatedAt: string;
        }
      >(
        `SELECT id, name, parentId, isShared, createdAt, updatedAt FROM areas
         WHERE workspaceId = ? AND ownerId = ? ORDER BY createdAt, rowid`,
        [this.workspaceId, userId],
      );
      return rows.map((row) => ({
        ...row,
        isShared: row.isShared === 1,
        createdAt: new Date(row.createdAt),
        updatedAt: new Date(row.updatedAt),
      }));
    });
  }

  commitAreas(actor: Actor, changes: AreaChange[]): Promise<void> {
    return this.database.transaction(async (db) => {
      for (const change of changes) {
        await this.applyToArea(db, actor, change);
        const { action, areaId } = change;
        await this.writeLog(db, actor, action, areaId, {
          before: "before" in change ? change.before : null,
          after: "after" in change ? change.after : null,
        });
      }
    });
  }

  async listProjects(userId: string): Promise<LoadedProject[]> {
    const projects = await this.listProjectRecords(userId);
    return projects.map(({ ownerId: _, updatedAt: __, ...project }) => ({
      ...project,
      ...{ role: "OWNER", isShared: false },
    }));
  }

  /** The same with their dates, the oldest first */
  listProjectRecords(userId: string): Promise<ProjectRecord[]> {
    return this.database.use(async (db) => {
      const projects = await readProjects(db, this.workspaceId);
      return projects.filter(({ ownerId }) => ownerId === userId);
    });
  }

  commitProjects(actor: Actor, changes: ProjectChange[]): Promise<void> {
    const owner = { workspaceId: this.workspaceId, userId: actor.userId };
    return this.database.transaction(async (db) => {
      for (const change of changes) {
        await applyToProject(db, owner, change, this.now());
        const { action, projectId } = change;
        await this.writeLog(db, actor, action, projectId, toLogged(change));
      }
    });
  }

  async listProjectTasks(
    userId: string,
    projectId: string,
  ): Promise<ProjectTask[]> {
    const tasks = await this.listInProjects(userId, projectId);
    return tasks.map(({ id, fields, archive }) => ({
      id,
      title: fields.title,
      listId: fields.listId,
      position: fields.position,
      dueDate: fields.dueDate,
      timeEffortMinutes: fields.timeEffortMinutes,
      remainingEffortMinutes: fields.remainingEffortMinutes,
      kanbanStatus: fields.kanbanStatus,
      waitingFor: fields.waitingFor,
      followUpAt: fields.followUpAt,
      completedAt: archive?.at ?? null,
    }));
  }

  /** What is in a project, or in any; open or finished, by its place */
  listInProjects(userId: string, projectId?: string): Promise<TaskRecord[]> {
    return this.database.use(async (db) => {
      const rows = await db.all<TaskRow>(
        `SELECT tasks.* FROM tasks JOIN lists ON lists.id = tasks.listId
         WHERE tasks.workspaceId = ? AND tasks.ownerId = ?
           AND archiveType IS NOT 'DELETED'
           ${projectId === undefined ? "" : "AND lists.projectId = ?"}
         ORDER BY tasks.position, tasks.id`,
        [
          ...[this.workspaceId, userId],
          ...(projectId === undefined ? [] : [projectId]),
        ],
      );
      return rows.map(toRecord);
    });
  }

  /** Open tasks that hold up others, by the id of the one that waits */
  listBlockers(): Promise<Map<string, { id: string; title: string }[]>> {
    return this.database.use((db) => readBlockers(db, this.workspaceId));
  }

  listOpenTasks(userId: string): Promise<TaskSummary[]> {
    return this.database.use(async (db) => {
      const blockers = await readBlockers(db, this.workspaceId);
      const rows = await db.all<TaskRow & { projectName: string | null }>(
        `SELECT tasks.*, (
           SELECT projects.name FROM projects
           JOIN lists ON lists.projectId = projects.id
           WHERE lists.id = tasks.listId
         ) AS projectName FROM tasks
         WHERE workspaceId = ? AND ownerId = ? AND archiveType IS NULL
           AND activeStatus <> 'TRASH' AND storeStatus <> 'DELETED'
           AND title <> ''
         ORDER BY createdAt, rowid`,
        [this.workspaceId, userId],
      );
      return rows.map((row) => ({
        id: row.id,
        title: row.title,
        urgency: row.urgency,
        importance: row.importance,
        dueDate: toDate(row.dueDate),
        timeEffortMinutes: row.timeEffortMinutes,
        kanbanStatus: row.kanbanStatus,
        plannedWeek: row.plannedWeek,
        remainingEffortMinutes: row.remainingEffortMinutes,
        waitingFor: row.waitingFor,
        followUpAt: row.followUpAt,
        isOwner: true,
        projectNames: row.projectName ? [row.projectName] : [],
        blockedBy: blockers.get(row.id) ?? [],
      }));
    });
  }

  listSlots(userId: string, taskId?: string): Promise<TaskSlot[]> {
    const owner = { workspaceId: this.workspaceId, userId };
    return this.database.use((db) => readTaskSlots(db, owner, taskId));
  }

  /** Only what is planned for tasks: no calendar is on the device yet */
  async listSchedule(
    userId: string,
    from: Date,
    to: Date,
  ): Promise<ScheduleSeries[]> {
    const slots = await this.listSlots(userId);
    const titles = new Map(
      (await this.listTasks(userId)).map(({ id, fields }) => [
        ...([id, fields.title] as const),
      ]),
    );
    return slots
      .filter(
        ({ start, end, status, isTaskDone }) =>
          start < to &&
          end >= from &&
          status !== "PAUSED" &&
          // If the task was done early, the time is free
          !(isTaskDone && start > this.now()),
      )
      .map(({ id, start, end, taskId }) => ({
        ...{ id, start, end, taskId, title: null, type: "taskSchedule" },
        ...{ recurrence: [], taskTitle: titles.get(taskId) ?? null },
      }));
  }

  // Goals are not on the device yet
  async listCurrentObjectives(): Promise<ObjectiveSummary[]> {
    return [];
  }

  getPlanning(userId: string): Promise<Planning> {
    const owner = { workspaceId: this.workspaceId, userId };
    return this.database.use((db) => readPlanning(db, owner));
  }

  commitPlanning(actor: Actor, changes: PlanningChange[]): Promise<void> {
    const { userId } = actor;
    const owner = { workspaceId: this.workspaceId, userId };
    return this.database.transaction(async (db) => {
      for (const change of changes) {
        const planning = changePlanning(await readPlanning(db, owner), change);
        await writePlanning(db, owner, planning);
        await this.writeLog(db, actor, change.action, userId, change);
      }
    });
  }

  listDoneTasks(userId: string, from: Date): Promise<DoneTask[]> {
    return this.database.use(async (db) => {
      const rows = await db.all<TaskRow>(
        `SELECT * FROM tasks
         WHERE workspaceId = ? AND ownerId = ? AND archiveType = 'COMPLETED'
           AND archivedAt >= ?
         ORDER BY archivedAt, rowid`,
        [this.workspaceId, userId, from.toISOString()],
      );
      return rows.map((row) => ({
        completedAt: new Date(row.archivedAt!),
        timeEffortMinutes: row.timeEffortMinutes,
        plannedWeek: row.plannedWeek,
      }));
    });
  }

  getTimeZone(): Promise<string> {
    return this.database.use(async (db) => {
      const [setting] = await db.all<{ value: string }>(
        `SELECT value FROM settings
         WHERE workspaceId = ? AND key = 'timeZone'`,
        [this.workspaceId],
      );
      return setting?.value ?? this.timeZone;
    });
  }

  /** Everything that is neither finished nor deleted, oldest first */
  listTasks(userId: string): Promise<TaskRecord[]> {
    return this.database.use(async (db) => {
      const rows = await db.all<TaskRow>(
        `SELECT * FROM tasks
         WHERE workspaceId = ? AND ownerId = ? AND archiveType IS NULL
         ORDER BY createdAt, rowid`,
        [this.workspaceId, userId],
      );
      return rows.map(toRecord);
    });
  }

  /** One task, open or archived */
  findTask(userId: string, taskId: string): Promise<TaskRecord | null> {
    return this.database.use(async (db) => {
      const [row] = await db.all<TaskRow>(
        `SELECT * FROM tasks
         WHERE id = ? AND workspaceId = ? AND ownerId = ?`,
        [taskId, this.workspaceId, userId],
      );
      return row ? toRecord(row) : null;
    });
  }

  /** Finished or deleted tasks, the latest first */
  listArchive(
    userId: string,
    type: ArchiveType,
    { offset, limit }: { offset: number; limit: number },
  ): Promise<TaskRecord[]> {
    return this.database.use(async (db) => {
      const rows = await db.all<TaskRow>(
        `SELECT * FROM tasks
         WHERE workspaceId = ? AND ownerId = ? AND archiveType = ?
         ORDER BY archivedAt DESC, rowid DESC LIMIT ? OFFSET ?`,
        [this.workspaceId, userId, type, limit, offset],
      );
      return rows.map(toRecord);
    });
  }

  /** In order. Check the access to the task first */
  listSubtasks(taskId: string): Promise<SubtaskRecord[]> {
    return this.database.use(async (db) => {
      const rows = await db.all<SubtaskRow & { createdAt: string }>(
        `SELECT id, text, isFinished, createdAt FROM subtasks
         WHERE taskId = ? AND workspaceId = ? ORDER BY createdAt, rowid`,
        [taskId, this.workspaceId],
      );
      return rows.map((row) => ({
        id: row.id,
        text: row.text,
        isFinished: row.isFinished === 1,
        createdAt: new Date(row.createdAt),
      }));
    });
  }

  /**
   * Removes what has been in the trash for longer than TRASH_DAYS, its content
   * in the log included. What the server still has to learn stays until it has
   * been sent.
   */
  purgeTrash(): Promise<void> {
    const before = new Date(this.now().getTime() - TRASH_DAYS * 86_400_000);
    const expired = `SELECT id FROM tasks
      WHERE workspaceId = ? AND archiveType = 'DELETED' AND archivedAt < ?`;
    const params = [this.workspaceId, before.toISOString()];
    return this.database.transaction(async (db) => {
      const [account] = await db.all(
        "SELECT 1 FROM settings WHERE workspaceId = ? AND key = ?",
        [this.workspaceId, SYNC_ACCOUNT],
      );
      await db.run(
        `UPDATE changes
         SET before = NULL, after = NULL, rejected = NULL, sent = 1
         WHERE taskId IN (${expired}) ${account ? "AND sent = 1" : ""}`,
        params,
      );
      await db.run(`DELETE FROM tasks WHERE id IN (${expired})`, params);
    });
  }

  getSetting(key: string): Promise<string | null> {
    return this.database.use(async (db) => {
      const [row] = await db.all<{ value: string }>(
        "SELECT value FROM settings WHERE workspaceId = ? AND key = ?",
        [this.workspaceId, key],
      );
      return row?.value ?? null;
    });
  }

  /** Null removes it */
  setSetting(key: string, value: string | null): Promise<void> {
    return this.database.use(async (db) => {
      await (value === null
        ? db.run("DELETE FROM settings WHERE workspaceId = ? AND key = ?", [
            this.workspaceId,
            key,
          ])
        : db.run(
            `INSERT INTO settings (workspaceId, key, value) VALUES (?, ?, ?)
             ON CONFLICT (workspaceId, key) DO UPDATE SET value = excluded.value`,
            [this.workspaceId, key, value],
          ));
    });
  }

  /** When the first change after `seq` was made; null if there is none */
  firstChangeAfter(seq: number): Promise<Date | null> {
    return this.database.use(async (db) => {
      const [row] = await db.all<{ createdAt: string }>(
        `SELECT createdAt FROM changes
         WHERE workspaceId = ? AND seq > ? ORDER BY seq LIMIT 1`,
        [this.workspaceId, seq],
      );
      return row ? new Date(row.createdAt) : null;
    });
  }

  /** Everything, and the last change it contains, read in one go */
  exportData(): Promise<{ data: DaexExport; lastSeq: number }> {
    return this.database.transaction(async (db) => {
      const where = [this.workspaceId];
      const areas = await db.all<DaexExport["areas"][number]>(
        `SELECT id, ownerId, name, parentId, createdAt, updatedAt FROM areas
         WHERE workspaceId = ? ORDER BY createdAt, rowid`,
        where,
      );
      const projects = await readProjects(db, this.workspaceId);
      const tasks = await db.all<TaskRow>(
        "SELECT * FROM tasks WHERE workspaceId = ? ORDER BY createdAt, rowid",
        where,
      );
      const subtasks = await db.all<
        SubtaskRow & { taskId: string; createdAt: string }
      >(
        "SELECT * FROM subtasks WHERE workspaceId = ? ORDER BY createdAt, rowid",
        where,
      );
      const slots = await db.all<{
        id: string;
        taskId: string;
        startsAt: string;
        endsAt: string;
        status: TaskSlot["status"];
      }>(
        "SELECT * FROM slots WHERE workspaceId = ? ORDER BY startsAt, id",
        where,
      );
      const [planning] = await db.all<{ ownerId: string; data: string }>(
        "SELECT ownerId, data FROM planning WHERE workspaceId = ?",
        where,
      );
      const changes = await db.all<LogRow>(
        "SELECT * FROM changes WHERE workspaceId = ? ORDER BY seq",
        where,
      );
      const settings = await db.all<{ key: string; value: string }>(
        "SELECT key, value FROM settings WHERE workspaceId = ? ORDER BY key",
        where,
      );
      const json = (value: string | null) =>
        value === null ? null : JSON.parse(value);

      const data: DaexExport = {
        format: "daex-export",
        version: 7,
        exportedAt: this.now().toISOString(),
        areas: areas.map((row) => ({ ...row })),
        // Dates become text
        projects: JSON.parse(JSON.stringify(projects)),
        tasks: tasks.map((row) => ({
          ...toFields(row),
          dueDate: row.dueDate,
          id: row.id,
          ownerId: row.ownerId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          archive: row.archiveType
            ? { type: row.archiveType, at: row.archivedAt! }
            : null,
          subtasks: subtasks
            .filter((s) => s.taskId === row.id)
            .map(({ id, text, isFinished, createdAt }) => ({
              id,
              text,
              isFinished: isFinished === 1,
              createdAt,
            })),
          slots: slots
            .filter((s) => s.taskId === row.id)
            .map(({ id, startsAt: start, endsAt: end, status }) => ({
              ...{ id, start, end, status },
            })),
        })),
        planning: planning
          ? { ...JSON.parse(planning.data), ownerId: planning.ownerId }
          : null,
        changes: changes.map((row) => ({
          userId: row.userId,
          source: row.source,
          client: row.client,
          action: row.action,
          taskId: row.taskId,
          before: json(row.before),
          after: json(row.after),
          createdAt: row.createdAt,
          opId: row.opId,
          sent: row.sent === 1,
          rejected: json(row.rejected),
        })),
        settings: Object.fromEntries(
          settings
            .filter(({ key }) => !isDeviceSetting(key))
            .map(({ key, value }) => [key, value]),
        ),
        sync: toExportedAccount(
          settings.find(({ key }) => key === SYNC_ACCOUNT)?.value,
        ),
      };
      return { data, lastSeq: changes.at(-1)?.seq ?? 0 };
    });
  }

  /** Into an empty workspace, all or nothing */
  importData(data: DaexExport): Promise<void> {
    return this.database.transaction(async (db) => {
      const [{ count }] = await db.all<{ count: number }>(
        `SELECT (SELECT count(*) FROM tasks) +
                (SELECT count(*) FROM areas) +
                (SELECT count(*) FROM projects) +
                (SELECT count(*) FROM planning) +
                (SELECT count(*) FROM changes) AS count`,
      );
      if (count) throw new Error("Only an empty database can be filled");
      const insert = (table: string, row: Record<string, SqlValue>) => {
        const names = Object.keys(row);
        return db.run(
          `INSERT INTO ${table} (${names.join(", ")})
           VALUES (${names.map(() => "?").join(", ")})`,
          Object.values(row),
        );
      };
      const workspaceId = this.workspaceId;

      // An area may come before the one it belongs to
      await db.run("PRAGMA defer_foreign_keys = ON", []);
      for (const area of data.areas) {
        await insert("areas", { ...area, workspaceId });
      }
      for (const { ownerId: userId, ...project } of data.projects) {
        await writeProject(
          db,
          { workspaceId, userId },
          toProject(project),
          new Date(project.updatedAt),
        );
      }
      for (const task of data.tasks) {
        const { subtasks, slots, archive, ...columns } = task;
        await insert("tasks", {
          ...columns,
          workspaceId,
          archiveType: archive?.type ?? null,
          archivedAt: archive?.at ?? null,
        });
        for (const subtask of subtasks) {
          await insert("subtasks", {
            ...subtask,
            isFinished: subtask.isFinished ? 1 : 0,
            taskId: task.id,
            workspaceId,
          });
        }
        await writeSlots(
          ...([db, workspaceId, task.id] as const),
          slots.map(({ start, end, ...slot }) => ({
            ...{ ...slot, start: new Date(start), end: new Date(end) },
          })),
        );
      }
      if (data.planning) {
        const { ownerId: userId, ...planning } = data.planning;
        await writePlanning(db, { workspaceId, userId }, planning);
      }
      const text = (value: unknown) =>
        value === null ? null : JSON.stringify(value);
      for (const change of data.changes) {
        await insert("changes", {
          ...change,
          before: text(change.before),
          after: text(change.after),
          opId: change.opId ?? "",
          sent: change.sent ? 1 : 0,
          rejected: text(change.rejected),
          workspaceId,
        });
        if (change.opId === null) {
          await db.run(
            `UPDATE changes SET opId = ${NEW_OP_ID} WHERE opId = ''`,
          );
        }
      }
      if (data.sync) {
        const value = JSON.stringify(data.sync);
        await insert("settings", { workspaceId, key: SYNC_ACCOUNT, value });
      }
      for (const [key, value] of Object.entries(data.settings)) {
        if (isDeviceSetting(key)) continue;
        await insert("settings", { workspaceId, key, value });
      }
    });
  }

  /** A task that is neither finished nor deleted */
  private async openTask(db: SqlConnection, userId: string, taskId: string) {
    const [task] = await db.all<TaskRow>(
      `SELECT * FROM tasks
       WHERE id = ? AND workspaceId = ? AND ownerId = ?
         AND archiveType IS NULL`,
      [taskId, this.workspaceId, userId],
    );
    return task;
  }

  private subtasksOf(db: SqlConnection, taskId: string) {
    return db.all<SubtaskRow>(
      `SELECT id, text, isFinished FROM subtasks
       WHERE taskId = ? ORDER BY createdAt, rowid`,
      [taskId],
    );
  }

  private async demandOpen(db: SqlConnection, actor: Actor, taskId: string) {
    if (!(await this.openTask(db, actor.userId, taskId))) {
      throw notFound("Task");
    }
  }

  private async apply(
    db: SqlConnection,
    actor: Actor,
    change: Change,
  ): Promise<ChangeResult> {
    const now = this.now().toISOString();
    switch (change.action) {
      case "task.create": {
        // An undefined field must not replace the default
        const given = Object.fromEntries(
          Object.entries(change.after).filter(
            ([, value]) => value !== undefined,
          ),
        );
        const { names, values } = columnsOf({ ...NEW_TASK, ...given });
        await db.run(
          `INSERT INTO tasks
             (id, workspaceId, ownerId, createdAt, updatedAt, ${names.join()})
           VALUES (?, ?, ?, ?, ?, ${names.map(() => "?").join()})`,
          [
            change.taskId,
            this.workspaceId,
            actor.userId,
            change.createdAt?.toISOString() ?? now,
            now,
            ...values,
          ],
        );
        return { taskId: change.taskId };
      }

      case "task.update": {
        const { taskId } = change;
        await this.demandOpen(db, actor, taskId);
        const { names, values } = columnsOf(change.after);
        const set = [...names, "updatedAt"].map((name) => `${name} = ?`);
        await db.run(`UPDATE tasks SET ${set.join()} WHERE id = ?`, [
          ...values,
          now,
          taskId,
        ]);
        if (change.after.listId !== undefined) {
          await leaveDependencies(db, taskId);
        }
        return { taskId };
      }

      case "task.note": {
        const { taskId, before, after } = change;
        await this.demandOpen(db, actor, taskId);
        // A text typed since loading must not be overwritten
        const count = await db.run(
          `UPDATE tasks SET description = ?, updatedAt = ?
           WHERE id = ? AND description IS ?`,
          [after.description, now, taskId, before.description],
        );
        if (!count) throw changedMeanwhile();
        return { taskId };
      }

      case "task.finish":
      case "task.delete": {
        const { taskId } = change;
        await this.demandOpen(db, actor, taskId);
        await db.run(
          "UPDATE tasks SET archiveType = ?, archivedAt = ? WHERE id = ?",
          [
            change.action === "task.finish" ? "COMPLETED" : "DELETED",
            change.at?.toISOString() ?? now,
            taskId,
          ],
        );
        return { taskId, archivedTaskId: taskId };
      }

      case "archive.update": {
        const { taskId, after, subtasks } = change;
        const { names, values } = columnsOf(after);
        const set = [...names, "updatedAt"].map((name) => `${name} = ?`);
        const count = await db.run(
          `UPDATE tasks SET ${set.join()}
           WHERE id = ? AND workspaceId = ? AND ownerId = ?
             AND archiveType IS NOT NULL`,
          [...values, now, taskId, this.workspaceId, actor.userId],
        );
        if (!count) throw notFound("Archived task");
        if (after.listId !== undefined) await leaveDependencies(db, taskId);
        if (subtasks) {
          await db.run("DELETE FROM subtasks WHERE taskId = ?", [taskId]);
          for (const subtask of subtasks) {
            await this.addSubtask(db, taskId, subtask);
          }
        }
        return { taskId };
      }

      case "task.restore": {
        const taskId = change.archivedTaskId;
        const count = await db.run(
          `UPDATE tasks SET archiveType = NULL, archivedAt = NULL
           WHERE id = ? AND workspaceId = ? AND ownerId = ?
             AND archiveType IS NOT NULL`,
          [taskId, this.workspaceId, actor.userId],
        );
        if (!count) throw notFound("Task");
        return { taskId };
      }

      case "subtask.create": {
        const { taskId, subtaskId, after } = change;
        await this.demandOpen(db, actor, taskId);
        await this.addSubtask(db, taskId, { id: subtaskId, ...after });
        return { taskId };
      }

      case "subtask.update": {
        const { taskId, subtaskId, after } = change;
        await this.demandOpen(db, actor, taskId);
        const count = await db.run(
          `UPDATE subtasks SET
             text = COALESCE(?, text), isFinished = COALESCE(?, isFinished)
           WHERE id = ? AND taskId = ?`,
          [
            after.text ?? null,
            after.isFinished === undefined ? null : Number(after.isFinished),
            subtaskId,
            taskId,
          ],
        );
        if (!count) throw notFound("Subtask");
        return { taskId };
      }

      case "subtask.delete": {
        const { taskId, subtaskId } = change;
        await this.demandOpen(db, actor, taskId);
        await db.run("DELETE FROM subtasks WHERE id = ? AND taskId = ?", [
          subtaskId,
          taskId,
        ]);
        return { taskId };
      }

      case "slot.create":
      case "slot.update":
      case "slot.delete": {
        const { taskId } = change;
        // Also of a finished one
        const found = await db.all(
          `SELECT 1 FROM tasks
           WHERE id = ? AND workspaceId = ? AND ownerId = ?
             AND archiveType IS NOT 'DELETED'`,
          [taskId, this.workspaceId, actor.userId],
        );
        if (!found.length) throw notFound("Task");
        await applyToSlot(db, this.workspaceId, change);
        return { taskId };
      }
    }
  }

  private async applyToArea(
    db: SqlConnection,
    actor: Actor,
    change: AreaChange,
  ) {
    const { areaId } = change;
    const now = this.now().toISOString();
    const own = [areaId, this.workspaceId, actor.userId];
    let count: number;
    switch (change.action) {
      case "area.create": {
        const { name, parentId } = change.after;
        count = await db.run(
          `INSERT INTO areas
             (id, workspaceId, ownerId, name, parentId, createdAt, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [...own, name, parentId, now, now],
        );
        break;
      }
      case "area.update":
        count = await db.run(
          `UPDATE areas SET name = ?, updatedAt = ?
           WHERE id = ? AND workspaceId = ? AND ownerId = ?`,
          [change.after.name, now, ...own],
        );
        break;
      case "area.delete":
        // The database takes its tasks out of it
        count = await db.run(
          "DELETE FROM areas WHERE id = ? AND workspaceId = ? AND ownerId = ?",
          own,
        );
    }
    if (!count) throw notFound("Area");
  }

  private addSubtask(
    db: SqlConnection,
    taskId: string,
    { id, text, isFinished, createdAt }: DatedSubtask,
  ): Promise<number> {
    return db.run(
      `INSERT INTO subtasks
         (id, workspaceId, taskId, text, isFinished, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        ...[id, this.workspaceId, taskId, text],
        Number(isFinished),
        createdAt.toISOString(),
      ],
    );
  }

  /** The same entries the server writes to its activity log */
  private async log(
    db: SqlConnection,
    actor: Actor,
    change: Change,
    { taskId, archivedTaskId }: ChangeResult,
  ): Promise<void> {
    const before =
      change.action === "task.restore"
        ? { archivedTaskId: change.archivedTaskId }
        : "before" in change
          ? change.before
          : null;
    const after =
      "after" in change
        ? change.after
        : archivedTaskId
          ? { archivedTaskId }
          : null;
    const part =
      "subtaskId" in change
        ? { subtaskId: change.subtaskId }
        : "slotId" in change && { slotId: change.slotId };
    const whole = (value: object | null) => value && { ...part, ...value };
    await this.writeLog(db, actor, change.action, taskId, {
      before: whole(before),
      after: whole(after),
    });
  }

  private async writeLog(
    db: SqlConnection,
    actor: Actor,
    action: string,
    id: string,
    { before, after }: Record<"before" | "after", object | null>,
  ): Promise<void> {
    const json = (value: object | null) => value && JSON.stringify(value);
    await db.run(
      `INSERT INTO changes
         (workspaceId, userId, source, client, action, taskId,
          before, after, createdAt, opId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${NEW_OP_ID})`,
      [
        ...[this.workspaceId, actor.userId, actor.source, actor.client],
        ...[action, id, json(before), json(after)],
        this.now().toISOString(),
      ],
    );
  }
}
