import { NEW_PLANNING, Planning } from "daex-core";
import { SqlConnection } from "./database";

/** Working hours and absences: one row with everything, as JSON */

export interface PlanningOwner {
  workspaceId: string;
  userId: string;
}

export async function readPlanning(
  db: SqlConnection,
  { workspaceId, userId }: PlanningOwner,
): Promise<Planning> {
  const [row] = await db.all<{ data: string }>(
    "SELECT data FROM planning WHERE workspaceId = ? AND ownerId = ?",
    [workspaceId, userId],
  );
  return row ? JSON.parse(row.data) : NEW_PLANNING;
}

export async function writePlanning(
  db: SqlConnection,
  { workspaceId, userId }: PlanningOwner,
  planning: Planning,
): Promise<void> {
  const { workHours, bufferPercent, weekHours, absences } = planning;
  await db.run(
    `INSERT INTO planning (workspaceId, ownerId, data) VALUES (?, ?, ?)
     ON CONFLICT (workspaceId, ownerId) DO UPDATE SET data = excluded.data`,
    [
      ...[workspaceId, userId],
      JSON.stringify({ workHours, bufferPercent, weekHours, absences }),
    ],
  );
}
