import { notFound, Slot, SlotChange, TaskSlot } from "daex-core";
import { SqlConnection, SqlValue } from "./database";

/** When tasks are to be done, as rows; see tasks/slots.ts in daex-core */

interface SlotRow {
  id: string;
  taskId: string;
  startsAt: string;
  endsAt: string;
  status: Slot["status"];
  isTaskDone: number;
}

const toSlot = ({ id, startsAt, endsAt, status }: SlotRow): Slot => ({
  ...{ id, start: new Date(startsAt), end: new Date(endsAt), status },
});

const read = (db: SqlConnection, where: string, params: SqlValue[]) =>
  db.all<SlotRow>(
    `SELECT slots.*, tasks.archiveType IS NOT NULL AS isTaskDone
     FROM slots JOIN tasks ON tasks.id = slots.taskId
     WHERE ${where} ORDER BY startsAt, slots.id`,
    params,
  );

/** In order, whatever became of the task */
export const readSlots = async (db: SqlConnection, taskId: string) =>
  (await read(db, "taskId = ?", [taskId])).map(toSlot);

/** Of all tasks that are not deleted, or of one */
export async function readTaskSlots(
  db: SqlConnection,
  { workspaceId, userId }: { workspaceId: string; userId: string },
  taskId?: string,
): Promise<TaskSlot[]> {
  const rows = await read(
    db,
    `tasks.workspaceId = ? AND tasks.ownerId = ?
       AND tasks.archiveType IS NOT 'DELETED'
       ${taskId === undefined ? "" : "AND taskId = ?"}`,
    [workspaceId, userId, ...(taskId === undefined ? [] : [taskId])],
  );
  return rows.map((row) => ({
    ...toSlot(row),
    ...{ taskId: row.taskId, isTaskDone: row.isTaskDone === 1 },
  }));
}

const insertSlot = (
  db: SqlConnection,
  workspaceId: string,
  taskId: string,
  { id, start, end, status }: Slot,
) =>
  db.run(
    `INSERT INTO slots (id, workspaceId, taskId, startsAt, endsAt, status)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      ...[id, workspaceId, taskId],
      ...[start.toISOString(), end.toISOString(), status],
    ],
  );

/** All of a task, in place of those it has */
export async function writeSlots(
  db: SqlConnection,
  workspaceId: string,
  taskId: string,
  slots: Slot[],
) {
  await db.run("DELETE FROM slots WHERE taskId = ?", [taskId]);
  for (const slot of slots) await insertSlot(db, workspaceId, taskId, slot);
}

/** Check the access to the task first */
export async function applyToSlot(
  db: SqlConnection,
  workspaceId: string,
  change: SlotChange,
) {
  const { taskId, slotId: id } = change;
  switch (change.action) {
    case "slot.create":
      await insertSlot(db, workspaceId, taskId, { id, ...change.after });
      return;
    case "slot.update": {
      const { start, end, status } = change.after;
      const count = await db.run(
        `UPDATE slots SET
           startsAt = COALESCE(?, startsAt), endsAt = COALESCE(?, endsAt),
           status = COALESCE(?, status)
         WHERE id = ? AND taskId = ?`,
        [
          ...[start?.toISOString() ?? null, end?.toISOString() ?? null],
          ...[status ?? null, id, taskId],
        ],
      );
      if (!count) throw notFound("Slot");
      return;
    }
    case "slot.delete":
      await db.run("DELETE FROM slots WHERE id = ? AND taskId = ?", [
        ...[id, taskId],
      ]);
  }
}
