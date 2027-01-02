import {
  Actor,
  Change,
  CoreError,
  AreaChange,
  createArea,
  createSlot,
  createSubtasks,
  createTasks,
  deleteArea,
  deleteSlot,
  deleteSubtasks,
  deleteTask,
  findArea,
  finishTask,
  invalid,
  isProtocolEvent,
  keysAfter,
  listIdsOf,
  LoadedTask,
  loadWeek,
  NewTask,
  notFound,
  PROTOCOL,
  ProtocolEvent,
  renameArea,
  RequestOf,
  restoreTask,
  SlotFields,
  storeStatusOf,
  TaskFields,
  TaskSlot,
  updatePlanning,
  updateSlot,
  updateSubtask,
  updateTask,
} from "daex-core";
import {
  AreaRecord,
  SqliteStore,
  SubtaskRecord,
  TaskRecord,
} from "./SqliteStore";
import { ProjectHandlers, projectHandlers } from "./projectHandlers";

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
  ["getProjectTasks", []],
  ["getCollections", []],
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

const toSeconds = (minutes: number | null) =>
  minutes === null ? null : minutes * 60;

/** The server's shape of a task; its effort is in seconds */
const toTask = ({ id, ownerId, fields, createdAt, updatedAt }: TaskRecord) => {
  const { timeEffortMinutes, remainingEffortMinutes, dueDate, ...others } =
    fields;
  // Told by its access and by the lists of the projects
  const { areaId: _, listId: __, position: ___, ...rest } = others;
  return {
    ...rest,
    id,
    ownerId,
    dueDate: dueDate?.toISOString() ?? null,
    timeEffort: toSeconds(timeEffortMinutes),
    remainingEffort: toSeconds(remainingEffortMinutes),
    // Delegating needs other users
    delegatedStatus: "OPEN" as const,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };
};

/**
 * The server's way to say that a task belongs to an area: at the top an
 * organization, below a group.
 */
const toAccess = (
  { id, fields, updatedAt }: TaskRecord,
  areas: AreaRecord[],
) => {
  const byId = (areaId: string | null) => areas.find((a) => a.id === areaId);
  const area = byId(fields.areaId);
  if (!area) return null;
  let top = area;
  while (top.parentId !== null) top = byId(top.parentId)!;
  const organization = { id: top.id, name: top.name };
  const isTop = top === area;
  return {
    id: `area:${id}`,
    noteId: id,
    accessRole: "PRIVATE" as const,
    createdAt: updatedAt.toISOString(),
    userId: null,
    groupId: isTop ? null : area.id,
    organizationId: isTop ? area.id : null,
    group: isTop ? null : { id: area.id, name: area.name, organization },
    organization: isTop ? organization : null,
  };
};

const toArea = ({ createdAt, updatedAt, ...area }: AreaRecord) => ({
  ...area,
  createdAt: createdAt.toISOString(),
  updatedAt: updatedAt.toISOString(),
});

type Blockers = Map<string, { id: string; title: string }[]>;

const toListedTask = (
  record: TaskRecord,
  areas: AreaRecord[],
  blockers: Blockers,
) => ({
  ...toTask(record),
  blockedBy: blockers.get(record.id) ?? [],
  NoteAccess: [toAccess(record, areas)].filter((access) => access !== null),
  NoteScheduling: [],
});

const toSubtask = (noteId: string, subtask: SubtaskRecord) => ({
  ...subtask,
  noteId,
  createdAt: subtask.createdAt.toISOString(),
});

/** The server's shape; once the task is finished, it points to the archive */
const toScheduleItem = ({
  id,
  taskId,
  isTaskDone,
  start,
  end,
  status,
}: TaskSlot) => ({
  id,
  noteId: isTaskDone ? null : taskId,
  archivedNoteId: isTaskDone ? taskId : null,
  type: "taskSchedule" as const,
  title: "",
  scheduleStart: start.toISOString(),
  scheduleEnd: end.toISOString(),
  timeZone: "",
  recurrence: [],
  origin: "daex" as const,
  status,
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
  remainingEffort,
  ...rest
}: TaskInput): Partial<TaskFields> => ({
  ...rest,
  ...(dueDate !== undefined && {
    dueDate: dueDate === null ? null : new Date(dueDate),
  }),
  ...(timeEffort !== undefined && {
    timeEffortMinutes: Math.round(timeEffort / 60),
  }),
  ...(remainingEffort !== undefined && {
    remainingEffortMinutes:
      remainingEffort === null ? null : Math.round(remainingEffort / 60),
  }),
});

type SlotInput = RequestOf<"updateScheduleItemNote">["props"];

/** Only what was given. Without an end no time is set aside */
const toSlotFields = ({
  scheduleStart,
  scheduleEnd,
  status,
}: Omit<SlotInput, "id">) => {
  const start = scheduleStart ? new Date(scheduleStart) : undefined;
  const end = scheduleEnd ? new Date(scheduleEnd) : start;
  return { start, end, status } satisfies Partial<SlotFields>;
};

/** The area to put a new task in. Everything else the options can say is sharing */
const areaIn = (
  options: RequestOf<"createTask">["accessOptions"],
): string | null => {
  const accessors = [
    ...(options?.accessForGroups ?? []),
    ...(options?.accessForOrganization ? [options.accessForOrganization] : []),
  ];
  const isShared =
    options?.accessForUsers?.length ||
    accessors.length > 1 ||
    accessors.some(({ accessorRole }) => accessorRole !== "PRIVATE");
  if (isShared) {
    throw new Unavailable("Sharing is not available locally yet");
  }
  return accessors[0]?.accessorId ?? null;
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
  private readonly handlers: Handlers;
  private last: Promise<unknown> = Promise.resolve();

  constructor(options: GatewayOptions) {
    this.store = options.store;
    this.newId = options.newId;
    this.now = options.now ?? (() => new Date());
    this.onCommit = options.onCommit ?? (() => {});
    const { store, actor, newId, now, onCommit } = this;
    this.handlers = {
      ...this.ownHandlers,
      ...projectHandlers({
        ...{ store, actor, newId, now, onCommit },
        load: (id) => this.load(id),
        commit: (changes) => this.commit(changes),
      }),
    };
  }

  /** `event` and `payload` come from the WebView: assume nothing about them */
  /**
   * One after the other: a request reads before it writes, and two at once
   * would give two new lists the same place.
   */
  handle(event: unknown, payload: unknown): Promise<GatewayAnswer> {
    const answer = this.last.then(() => this.answer(event, payload));
    this.last = answer;
    return answer;
  }

  /** Without recorded times, nothing tells how good the estimates are */
  private async planning() {
    const planning = await this.store.getPlanning(LOCAL_USER_ID);
    return { ...planning, estimateFactor: null };
  }

  /** Never rejects */
  private async answer(
    event: unknown,
    payload: unknown,
  ): Promise<GatewayAnswer> {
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

  private readonly ownHandlers: Omit<Handlers, keyof ProjectHandlers> = {
    getTasks: async () => {
      const areas = await this.areas();
      const tasks = await this.store.listTasks(LOCAL_USER_ID);
      const blockers = await this.store.listBlockers();
      return tasks.map((task) => toListedTask(task, areas, blockers));
    },

    getTask: async ({ id }) => ({
      ...(await this.listed(id)),
      subtasks: (await this.store.listSubtasks(id)).map((subtask) =>
        toSubtask(id, subtask),
      ),
      NoteScheduling: await this.scheduleOf(id),
      assetLinks: [],
      timerRecords: [],
    }),

    createQuickTask: async () => {
      const [id] = await this.create([{ title: "", description: "" }]);
      return toTask(await this.open(id));
    },

    createTask: async ({ noteData, accessOptions }) => {
      const areaId = await this.checked(areaIn(accessOptions));
      const [id] = await this.create([
        { title: "", ...toFields(noteData ?? {}), areaId },
      ]);
      return this.listed(id);
    },

    createTasks: async (request) => {
      const { notesData, accessOptions, collectionId, projectId } = request;
      const areaId = await this.checked(areaIn(accessOptions));
      const places = await this.placesIn(
        { projectId, listId: collectionId },
        notesData.length,
      );
      const ids = await this.create(
        notesData.map((data, i) => ({
          ...{ title: "", ...toFields(data), areaId, ...places[i] },
        })),
      );
      return Promise.all(ids.map((id) => this.listed(id)));
    },

    updateTask: async ({ id, data }) => {
      const { id: _, ...input } = data;
      await this.commit(updateTask(await this.load(id), toFields(input)));
      return this.listed(id);
    },

    finishTask: async ({ id }) => this.archive(id, finishTask),

    deleteTask: async ({ id }) => this.archive(id, deleteTask),

    restoreArchivedTask: async ({ id }) => {
      const archived = await this.store.loadArchivedTask(LOCAL_USER_ID, id);
      if (!archived) throw notFound("Archived task");
      await this.commit(restoreTask(archived));
      return {
        ...(await this.listed(id)),
        NoteScheduling: await this.scheduleOf(id),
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

    getScheduleItems: async () =>
      (await this.store.listSlots(LOCAL_USER_ID)).map(toScheduleItem),

    createScheduleItemNote: async ({ id, props }) => {
      const task = await this.planned(id);
      const fields = toSlotFields(props);
      const start = fields.start!;
      await this.commit(createSlot(task, { ...fields, start }, this.newId));
      const slots = await this.store.listSlots(LOCAL_USER_ID, id);
      return toScheduleItem(
        slots.find((slot) => slot.start.getTime() === start.getTime())!,
      );
    },

    updateScheduleItem: async ({ props }) =>
      this.changeSlot(await this.taskOfSlot(props.id), props),

    updateScheduleItemNote: ({ id, props }) => this.changeSlot(id, props),

    deleteScheduleItem: async ({ props: { id } }) =>
      this.removeSlot(await this.taskOfSlot(id), id),

    deleteScheduleItemNote: ({ id, props }) => this.removeSlot(id, props.id),

    getWeek: ({ date }) =>
      loadWeek(this.store, LOCAL_USER_ID, { date, now: this.now() }),

    getPlanning: () => this.planning(),

    updatePlanning: async (request) => {
      const current = await this.store.getPlanning(LOCAL_USER_ID);
      const changes = updatePlanning(current, request);
      await this.store.commitPlanning(this.actor, changes);
      if (changes.length) this.onCommit();
      return this.planning();
    },

    getAreas: async () => (await this.areas()).map(toArea),

    createArea: async (request) => {
      const areas = await this.store.listAreas(LOCAL_USER_ID);
      const [{ areaId }] = await this.commitAreas(
        createArea(areas, request, this.newId),
      );
      return this.area(areaId);
    },

    updateArea: async ({ id, name }) => {
      const areas = await this.store.listAreas(LOCAL_USER_ID);
      await this.commitAreas(renameArea(areas, id, name));
      return this.area(id);
    },

    deleteArea: async ({ id }) => {
      const areas = await this.store.listAreas(LOCAL_USER_ID);
      const changes = await this.commitAreas(deleteArea(areas, id));
      return { ids: changes.map(({ areaId }) => areaId) };
    },

    createTaskAccess: (request) => this.putInArea(request),

    // One area per task, so the new one takes the place of the old
    replaceTaskAccess: (request) => this.putInArea(request),

    deleteTaskAccess: async ({ id, accessId }) => {
      await this.commit(updateTask(await this.load(id), { areaId: null }));
      return accessId;
    },
  };

  /** At the end of a list, or of a project's inbox; nothing if neither */
  private async placesIn(
    { projectId, listId }: { projectId?: string; listId?: string },
    count: number,
  ): Promise<Partial<TaskFields>[]> {
    if (!projectId && !listId) return [];
    const projects = await this.store.listProjects(LOCAL_USER_ID);
    const project = projects.find((candidate) =>
      listId
        ? listIdsOf(candidate).includes(listId)
        : candidate.id === projectId,
    );
    if (!project) throw notFound(listId ? "List" : "Project");
    const id = listId ?? project.inboxListId;
    const tasks = await this.store.listInProjects(LOCAL_USER_ID, project.id);
    const there = tasks.filter(({ fields }) => fields.listId === id);
    return keysAfter(
      there.map(({ fields }) => fields.position),
      count,
    ).map((position) => ({
      ...{ listId: id, position, storeStatus: storeStatusOf(project, id) },
    }));
  }

  private async scheduleOf(taskId: string) {
    const slots = await this.store.listSlots(LOCAL_USER_ID, taskId);
    return slots.map(toScheduleItem);
  }

  private async taskOfSlot(id: string) {
    const slots = await this.store.listSlots(LOCAL_USER_ID);
    const slot = slots.find((candidate) => candidate.id === id);
    if (!slot) throw notFound("Slot");
    return slot.taskId;
  }

  /** A task with when it is to be done */
  private async planned(id: string) {
    const slots = await this.store.listSlots(LOCAL_USER_ID, id);
    return { ...(await this.load(id)), slots };
  }

  private async changeSlot(taskId: string, { id, ...input }: SlotInput) {
    const task = await this.planned(taskId);
    await this.commit(updateSlot(task, id, toSlotFields(input)));
    const slots = await this.scheduleOf(taskId);
    return slots.find((slot) => slot.id === id);
  }

  private async removeSlot(taskId: string, id: string) {
    await this.commit(deleteSlot(await this.planned(taskId), id));
    return { id, noteId: taskId };
  }

  private areas() {
    return this.store.listAreaRecords(LOCAL_USER_ID);
  }

  private async area(id: string) {
    return toArea((await this.areas()).find((area) => area.id === id)!);
  }

  /** The id, if there is such an area */
  private async checked(areaId: string | null) {
    if (areaId === null) return null;
    return findArea(await this.store.listAreas(LOCAL_USER_ID), areaId).id;
  }

  private async commitAreas(changes: AreaChange[]) {
    await this.store.commitAreas(this.actor, changes);
    if (changes.length) this.onCommit();
    return changes;
  }

  private async putInArea(
    request: RequestOf<"createTaskAccess">,
  ): Promise<unknown> {
    const { id, role, userId, groupId, organizationId } = request;
    const areaId = groupId ?? organizationId;
    if (userId || role !== "PRIVATE" || !areaId) {
      throw new Unavailable("Sharing is not available locally yet");
    }
    const fields = { areaId: await this.checked(areaId) };
    await this.commit(updateTask(await this.load(id), fields));
    return toAccess(await this.open(id), await this.areas());
  }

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

  private async listed(id: string) {
    return toListedTask(
      await this.open(id),
      await this.areas(),
      await this.store.listBlockers(),
    );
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
      // The lists it was in
      archivedTask: {
        ...toArchivedSummary(record),
        collections: record.fields.listId ? [record.fields.listId] : [],
      },
    };
  }
}
