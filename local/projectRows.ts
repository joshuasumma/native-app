import {
  byPosition,
  Dependency,
  keysAfter,
  notFound,
  Project,
  ProjectChange,
} from "daex-core";
import { SqlConnection, SqlValue } from "./database";

/**
 * Projects in the database, for the store and the sync. The inbox is a list
 * like the others, marked, so that a task always refers to a row.
 */

export interface ProjectRecord extends Project {
  ownerId: string;
  updatedAt: Date;
}

/** Whose they are */
export interface Owner {
  workspaceId: string;
  userId: string;
}

const PROJECT_FIELDS = [
  ...(["name", "description", "startDate", "dueDate"] as const),
  ...(["completedAt", "cancelledAt", "weeklyMinutes"] as const),
];
const LIST_FIELDS = [
  ...(["name", "startDate", "dueDate", "color"] as const),
  ...(["storeStatus", "position"] as const),
];
const MILESTONE_FIELDS = ["title", "date", "status"] as const;

const toSql = (value: unknown): SqlValue =>
  value instanceof Date ? value.toISOString() : (value as SqlValue);
const toDate = (value: string | null) =>
  value === null ? null : new Date(value);

/** Only the given ones become columns; nothing else gets into the SQL */
function given<T extends object>(names: readonly (keyof T)[], fields: T) {
  const present = names.filter((name) => fields[name] !== undefined);
  return Object.fromEntries(
    present.map((name) => [name, toSql(fields[name])]),
  ) as Record<string, SqlValue>;
}

async function insert(
  db: SqlConnection,
  table: string,
  row: Record<string, SqlValue>,
  update?: string,
) {
  const names = Object.keys(row);
  const changed = names.filter((name) => name !== update);
  await db.run(
    `INSERT INTO ${table} (${names.join()})
     VALUES (${names.map(() => "?").join()})
     ${
       update
         ? `ON CONFLICT (${update}) DO UPDATE SET
            ${changed.map((name) => `${name} = excluded.${name}`).join()}`
         : ""
     }`,
    Object.values(row),
  );
}

/** False if there is no such row */
async function update(
  db: SqlConnection,
  table: string,
  fields: Record<string, SqlValue>,
  where: Record<string, SqlValue>,
) {
  const names = Object.keys(fields);
  if (!names.length) return true;
  const count = await db.run(
    `UPDATE ${table} SET ${names.map((name) => `${name} = ?`).join()}
     WHERE ${Object.keys(where)
       .map((name) => `${name} = ?`)
       .join(" AND ")}`,
    [...Object.values(fields), ...Object.values(where)],
  );
  return count > 0;
}

type Row = Record<string, string | null>;

/** All of them, the oldest first */
export async function readProjects(
  db: SqlConnection,
  workspaceId: string,
): Promise<ProjectRecord[]> {
  const all = (table: string, order: string) =>
    db.all<Row>(
      `SELECT * FROM ${table} WHERE workspaceId = ? ORDER BY ${order}`,
      [workspaceId],
    );
  const projects = await all("projects", "createdAt, rowid");
  if (!projects.length) return [];
  const lists = await all("lists", "position, id");
  const milestones = await all("milestones", "date, rowid");
  const dependencies = await all("dependencies", "rowid");
  const baselines = await all("baselines", "createdAt, rowid");
  return projects.map((row) => {
    const mine = (rows: Row[]) => rows.filter((r) => r.projectId === row.id);
    return {
      id: row.id!,
      ownerId: row.ownerId!,
      name: row.name!,
      description: row.description,
      startDate: toDate(row.startDate),
      dueDate: toDate(row.dueDate),
      completedAt: toDate(row.completedAt),
      cancelledAt: toDate(row.cancelledAt),
      weeklyMinutes: row.weeklyMinutes as number | null,
      createdAt: new Date(row.createdAt!),
      updatedAt: new Date(row.updatedAt!),
      inboxListId: mine(lists).find((list) => list.isInbox)!.id!,
      lists: mine(lists)
        .filter((list) => !list.isInbox)
        .map((list) => ({
          id: list.id!,
          name: list.name!,
          startDate: toDate(list.startDate),
          dueDate: toDate(list.dueDate),
          color: list.color,
          storeStatus: list.storeStatus as "COLLECTED",
          position: list.position!,
        })),
      milestones: mine(milestones).map((milestone) => ({
        id: milestone.id!,
        title: milestone.title!,
        date: new Date(milestone.date!),
        status: milestone.status as "OPEN",
      })),
      dependencies: mine(dependencies).map((d) => ({
        blockedId: d.blockedId!,
        blockerId: d.blockerId!,
      })),
      baselines: mine(baselines).map((baseline) => ({
        id: baseline.id!,
        createdAt: new Date(baseline.createdAt!),
        ...JSON.parse(baseline.data!),
      })),
    };
  });
}

/** With everything in it, in place of what there is under its id */
export async function writeProject(
  db: SqlConnection,
  { workspaceId, userId }: Owner,
  project: Project,
  updatedAt: Date,
): Promise<void> {
  const { id: projectId, inboxListId, lists, createdAt } = project;
  await insert(
    db,
    "projects",
    {
      ...{ id: projectId, workspaceId, ownerId: userId },
      ...given(PROJECT_FIELDS, project),
      ...{ createdAt: toSql(createdAt), updatedAt: toSql(updatedAt) },
    },
    "id",
  );
  const part = { workspaceId, projectId };
  await insertInbox(db, part, inboxListId);
  for (const list of lists) {
    const row = { id: list.id, ...part, ...given(LIST_FIELDS, list) };
    await insert(db, "lists", { ...row, isInbox: 0 }, "id");
  }
  const kept = [inboxListId, ...lists.map(({ id }) => id)];
  await leaveLists(
    db,
    `projectId = ? AND id NOT IN (${kept.map(() => "?").join()})`,
    [projectId, ...kept],
  );
  for (const table of ["milestones", "dependencies", "baselines"]) {
    await db.run(`DELETE FROM ${table} WHERE projectId = ?`, [projectId]);
  }
  for (const milestone of project.milestones) {
    const fields = given(MILESTONE_FIELDS, milestone);
    await insert(db, "milestones", { id: milestone.id, ...part, ...fields });
  }
  for (const { blockedId, blockerId } of project.dependencies) {
    await insert(db, "dependencies", { ...part, blockedId, blockerId });
  }
  for (const baseline of project.baselines) {
    await insertBaseline(db, part, baseline);
  }
}

const insertInbox = (
  db: SqlConnection,
  part: { workspaceId: string; projectId: string },
  id: string,
) =>
  insert(
    db,
    "lists",
    {
      ...{ id, ...part, isInbox: 1, name: "", position: "" },
      storeStatus: "COLLECTED",
    },
    "id",
  );

const insertBaseline = (
  db: SqlConnection,
  part: { workspaceId: string; projectId: string },
  { id, createdAt, ...data }: Project["baselines"][number],
) =>
  insert(db, "baselines", {
    ...{ id, ...part, createdAt: createdAt.toISOString() },
    data: JSON.stringify(data),
  });

/** Deletes the lists `where` says; what is in them is in none afterwards */
async function leaveLists(
  db: SqlConnection,
  where: string,
  params: SqlValue[],
) {
  // The database only empties the reference, not the place
  await db.run(
    `UPDATE tasks SET listId = NULL, position = NULL
     WHERE listId IN (SELECT id FROM lists WHERE ${where})`,
    params,
  );
  await db.run(`DELETE FROM lists WHERE ${where}`, params);
}

/** Its tasks stay. False if there is none */
export async function removeProject(
  db: SqlConnection,
  id: string,
): Promise<boolean> {
  await leaveLists(db, "projectId = ?", [id]);
  return (await db.run("DELETE FROM projects WHERE id = ?", [id])) > 0;
}

/** Open tasks that hold up others, by the task that waits */
export async function readBlockers(
  db: SqlConnection,
  workspaceId: string,
): Promise<Map<string, { id: string; title: string }[]>> {
  // Both still have to be in the project
  const rows = await db.all<Dependency & { title: string }>(
    `SELECT d.blockedId, d.blockerId, blocker.title
     FROM dependencies d
     JOIN tasks blocker ON blocker.id = d.blockerId
     JOIN lists there ON there.id = blocker.listId
       AND there.projectId = d.projectId
     JOIN tasks blocked ON blocked.id = d.blockedId
     JOIN lists here ON here.id = blocked.listId
       AND here.projectId = d.projectId
     WHERE d.workspaceId = ? AND blocker.archiveType IS NULL
     ORDER BY blocker.createdAt, blocker.rowid`,
    [workspaceId],
  );
  const blockers = new Map<string, { id: string; title: string }[]>();
  for (const { blockedId, blockerId, title } of rows) {
    const known = blockers.get(blockedId) ?? [];
    blockers.set(blockedId, [...known, { id: blockerId, title }]);
  }
  return blockers;
}

/** After a task went to a list, or out of all: what is elsewhere is no matter */
export function leaveDependencies(db: SqlConnection, taskId: string) {
  return db.run(
    `DELETE FROM dependencies
     WHERE (blockedId = ?1 OR blockerId = ?1) AND projectId IS NOT (
       SELECT lists.projectId FROM tasks JOIN lists ON lists.id = tasks.listId
       WHERE tasks.id = ?1)`,
    [taskId],
  );
}

/** Carries out what the core decided */
export async function applyToProject(
  db: SqlConnection,
  owner: Owner,
  change: ProjectChange,
  now: Date,
): Promise<void> {
  const { projectId } = change;
  const { workspaceId, userId } = owner;
  const part = { workspaceId, projectId };
  const updatedAt = now.toISOString();
  if (change.action === "project.create") {
    const { inboxListId, ...fields } = change.after;
    const nothing = { lists: [], milestones: [], dependencies: [] };
    const project = { ...fields, ...nothing, baselines: [], inboxListId };
    const createdAt = change.at ?? now;
    await writeProject(
      db,
      owner,
      { ...project, id: projectId, createdAt },
      now,
    );
    return;
  }
  const own = { id: projectId, workspaceId, ownerId: userId };
  if (!(await update(db, "projects", { updatedAt }, own))) {
    throw notFound("Project");
  }
  switch (change.action) {
    case "project.update":
      await update(db, "projects", given(PROJECT_FIELDS, change.after), own);
      return;
    case "project.delete":
      await removeProject(db, projectId);
      return;
    case "list.create": {
      const fields = given(LIST_FIELDS, change.after);
      const row = { id: change.listId, ...part, isInbox: 0, ...fields };
      await insert(db, "lists", row);
      return;
    }
    case "list.update": {
      const fields = given(LIST_FIELDS, change.after);
      const where = { id: change.listId, projectId, isInbox: 0 };
      if (!(await update(db, "lists", fields, where))) throw notFound("List");
      return;
    }
    case "list.delete":
      await emptyInto(db, projectId, change.listId);
      await db.run("DELETE FROM lists WHERE id = ? AND isInbox = 0", [
        change.listId,
      ]);
      return;
    case "milestone.create": {
      const fields = given(MILESTONE_FIELDS, change.after);
      const row = { id: change.milestoneId, ...part, ...fields };
      await insert(db, "milestones", row);
      return;
    }
    case "milestone.update": {
      const fields = given(MILESTONE_FIELDS, change.after);
      const where = { id: change.milestoneId, projectId };
      if (await update(db, "milestones", fields, where)) return;
      throw notFound("Milestone");
    }
    case "milestone.delete":
      await db.run("DELETE FROM milestones WHERE id = ? AND projectId = ?", [
        ...[change.milestoneId, projectId],
      ]);
      return;
    case "dependency.create": {
      const { blockedId, blockerId } = change;
      await insert(db, "dependencies", { ...part, blockedId, blockerId });
      return;
    }
    case "dependency.delete":
      await db.run(
        `DELETE FROM dependencies
         WHERE projectId = ? AND blockedId = ? AND blockerId = ?`,
        [projectId, change.blockedId, change.blockerId],
      );
      return;
    case "baseline.create":
      await insertBaseline(db, part, {
        ...change.after,
        id: change.baselineId,
      });
  }
}

/** The tasks of a list to the end of the inbox, in their order */
async function emptyInto(db: SqlConnection, projectId: string, listId: string) {
  const [inbox] = await db.all<{ id: string }>(
    "SELECT id FROM lists WHERE projectId = ? AND isInbox = 1",
    [projectId],
  );
  const inList = (id: string) =>
    db.all<{ id: string; position: string | null }>(
      "SELECT id, position FROM tasks WHERE listId = ?",
      [id],
    );
  const there = (await inList(inbox.id)).map(({ position }) => position);
  const moved = (await inList(listId)).sort(byPosition);
  const keys = keysAfter(there, moved.length);
  for (const [i, { id }] of moved.entries()) {
    await db.run("UPDATE tasks SET listId = ?, position = ? WHERE id = ?", [
      ...[inbox.id, keys[i], id],
    ]);
  }
}

/** What a change is about besides its project, for the log and the sync */
export const PART_NAMES = [
  ...["listId", "milestoneId", "baselineId", "blockedId", "blockerId"],
] as const;

/** Before and after as the log keeps them */
export function toLogged(change: ProjectChange) {
  const names = Object.fromEntries(
    PART_NAMES.flatMap((name) =>
      name in change ? [[name, change[name as keyof ProjectChange]]] : [],
    ),
  );
  const isDelete = change.action.endsWith(".delete");
  const isUpdate = change.action.endsWith(".update");
  const before = "before" in change ? change.before : {};
  const after = "after" in change ? change.after : {};
  return {
    before: isDelete || isUpdate ? { ...names, ...before } : null,
    after: isDelete ? null : { ...names, ...after },
  };
}

export const isAboutProject = (action: string) =>
  /^(project|list|milestone|dependency|baseline)\./.test(action);
