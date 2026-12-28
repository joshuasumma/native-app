import {
  Actor,
  AnswerOf,
  Change,
  changeDependency,
  createList,
  createMilestone,
  createProject,
  createTasks,
  deleteList,
  deleteMilestone,
  deleteProject,
  deleteSubtasks,
  finishTask,
  invalid,
  keepProjectPlan,
  keysAfter,
  listIdsOf,
  LoadedProject,
  LoadedTask,
  loadProjectPlan,
  notFound,
  ProjectChange,
  ProjectList,
  RequestOf,
  storeStatusOf,
  updateList,
  updateMilestone,
  updateProject,
  updateTask,
} from "daex-core";
import type { ProjectRecord } from "./projectRows";
import type { SqliteStore, TaskRecord } from "./SqliteStore";

/**
 * The messages about projects, answered on the device. All projects here are
 * the user's own; sharing needs the server.
 */

type ProjectEvent =
  | "getProjects"
  | "getProject"
  | "createQuickProject"
  | "convertTaskToProject"
  | "updateProject"
  | "updateProjectStatus"
  | "deleteProject"
  | "createCollectionInProject"
  | "updateCollectionInProject"
  | "deleteCollectionInProject"
  | "updateColumnPositionsInProject"
  | "addTaskToProject"
  | "removeTaskFromProject"
  | "updateNotePositionsInProject"
  | "createProjectMilestone"
  | "updateProjectMilestone"
  | "deleteProjectMilestone"
  | "getProjectPlan"
  | "addTaskDependency"
  | "removeTaskDependency"
  | "keepProjectPlan";

export type ProjectHandlers = {
  [E in ProjectEvent]: (request: RequestOf<E>) => Promise<unknown>;
};

export interface HandlerPorts {
  store: SqliteStore;
  actor: Actor;
  newId: () => string;
  now: () => Date;
  load: (taskId: string) => Promise<LoadedTask>;
  commit: (changes: Change[]) => Promise<unknown>;
  /** After what was committed here directly */
  onCommit: () => void;
}

/** The latest ones, as on the server */
const SHOWN_FINISHED = 50;

const text = (date: Date | null) => date?.toISOString() ?? null;
const date = (value: string | null | undefined) =>
  value ? new Date(value) : value === null ? null : undefined;

/** The server's shape of a project, without what is in it */
const toProject = (project: ProjectRecord) => ({
  id: project.id,
  name: project.name,
  description: project.description,
  ownerId: project.ownerId,
  startDate: text(project.startDate),
  dueDate: text(project.dueDate),
  completedAt: text(project.completedAt),
  cancelledAt: text(project.cancelledAt),
  weeklyMinutes: project.weeklyMinutes,
  createdAt: text(project.createdAt)!,
  updatedAt: text(project.updatedAt)!,
  inboxCollectionId: project.inboxListId,
  projectValue: null,
  // Goals are not on the device yet
  objectiveId: null,
  keyResultId: null,
});

const toMilestone = ({
  id,
  title,
  date: day,
  status,
}: ProjectRecord["milestones"][number]) => ({
  ...{ id, title, status },
  scheduleStart: day.toISOString(),
});

function toCollection(
  project: ProjectRecord,
  list: ProjectList | null,
  tasks: TaskRecord[],
) {
  const id = list?.id ?? project.inboxListId;
  const inList = tasks.filter(({ fields }) => fields.listId === id);
  const finished = inList
    .filter(({ archive }) => archive)
    .sort((a, b) => +b.archive!.at - +a.archive!.at);
  return {
    id,
    name: list?.name ?? null,
    ...{ ownerId: null, groupId: null, organizationId: null },
    startDate: text(list?.startDate ?? null),
    dueDate: text(list?.dueDate ?? null),
    color: list?.color ?? null,
    importance: 50,
    storeStatus: list?.storeStatus ?? "COLLECTED",
    positionInProject: list?.position ?? "",
    projectId: list ? project.id : null,
    createdAt: text(project.createdAt)!,
    updatedAt: text(project.updatedAt)!,
    notes: inList
      .filter(({ archive }) => !archive)
      .map(({ id: noteId, fields }) => ({
        ...{ noteId, collectionId: id },
        positionInList: fields.position ?? "",
      })),
    finishedNotes: finished.slice(0, SHOWN_FINISHED).map((task) => ({
      id: task.id,
      title: task.fields.title,
      completedAt: task.archive!.at.toISOString(),
      timeEffort:
        task.fields.timeEffortMinutes && task.fields.timeEffortMinutes * 60,
      collectionId: id,
    })),
  };
}

function toListedProject(project: ProjectRecord, all: TaskRecord[]) {
  const ids = listIdsOf(project);
  const tasks = all.filter(({ fields }) => ids.includes(fields.listId ?? ""));
  const finished = tasks.flatMap(({ archive }) =>
    archive ? [archive.at] : [],
  );
  const latest = finished.length
    ? new Date(Math.max(...finished.map(Number)))
    : null;
  return {
    ...toProject(project),
    Collections: project.lists.map((list) =>
      toCollection(project, list, tasks),
    ),
    inboxCollection: toCollection(project, null, tasks),
    milestones: project.milestones.map(toMilestone),
    finishedNotes: finished.length,
    unfinishedNotes: tasks.length - finished.length,
    lastFinishedNoteDate: text(latest),
    ProjectAccess: [
      {
        ...{ id: `owner:${project.id}`, projectId: project.id, role: "OWNER" },
        ...{ userId: project.ownerId, groupId: null, organizationId: null },
      },
    ],
  };
}

export function projectHandlers(ports: HandlerPorts): ProjectHandlers {
  const { store, actor, newId, now, load, commit, onCommit } = ports;
  const { userId } = actor;

  const record = async (id: string) => {
    const projects = await store.listProjectRecords(userId);
    const project = projects.find((candidate) => candidate.id === id);
    if (!project) throw notFound("Project");
    return project;
  };
  const loaded = async (id: string): Promise<LoadedProject> => ({
    ...(await record(id)),
    ...{ role: "OWNER", isShared: false },
  });
  const commitTo = async (changes: ProjectChange[]) => {
    await store.commitProjects(actor, changes);
    if (changes.length) onCommit();
    return changes;
  };
  const listed = async (id: string) =>
    toListedProject(await record(id), await store.listInProjects(userId, id));
  const list = async (projectId: string, listId: string) => {
    const { Collections } = await listed(projectId);
    const found = Collections.find(({ id }) => id === listId);
    if (!found) throw notFound("List");
    return found;
  };
  const milestone = async (projectId: string, id: string) => {
    const { milestones } = await listed(projectId);
    return { projectId, milestone: milestones.find((m) => m.id === id)! };
  };
  const demandList = (project: LoadedProject, listId: string) => {
    if (!listIdsOf(project).includes(listId)) throw notFound("List");
  };
  const planned = async <T>(plan: Promise<T>) => {
    const result = await plan;
    onCommit();
    return result;
  };

  return {
    getProjects: async () => {
      const tasks = await store.listInProjects(userId);
      const projects = await store.listProjectRecords(userId);
      return projects.map((project) => toListedProject(project, tasks));
    },

    getProject: ({ projectId }) => listed(projectId),

    createQuickProject: async ({ name, dueDate }) => {
      const fields = { name, dueDate: date(dueDate) ?? null };
      const [{ projectId }] = await commitTo(createProject(fields, newId));
      return listed(projectId);
    },

    convertTaskToProject: async ({ id }) => {
      const task = await load(id);
      if (task.fields.listId) {
        throw invalid("The task already belongs to a project");
      }
      const { title, description, dueDate } = task.fields;
      const fields = { name: title, description, dueDate };
      const [change] = await commitTo(createProject(fields, newId));
      const { projectId } = change;
      const { inboxListId: listId } = await record(projectId);
      // The task goes first, then what was a subtask
      const [first, ...keys] = keysAfter([], task.subtasks.length + 1);
      const storeStatus = "COLLECTED" as const;
      const made = createTasks(
        task.subtasks.map((subtask, i) => ({
          ...{ title: subtask.text.slice(0, 120), storeStatus },
          ...{ listId, position: keys[i] },
        })),
        newId,
      );
      await commit([
        ...updateTask(task, { listId, position: first, storeStatus }),
        ...made,
        // Those that were done stay visible as progress
        ...made.flatMap((creation, i) =>
          task.subtasks[i].isFinished && creation.action === "task.create"
            ? finishTask({
                id: creation.taskId,
                fields: { ...task.fields, title: creation.after.title },
                ...{ subtasks: [], role: "OWNER" },
              })
            : [],
        ),
        ...deleteSubtasks(
          task,
          task.subtasks.map((subtask) => subtask.id),
        ),
      ]);
      return listed(projectId);
    },

    updateProject: async ({ projectId, updateProjectData }) => {
      const { id, startDate, dueDate, ...fields } = updateProjectData;
      if (id !== projectId) throw invalid("The ids differ");
      const wanted = {
        ...fields,
        ...{ startDate: date(startDate), dueDate: date(dueDate) },
      };
      await commitTo(updateProject(await loaded(id), wanted));
      return toProject(await record(id));
    },

    updateProjectStatus: async ({ projectId, status }) => {
      const dates = {
        completedAt: status === "completed" ? now() : null,
        cancelledAt: status === "cancelled" ? now() : null,
      };
      await commitTo(updateProject(await loaded(projectId), dates));
      const { completedAt, cancelledAt } = await listed(projectId);
      return { projectId, completedAt, cancelledAt };
    },

    deleteProject: async ({ projectId }) => {
      await commitTo(deleteProject(await loaded(projectId)));
      return projectId;
    },

    createCollectionInProject: async ({ projectId }) => {
      const changes = createList(await loaded(projectId), {}, newId);
      await commitTo(changes);
      const [change] = changes;
      return list(projectId, "listId" in change ? change.listId : "");
    },

    updateCollectionInProject: async ({ projectId, updateCollectionData }) => {
      const { id, startDate, dueDate, ...fields } = updateCollectionData;
      const changes = updateList(await loaded(projectId), id, {
        ...fields,
        ...{ startDate: date(startDate), dueDate: date(dueDate) },
      });
      await commitTo(changes);
      const { storeStatus } = fields;
      if (storeStatus && changes.length) {
        const { notes } = await list(projectId, id);
        const tasks = await Promise.all(notes.map((n) => load(n.noteId)));
        await commit(tasks.flatMap((t) => updateTask(t, { storeStatus })));
      }
      return list(projectId, id);
    },

    deleteCollectionInProject: async ({ projectId, collectionId }) => {
      await commitTo(deleteList(await loaded(projectId), collectionId));
      return collectionId;
    },

    updateColumnPositionsInProject: async ({ projectId, updatedColumns }) => {
      const project = await loaded(projectId);
      await commitTo(
        updatedColumns.flatMap(({ collectionId, positionInProject }) =>
          updateList(project, collectionId, { position: positionInProject }),
        ),
      );
      return { data: updatedColumns };
    },

    addTaskToProject: async ({ taskId, projectId }) => {
      const { inboxListId } = await record(projectId);
      const tasks = await store.listInProjects(userId, projectId);
      const [position] = keysAfter(
        tasks
          .filter(({ fields }) => fields.listId === inboxListId)
          .map(({ fields }) => fields.position),
        1,
      );
      const place = { listId: inboxListId, position };
      const storeStatus = "COLLECTED";
      await commit(updateTask(await load(taskId), { ...place, storeStatus }));
      return {
        ...{ noteId: taskId, collectionId: inboxListId },
        positionInList: position,
      };
    },

    removeTaskFromProject: async ({ taskId, projectId, collectionId }) => {
      const task = await load(taskId);
      demandList(await loaded(projectId), collectionId);
      if (task.fields.listId === collectionId) {
        await commit(updateTask(task, { listId: null }));
      }
      return { taskId, projectId, collectionId };
    },

    updateNotePositionsInProject: async ({ projectId, updatedNotes }) => {
      const project = await loaded(projectId);
      const changes: Change[] = [];
      const data: AnswerOf<"updateNotePositionsInProject">["data"] = [];
      for (const note of updatedNotes) {
        const { taskId, position, fromCollectionId } = note;
        const listId = note.toCollectionId ?? fromCollectionId;
        demandList(project, listId);
        const storeStatus =
          listId === fromCollectionId
            ? undefined
            : storeStatusOf(project, listId);
        const task = await load(taskId);
        demandList(project, task.fields.listId ?? "");
        changes.push(...updateTask(task, { listId, position, storeStatus }));
        data.push({
          ...{ taskId, position, collectionId: listId },
          ...(storeStatus && { storeStatus }),
        });
      }
      await commit(changes);
      return { data };
    },

    createProjectMilestone: async ({ projectId, title, date: day }) => {
      const fields = { title: title ?? "", date: new Date(day) };
      const [change] = await commitTo(
        createMilestone(await loaded(projectId), fields, newId),
      );
      return milestone(
        projectId,
        "milestoneId" in change ? change.milestoneId : "",
      );
    },

    updateProjectMilestone: async ({ projectId, id, date: day, ...fields }) => {
      const wanted = { ...fields, date: day ? new Date(day) : undefined };
      await commitTo(updateMilestone(await loaded(projectId), id, wanted));
      return milestone(projectId, id);
    },

    deleteProjectMilestone: async ({ projectId, id }) => {
      await commitTo(deleteMilestone(await loaded(projectId), id));
      return { projectId, id };
    },

    getProjectPlan: ({ projectId }) =>
      loadProjectPlan(store, userId, projectId, now()),

    addTaskDependency: (request) =>
      planned(
        changeDependency(store, actor, request, {
          ...{ isWanted: true, now: now() },
        }),
      ),

    removeTaskDependency: (request) =>
      planned(
        changeDependency(store, actor, request, {
          ...{ isWanted: false, now: now() },
        }),
      ),

    keepProjectPlan: (request) =>
      planned(keepProjectPlan(store, actor, request, { now: now(), newId })),
  };
}
