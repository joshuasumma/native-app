import {
  AreaChange,
  byPosition,
  Change,
  changeSlots,
  changeProject,
  changeSubtasks,
  ChangeTimes,
  changePlanning,
  correctClock,
  hasToStartOver,
  isAreaOperation,
  isPlanningOperation,
  isProjectOperation,
  keysAfter,
  listIdsOf,
  mergeAreaOperation,
  mergeOperation,
  mergePlanningOperation,
  mergeProjectOperation,
  NEW_PLANNING,
  NEW_TASK,
  NO_TIMES,
  parseOperation,
  parseSyncRequest,
  PlanningChange,
  ProjectChange,
  ServerArea,
  ServerPlanning,
  ServerProject,
  SYNC_VERSION,
  SyncResult,
  TaskFields,
  TaskState,
} from "daex-core";
import { Fetch, OpenSignal } from "../SyncService";

/**
 * A DAEX server in memory, for one user: the rules are daex-core's, as on the
 * real one (daex-backend: src/serviceModules/sync).
 */
export class TestServer {
  readonly tasks = new Map<string, TaskState | "gone">();
  areas: ServerArea[] = [];
  projects: ServerProject[] = [];
  planning: ServerPlanning = { ...NEW_PLANNING, changedAt: null };
  // Tasks of somebody else on this server
  readonly foreign = new Set<string>();
  readonly requests: { url: string; token?: string; message: any }[] = [];
  readonly tokens = new Set<string>();
  accountId = "account-1";
  code = "ABCD-EFGH";
  registration = true;
  carriedOut = 0;
  /** Instead of answering, once: before or after carrying out */
  failNext: "before" | "after" | number | null = null;
  /** While a request is being answered */
  meanwhile: (() => Promise<void>) | null = null;

  /** Told at once, like the real one tells within a second */
  readonly signals = new Set<{
    token: string;
    on: Parameters<OpenSignal>[1];
  }>();

  private readonly times = new Map<string, ChangeTimes>();
  private readonly results = new Map<string, SyncResult>();
  private readonly changedIn = new Map<string, number>();
  private count = 0;
  private made = 0;

  constructor(
    private readonly now: () => Date,
    private readonly page = 200,
  ) {}

  readonly fetch: Fetch = async (url, init) => {
    const { method, headers, body, signal } = init;
    const message = body ? JSON.parse(body) : null;
    const token = headers.Authorization?.replace("Bearer ", "");
    if (method === "DELETE") {
      this.tokens.delete(token ?? "");
      return { status: 204, text: async () => "" };
    }
    this.requests.push({ url, token, message });
    const fail = this.failNext;
    this.failNext = null;
    if (fail === "before") throw new Error("Network request failed");
    if (url.endsWith("/config.js") && !fail) {
      // As the real one writes it: serverConfig.controller.ts
      const { registration } = this;
      const config = JSON.stringify({ registration, mail: true, plans: false });
      const script = `window.__DAEX_SERVER__ = ${config};\n`;
      return { status: 200, text: async () => script };
    }
    const answer =
      typeof fail === "number" ? null : this.answer(url, message, token);
    const meanwhile = this.meanwhile;
    this.meanwhile = null;
    // Aborting ends the request at once
    await Promise.race([
      meanwhile?.(),
      new Promise((resolve) => signal.addEventListener("abort", resolve)),
    ]);
    if (fail === "after" || signal.aborted) {
      throw new Error("Network request failed");
    }
    return {
      status: answer?.status ?? (fail as number),
      text: async () => (answer ? JSON.stringify(answer.body) : "<html>"),
    };
  };

  readonly openSignal: OpenSignal = ({ token }, on) => {
    const signal = { token, on };
    this.signals.add(signal);
    on.onNumber(String(this.count));
    return () => this.signals.delete(signal);
  };

  /** All connections break, or the server ends those of one device */
  endSignals(token?: string) {
    for (const signal of [...this.signals]) {
      if (token && signal.token !== token) continue;
      this.signals.delete(signal);
      signal.on.onEnd(!!token);
    }
  }

  private answer(url: string, message: any, token?: string) {
    if (url.endsWith("/api/sync/pair")) {
      if (message.code !== this.code) {
        return { status: 404, body: { message: "The code is wrong" } };
      }
      const created = `token-${++this.made}`;
      this.tokens.add(created);
      const account = { id: this.accountId, email: "ich@example.org" };
      return { status: 201, body: { token: created, account } };
    }
    if (!url.endsWith("/api/sync")) return { status: 404, body: null };
    if (!this.tokens.has(token ?? "")) {
      return { status: 401, body: { message: "Device not connected" } };
    }
    return { status: 200, body: this.sync(message) };
  }

  task(id: string): TaskState {
    const task = this.tasks.get(id);
    if (!task || task === "gone") throw new Error(`No task ${id}`);
    return task;
  }

  get open() {
    return [...this.tasks.values()].filter((t): t is TaskState => t !== "gone");
  }

  private timesOf(id: string) {
    return this.times.get(id) ?? { ...NO_TIMES };
  }

  private put(id: string, task: TaskState | "gone") {
    this.tasks.set(id, task);
    this.changedIn.set(id, ++this.count);
    this.signals.forEach(({ on }) => on.onNumber(String(this.count)));
  }

  remove(id: string) {
    this.put(id, "gone");
  }

  /** The number of an area's change has no task */
  private tell() {
    this.count++;
    this.signals.forEach(({ on }) => on.onNumber(String(this.count)));
  }

  /** From the browser */
  changeAreas(changes: AreaChange[]) {
    for (const change of changes) {
      const { areaId: id } = change;
      const namedAt = "at" in change ? change.at! : this.now();
      if (change.action === "area.create") {
        const area = { id, ...change.after, isShared: false, namedAt };
        this.areas = [...this.areas, area];
      } else if (change.action === "area.update") {
        this.editArea(id, { ...change.after, namedAt });
      } else {
        this.areas = this.areas.filter((area) => area.id !== id);
        for (const task of this.open) {
          if (task.fields.areaId !== id) continue;
          const fields = { ...task.fields, areaId: null };
          this.put(task.id, { ...task, fields });
        }
      }
      this.tell();
    }
  }

  editArea(id: string, given: Partial<ServerArea>) {
    this.areas = this.areas.map((area) =>
      area.id === id ? { ...area, ...given } : area,
    );
    this.tell();
  }

  /** From the browser */
  changePlanning(changes: PlanningChange[]) {
    for (const change of changes) {
      const { absences: _, ...hours } = change.after;
      const { changedAt } = this.planning;
      this.planning = {
        ...changePlanning(this.planning, change),
        changedAt: Object.keys(hours).length
          ? (change.at ?? this.now())
          : changedAt,
      };
      this.tell();
    }
  }

  /** From the browser */
  changeProjects(changes: ProjectChange[]) {
    for (const change of changes) {
      const { projectId: id, at = this.now() } = change;
      const project = this.projects.find((p) => p.id === id);
      const place = (task: TaskState, listId: string | null, position = null) =>
        this.put(task.id, {
          ...task,
          fields: { ...task.fields, listId, position },
        });
      const inList = (listId: string) =>
        this.open
          .filter(({ fields }) => fields.listId === listId)
          .map((task) => ({ ...task, position: task.fields.position }))
          .sort(byPosition);
      if (change.action === "project.create") {
        const nothing = { lists: [], milestones: [], dependencies: [] };
        this.projects.push({
          ...{ ...change.after, ...nothing, baselines: [], id, createdAt: at },
          ...{ role: "OWNER", isShared: false, changedAt: { [id]: at } },
        });
      } else if (change.action === "project.delete") {
        listIdsOf(project!)
          .flatMap(inList)
          .forEach((task) => place(this.task(task.id), null));
        this.projects = this.projects.filter((p) => p.id !== id);
      } else {
        if (change.action === "list.delete") {
          const { inboxListId } = project!;
          const there = inList(inboxListId).map(({ position }) => position);
          const moved = inList(change.listId);
          const keys = keysAfter(there, moved.length) as any[];
          moved.forEach((task, i) =>
            place(this.task(task.id), inboxListId, keys[i]),
          );
        }
        const changed =
          "listId" in change
            ? change.listId
            : "milestoneId" in change
              ? change.milestoneId
              : id;
        this.projects = this.projects.map((p) =>
          p.id === id
            ? {
                ...changeProject(p, change),
                changedAt: { ...p.changedAt, [changed]: at },
              }
            : p,
        );
      }
      this.tell();
    }
  }

  /** From the browser or an assistant */
  change(changes: Change[]) {
    for (const change of changes) {
      const id =
        change.action === "task.restore"
          ? change.archivedTaskId
          : change.taskId;
      this.put(id, this.perform(this.tasks.get(id), change));
      const times = this.timesOf(id);
      const now = this.now();
      if ("subtaskId" in change) {
        times.subtasks = { ...times.subtasks, [change.subtaskId]: now };
      } else if ("slotId" in change) {
        if (change.action === "slot.update") {
          times.slots = { ...times.slots, [change.slotId]: now };
        }
      } else if ("after" in change) {
        const names = Object.keys(change.after) as (keyof TaskFields)[];
        times.fields = {
          ...times.fields,
          ...Object.fromEntries(names.map((name) => [name, now])),
        };
      }
      this.times.set(id, times);
    }
  }

  private perform(task: TaskState | "gone" | undefined, change: Change) {
    const now = this.now();
    if (change.action === "task.create") {
      return {
        id: change.taskId,
        fields: { ...NEW_TASK, ...change.after },
        ...{ createdAt: change.createdAt ?? now, updatedAt: now },
        ...{ archive: null, subtasks: [], slots: [] },
      };
    }
    if (!task || task === "gone") throw new Error("No task");
    switch (change.action) {
      case "task.update":
      case "task.note":
        return { ...task, fields: { ...task.fields, ...change.after } };
      case "archive.update":
        return {
          ...task,
          fields: { ...task.fields, ...change.after },
          subtasks: change.subtasks ?? task.subtasks,
        };
      case "task.finish":
      case "task.delete": {
        const type = change.action === "task.finish" ? "COMPLETED" : "DELETED";
        const archive = { type, at: change.at ?? now } as const;
        return { ...task, archive };
      }
      case "task.restore":
        return { ...task, archive: null };
      default:
        return {
          ...task,
          subtasks: changeSubtasks(task.subtasks, change),
          slots: changeSlots(task.slots, change),
        };
    }
  }

  private sync(message: unknown) {
    const request = parseSyncRequest(message);
    const results = request.operations.map((raw): SyncResult => {
      const known = this.results.get(raw.opId);
      if (known) return known;
      const result = this.carryOut(raw, request.now);
      this.results.set(raw.opId, result);
      return result;
    });
    const asked = Number(request.cursor ?? 0);
    const isAll = asked > this.count || hasToStartOver(request, results);
    const cursor = isAll ? 0 : asked;
    const changed = [...this.changedIn]
      .filter(([, count]) => count > cursor)
      .sort(([, a], [, b]) => a - b);
    const page = changed.slice(0, this.page);
    const ids = new Set([
      ...request.operations.flatMap(({ taskId }) => taskId ?? []),
      ...page.map(([id]) => id),
    ]);
    const more = changed.length > page.length;
    return {
      version: SYNC_VERSION,
      results,
      states: [...ids].map((id) => {
        const task = this.tasks.get(id);
        return !task || task === "gone" ? { id, gone: true } : task;
      }),
      areas: this.areas,
      projects: this.projects,
      planning: this.planning,
      cursor: String(more ? page.at(-1)![1] : this.count),
      more,
    };
  }

  private carryOut(raw: { opId: string }, sentAt: Date): SyncResult {
    const { opId } = raw;
    const operation = correctClock(parseOperation(raw), sentAt, this.now());
    if (isAreaOperation(operation)) {
      const result = mergeAreaOperation(this.areas, operation);
      if ("rejected" in result) return { opId, rejected: result.rejected };
      this.changeAreas(result.changes);
      return { opId, rejected: null };
    }
    if (isPlanningOperation(operation)) {
      const result = mergePlanningOperation(this.planning, operation);
      if ("rejected" in result) return { opId, rejected: result.rejected };
      this.changePlanning(result.changes);
      return { opId, rejected: null };
    }
    if (isProjectOperation(operation)) {
      const project = this.projects.find((p) => p.id === operation.projectId);
      const lists: (string | null)[] = project ? listIdsOf(project) : [];
      const inIt = this.open.filter((t) => lists.includes(t.fields.listId));
      const result = mergeProjectOperation(
        project ?? null,
        new Set(inIt.map((task) => task.id)),
        operation,
      );
      if ("rejected" in result) return { opId, rejected: result.rejected };
      this.changeProjects(result.changes);
      return { opId, rejected: null };
    }
    const { taskId: id } = operation;
    if (this.foreign.has(id)) {
      const message = "No access to this task";
      return { opId, rejected: { reason: "FORBIDDEN", message } };
    }
    const task = this.tasks.get(id);
    const result = mergeOperation(
      !task || task === "gone"
        ? (task ?? null)
        : { ...task, role: "OWNER", archivedTaskId: task.archive ? id : null },
      this.timesOf(id),
      operation,
      {
        ...{ device: "Handy", timeZone: "UTC" },
        areaIds: new Set(this.areas.map((area) => area.id)),
        listIds: new Set(this.projects.flatMap(listIdsOf)),
      },
    );
    if ("rejected" in result) return { opId, rejected: result.rejected };
    this.carriedOut++;
    this.change(result.changes);
    const times = this.timesOf(id);
    this.times.set(id, {
      fields: { ...times.fields, ...result.times.fields },
      subtasks: { ...times.subtasks, ...result.times.subtasks },
      slots: { ...times.slots, ...result.times.slots },
    });
    return { opId, rejected: null };
  }
}
