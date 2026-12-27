import {
  Actor,
  Change,
  CoreError,
  createSubtasks,
  createTasks,
  deleteSubtasks,
  deleteTask,
  finishTask,
  invalid,
  isProtocolEvent,
  LoadedTask,
  NewTask,
  notFound,
  PROTOCOL,
  ProtocolEvent,
  RequestOf,
  restoreTask,
  TaskFields,
  updateSubtask,
  updateTask,
} from "daex-core";
import { SqliteStore, SubtaskRecord, TaskRecord } from "./SqliteStore";

/**
 * Answers the interface's messages on the device, as the server does over the
 * socket. The WebView is not trusted: only the events listed here, each checked
 * against the schema of daex-core first.
 */

/** The only user there is without an account */
export const LOCAL_USER_ID = "local";

const PAGE_SIZE = 50;

/** Parts of DAEX that are not on the device yet: nothing to show */
const EMPTY_READS = new Map<string, unknown>([
  ["getProjects", []],
  ["getProjectTasks", []],
  ["getCollections", []],
  ["getScheduleItems", []],
  ["getRoutines", []],
  ["getCalendarItems", []],
  ["getGoogleCalendarEntries", []],
  ["getMicrosoftCalendarEntries", []],
  ["getNoteTimerRecords", []],
  ["getActiveRecording", null],
]);

export type GatewayErrorCode = CoreError["code"] | "UNAVAILABLE" | "FAILED";

export type GatewayAnswer =
  | { ok: true; data: unknown }
  | { ok: false; code: GatewayErrorCode; message: string };

export interface GatewayOptions {
  store: SqliteStore;
  newId: () => string;
  now?: () => Date;
  /** After every change, for the sync */
  onCommit?: () => void;
}

/** The server's shape of a task; its effort is in seconds */
const toTask = ({ id, ownerId, fields, createdAt, updatedAt }: TaskRecord) => {
  const { timeEffortMinutes, dueDate, ...rest } = fields;
  return {
    ...rest,
    id,
    ownerId,
    dueDate: dueDate?.toISOString() ?? null,
    timeEffort: timeEffortMinutes === null ? null : timeEffortMinutes * 60,
    // Delegating needs other users
    delegatedStatus: "OPEN" as const,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
};

const toListedTask = (record: TaskRecord) => ({
  ...toTask(record),
  NoteAccess: [],
  NoteScheduling: [],
});

const toSubtask = (noteId: string, subtask: SubtaskRecord) => ({
  ...subtask,
  noteId,
  createdAt: subtask.createdAt.toISOString(),
});

const toArchivedSummary = ({ id, fields, archive }: TaskRecord) => ({
  id,
  title: fields.title,
  completedAt: archive!.at.toISOString(),
});

const toArchivedTask = (record: TaskRecord) => ({
  ...toArchivedSummary(record),
  ...(({ description, urgency, importance, dueDate, timeEffort }) => ({
    description,
    urgency,
    importance,
    dueDate,
    timeEffort,
  }))(toTask(record)),
  createdAt: record.createdAt.toISOString(),
  ownerId: record.ownerId,
  originalNoteId: record.id,
  archiveType: record.archive!.type,
  metadata: null,
});

type TaskInput = NonNullable<RequestOf<"createTask">["noteData"]> & {
  timeEffort?: number;
};

/** Only what was given; the interface's names and units to the core's */
const toFields = ({
  dueDate,
  timeEffort,
  ...rest
}: TaskInput): Partial<TaskFields> => ({
  ...rest,
  ...(dueDate !== undefined && {
    dueDate: dueDate === null ? null : new Date(dueDate),
  }),
  ...(timeEffort !== undefined && {
    timeEffortMinutes: Math.round(timeEffort / 60),
  }),
});

const withoutSharing = (
  options: RequestOf<"createTask">["accessOptions"],
  ...places: (string | undefined)[]
) => {
  const shared =
    options?.accessForUsers?.length ||
    options?.accessForGroups?.length ||
    options?.accessForOrganization;
  if (shared || places.some(Boolean)) {
    throw new Unavailable("Sharing and lists are not available locally yet");
  }
};

class Unavailable extends Error {}

type Handlers = {
  [E in ProtocolEvent]: (request: RequestOf<E>) => Promise<unknown>;
};

export class LocalGateway {
  private readonly actor: Actor = {
    userId: LOCAL_USER_ID,
    source: "app",
    client: null,
  };
  private readonly store: SqliteStore;
  private readonly newId: () => string;
  private readonly now: () => Date;
  private readonly onCommit: () => void;

  constructor(options: GatewayOptions) {
    this.store = options.store;
    this.newId = options.newId;
    this.now = options.now ?? (() => new Date());
    this.onCommit = options.onCommit ?? (() => {});
  }

  /** `event` and `payload` come from the WebView: assume nothing about them */
  async handle(event: unknown, payload: unknown): Promise<GatewayAnswer> {
    try {
      if (typeof event === "string" && EMPTY_READS.has(event)) {
        return { ok: true, data: EMPTY_READS.get(event) };
      }
      if (!isProtocolEvent(event)) {
        throw new Unavailable("Not available locally yet");
      }
      // JSON has no undefined: the bridge sends null for "no payload"
      const request = PROTOCOL[event].request.safeParse(payload ?? undefined);
      if (!request.success) throw invalid("The message is not understood");
      const handler = this.handlers[event] as (
        request: unknown,
      ) => Promise<unknown>;
      return { ok: true, data: await handler(request.data) };
    } catch (error) {
      if (error instanceof CoreError) {
        return { ok: false, code: error.code, message: error.message };
      }
      if (error instanceof Unavailable) {
        return { ok: false, code: "UNAVAILABLE", message: error.message };
      }
      // No details: they may hold content, and the WebView must not need them
      return { ok: false, code: "FAILED", message: "That did not work" };
    }
  }

  private readonly handlers: Handlers = {
    getTasks: async () =>
      (await this.store.listTasks(LOCAL_USER_ID)).map(toListedTask),

    getTask: async ({ id }) => ({
      ...toListedTask(await this.open(id)),
      subtasks: (await this.store.listSubtasks(id)).map((subtask) =>
        toSubtask(id, subtask),
      ),
      assetLinks: [],
      timerRecords: [],
    }),

    createQuickTask: async () => {
      const [id] = await this.create([{ title: "", description: "" }]);
      return toTask(await this.open(id));
    },

    createTask: async ({ noteData, accessOptions }) => {
      withoutSharing(accessOptions);
      const [id] = await this.create([
        { title: "", ...toFields(noteData ?? {}) },
      ]);
      return toListedTask(await this.open(id));
    },

    createTasks: async (request) => {
      const { notesData, accessOptions, collectionId, projectId } = request;
      withoutSharing(accessOptions, collectionId, projectId);
      const ids = await this.create(
        notesData.map((data) => ({ title: "", ...toFields(data) })),
      );
      return Promise.all(
        ids.map(async (id) => toListedTask(await this.open(id))),
      );
    },

    updateTask: async ({ id, data }) => {
      const { id: _, ...input } = data;
      await this.commit(updateTask(await this.load(id), toFields(input)));
      return toListedTask(await this.open(id));
    },

    finishTask: async ({ id }) => this.archive(id, finishTask),

    deleteTask: async ({ id }) => this.archive(id, deleteTask),

    restoreArchivedTask: async ({ id }) => {
      const archived = await this.store.loadArchivedTask(LOCAL_USER_ID, id);
      if (!archived) throw notFound("Archived task");
      await this.commit(restoreTask(archived));
      return {
        ...toListedTask(await this.open(id)),
        originalNoteId: id,
      };
    },

    getArchivedTask: async ({ id }) => {
      const record = await this.store.findTask(LOCAL_USER_ID, id);
      if (!record?.archive) throw notFound("Archived task");
      return toArchivedTask(record);
    },

    getCompletedTasks: async ({ startIndex = 0 }) => {
      const records = await this.store.listArchive(LOCAL_USER_ID, "COMPLETED", {
        offset: startIndex,
        limit: PAGE_SIZE,
      });
      return records.map(toArchivedSummary);
    },

    getDeletedTasks: async ({ startIndex = 0 }) => {
      const records = await this.store.listArchive(LOCAL_USER_ID, "DELETED", {
        offset: startIndex,
        limit: PAGE_SIZE,
      });
      return records.map(toArchivedTask);
    },

    createSubtasks: async ({ id, data }) => {
      const changes = createSubtasks(await this.load(id), data.subtasks, {
        now: this.now(),
        newId: this.newId,
      });
      await this.commit(changes);
      const created = new Set(
        changes.map((c) => c.action === "subtask.create" && c.subtaskId),
      );
      return (await this.store.listSubtasks(id))
        .filter((subtask) => created.has(subtask.id))
        .map((subtask) => toSubtask(id, subtask));
    },

    updateSubtask: async ({ id, data }) => {
      const { id: subtaskId, ...changes } = data;
      await this.commit(updateSubtask(await this.load(id), subtaskId, changes));
      const subtasks = await this.store.listSubtasks(id);
      return toSubtask(
        id,
        subtasks.find((s) => s.id === subtaskId)!,
      );
    },

    deleteSubtasks: async ({ id, data }) => {
      await this.commit(deleteSubtasks(await this.load(id), data.ids));
      return { ids: data.ids };
    },
  };

  private async load(id: string): Promise<LoadedTask> {
    const task = await this.store.loadTask(LOCAL_USER_ID, id);
    if (!task) throw notFound("Task");
    return task;
  }

  /** The record of a task that is not archived */
  private async open(id: string) {
    const record = await this.store.findTask(LOCAL_USER_ID, id);
    if (!record || record.archive) throw notFound("Task");
    return record;
  }

  private async commit(changes: Change[]) {
    const results = await this.store.commit(this.actor, changes);
    if (changes.length) this.onCommit();
    return results;
  }

  private async create(tasks: NewTask[]) {
    const results = await this.commit(createTasks(tasks, this.newId));
    return results.map(({ taskId }) => taskId);
  }

  private async archive(id: string, decide: typeof finishTask) {
    await this.commit(decide(await this.load(id)));
    const record = (await this.store.findTask(LOCAL_USER_ID, id))!;
    return {
      finishedTaskId: id,
      // The lists it was in: none yet
      archivedTask: { ...toArchivedSummary(record), collections: [] },
    };
  }
}
