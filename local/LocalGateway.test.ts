/// <reference types="node" />
import { randomUUID } from "node:crypto";
import { PROTOCOL, ProtocolEvent } from "daex-core";
import { describe, expect, it } from "vitest";
import { LocalGateway } from "./LocalGateway";
import { migrate } from "./migrations";
import { SqliteStore } from "./SqliteStore";
import { memoryDatabase } from "./testing/nodeDatabase";

const setup = async () => {
  const database = memoryDatabase();
  await migrate(database, { backup: async () => {} });
  const store = new SqliteStore(database, { workspaceId: "local" });
  const gateway = new LocalGateway({ store, newId: randomUUID });
  const covered = new Set<string>();

  /** As over the bridge: through JSON, and held against the schema */
  const ask = async (event: ProtocolEvent, payload?: unknown) => {
    const sent = JSON.parse(JSON.stringify({ payload: payload ?? null }));
    const answer = await gateway.handle(event, sent.payload);
    if (!answer.ok) throw new Error(`${answer.code}: ${answer.message}`);
    const received = JSON.parse(JSON.stringify(answer.data));
    PROTOCOL[event].answer.parse(received);
    covered.add(event);
    return received;
  };
  return { gateway, ask, covered };
};

describe("LocalGateway", () => {
  it("answers every task event as the schemas say", async () => {
    const { ask, covered } = await setup();
    const quick = await ask("createQuickTask");
    expect(quick).toMatchObject({ title: "", ownerId: "local", urgency: 50 });

    const task = await ask("createTask", {
      noteData: { title: "Eins", dueDate: "2026-12-31T00:00:00.000Z" },
    });
    const many = await ask("createTasks", {
      notesData: [{ title: "Zwei" }, { title: "Drei", urgency: 10 }],
    });
    expect(many.map((t: any) => t.title)).toEqual(["Zwei", "Drei"]);

    const changed = await ask("updateTask", {
      id: task.id,
      data: { id: task.id, description: "Text", timeEffort: 5400 },
    });
    const waits = { waitingFor: "Anna", followUpAt: "2026-12-31" };
    const planned = { plannedWeek: "2026-12-28", remainingEffort: 1800 };
    expect(
      await ask("updateTask", {
        id: many[0].id,
        data: { id: many[0].id, kanbanStatus: "WAITING", ...waits, ...planned },
      }),
    ).toMatchObject({ ...waits, ...planned });
    const day = { start: "09:00", end: "17:00" };
    const workHours = [day, null, null, null, null, null, null];
    expect(await ask("updatePlanning", { workHours })).toMatchObject({
      ...{ workHours, bufferPercent: 20, estimateFactor: null },
    });
    expect(await ask("getPlanning")).toMatchObject({ workHours });
    expect(await ask("getWeek", { date: "2026-12-30" })).toMatchObject({
      week: "2026-12-28",
      // The calendar is not on the device
      ...{ hoursFrom: "unknown", availableMinutes: null },
      ...{ planned: [], waiting: [{ id: many[0].id, waitingFor: "Anna" }] },
    });
    // Nothing else changes
    expect(changed).toMatchObject({
      title: "Eins",
      description: "Text",
      timeEffort: 5400,
      dueDate: "2026-12-31T00:00:00.000Z",
    });

    const subtasks = await ask("createSubtasks", {
      id: task.id,
      data: { subtasks: [{ text: "A" }, { text: "B" }] },
    });
    expect(subtasks.map((s: any) => s.text)).toEqual(["A", "B"]);
    await ask("updateSubtask", {
      id: task.id,
      data: { id: subtasks[0].id, isFinished: true },
    });
    await ask("deleteSubtasks", {
      id: task.id,
      data: { ids: [subtasks[1].id] },
    });
    expect((await ask("getTask", { id: task.id })).subtasks).toMatchObject([
      { text: "A", isFinished: true },
    ]);
    expect(await ask("getTasks")).toHaveLength(4);

    await ask("finishTask", { id: task.id });
    await ask("deleteTask", { id: quick.id });
    expect(await ask("getTasks")).toHaveLength(2);
    expect(await ask("getCompletedTasks", {})).toMatchObject([
      { id: task.id, title: "Eins" },
    ]);
    expect(await ask("getDeletedTasks", { startIndex: 0 })).toMatchObject([
      { id: quick.id, archiveType: "DELETED" },
    ]);
    expect(await ask("getArchivedTask", { id: task.id })).toMatchObject({
      description: "Text",
      archiveType: "COMPLETED",
    });
    expect(await ask("restoreArchivedTask", { id: task.id })).toMatchObject({
      id: task.id,
      originalNoteId: task.id,
      title: "Eins",
    });

    const club = await ask("createArea", { name: " Verein ", parentId: null });
    expect(club).toMatchObject({ name: "Verein", parentId: null });
    const board = await ask("createArea", {
      name: "Vorstand",
      parentId: club.id,
    });
    await ask("updateArea", { id: club.id, name: "Club" });
    expect(await ask("getAreas")).toMatchObject([
      { id: club.id, name: "Club" },
      { id: board.id, parentId: club.id },
    ]);
    const role = "PRIVATE";
    const access = await ask("createTaskAccess", {
      ...{ id: task.id, role, organizationId: club.id },
    });
    expect(access).toMatchObject({ noteId: task.id, organizationId: club.id });
    expect(
      await ask("replaceTaskAccess", {
        ...{ id: task.id, role, groupId: board.id, deleteAccessId: access.id },
      }),
    ).toMatchObject({ groupId: board.id, organizationId: null });
    const accessOf = async () =>
      (await ask("getTask", { id: task.id })).NoteAccess;
    expect(await accessOf()).toMatchObject([
      { group: { name: "Vorstand", organization: { name: "Club" } } },
    ]);
    expect(
      await ask("deleteTaskAccess", { id: task.id, accessId: access.id }),
    ).toBe(access.id);
    expect(await accessOf()).toEqual([]);
    expect(await ask("deleteArea", { id: club.id })).toEqual({
      ids: [board.id, club.id],
    });

    const project = await ask("createQuickProject", { name: "Umzug" });
    const { id: projectId, inboxCollectionId: inbox } = project;
    const [one, two] = await Promise.all(
      [1, 2].map(() => ask("createCollectionInProject", { projectId })),
    );
    expect(one.positionInProject < two.positionInProject).toBe(true);
    await ask("updateColumnPositionsInProject", {
      projectId,
      updatedColumns: [{ collectionId: two.id, positionInProject: "Zz" }],
    });
    const [pack, pay, drive] = await ask("createTasks", {
      notesData: ["Packen", "Zahlen", "Fahren"].map((title) => ({ title })),
      projectId,
    });
    await ask("updateTask", {
      ...{ id: pack.id, data: { id: pack.id, timeEffort: 3600 } },
    });
    await ask("updateCollectionInProject", {
      projectId,
      updateCollectionData: { id: one.id, storeStatus: "STOREAWAY" },
    });
    // Before the others, and into the list that is hidden
    const moves = await ask("updateNotePositionsInProject", {
      projectId,
      updatedNotes: [
        { taskId: drive.id, position: "Zz", fromCollectionId: inbox },
        {
          ...{ taskId: pay.id, position: "a0", fromCollectionId: inbox },
          toCollectionId: one.id,
        },
      ],
    });
    expect(moves.data[1]).toMatchObject({ storeStatus: "STOREAWAY" });
    await ask("addTaskToProject", { taskId: task.id, projectId });
    const inProject = await ask("getProject", { projectId });
    expect(inProject.Collections.map((c: any) => c.id)).toEqual([
      ...[two.id, one.id],
    ]);
    expect(
      inProject.inboxCollection.notes.map((note: any) => note.noteId),
    ).toEqual([drive.id, pack.id, task.id]);
    await ask("removeTaskFromProject", {
      ...{ taskId: task.id, projectId, collectionId: inbox },
    });

    await ask("updateProject", {
      ...{ projectId, updateProjectData: { id: projectId, weeklyMinutes: 60 } },
    });
    const link = { projectId, blockedId: drive.id, blockerId: pack.id };
    expect(await ask("addTaskDependency", link)).toMatchObject({
      ...{ basis: "hours", chain: [pack.id, drive.id] },
    });
    const [listed] = (await ask("getTasks")).filter(
      (t: any) => t.id === drive.id,
    );
    expect(listed.blockedBy).toEqual([{ id: pack.id, title: "Packen" }]);
    await ask("keepProjectPlan", { projectId });
    await expect(ask("keepProjectPlan", { projectId })).rejects.toThrow("why");
    const finished = await ask("finishTask", { id: pack.id });
    expect(finished.archivedTask.collections).toEqual([inbox]);
    expect(await ask("getProjectPlan", { projectId })).toMatchObject({
      ...{ openCount: 2, doneCount: 1, sinceBaseline: { tasksAdded: 0 } },
    });
    await ask("removeTaskDependency", link);

    const date = "2027-01-08T00:00:00.000Z";
    const { milestone } = await ask("createProjectMilestone", {
      ...{ projectId, title: "Schlüssel", date },
    });
    const about = { projectId, id: milestone.id };
    await ask("updateProjectMilestone", { ...about, status: "FINISHED" });
    await ask("deleteProjectMilestone", about);
    await ask("deleteCollectionInProject", {
      ...{ projectId, collectionId: one.id },
    });
    const status = "completed";
    expect(await ask("updateProjectStatus", { projectId, status })).toEqual({
      ...{ projectId, completedAt: expect.any(String), cancelledAt: null },
    });
    expect(await ask("getProjects")).toMatchObject([
      { finishedNotes: 1, unfinishedNotes: 2, milestones: [] },
    ]);

    const made = await ask("convertTaskToProject", { id: task.id });
    expect(await ask("getProject", { projectId: made.id })).toMatchObject({
      ...{ name: "Eins", description: "Text" },
      // Its subtask was done
      ...{ finishedNotes: 1, unfinishedNotes: 1 },
    });
    expect(await ask("deleteProject", { projectId })).toBe(projectId);
    expect(await ask("getProjects")).toHaveLength(1);
    // The plan for the day, as the interface sends it
    const today = "2027-01-02T00:00:00.000Z";
    const { id } = await ask("createQuickTask");
    const props = {
      ...{ type: "taskSchedule", title: "", noteId: id, timeZone: "" },
      ...{ scheduleStart: today, scheduleEnd: today },
    };
    const slot = await ask("createScheduleItemNote", { id, props });
    expect(slot).toMatchObject({
      noteId: id,
      scheduleEnd: today,
      recurrence: [],
    });
    // Twice is once
    await ask("createScheduleItemNote", { id, props });
    expect(await ask("getScheduleItems")).toEqual([slot]);
    const calendarItemId = slot.id;
    await ask("updateScheduleItem", {
      calendarItemId,
      props: { id: slot.id, status: "DISCARDED" },
    });
    const withTime = { ...slot, scheduleEnd: "2027-01-02T01:00:00.000Z" };
    expect(
      await ask("updateScheduleItemNote", { id, props: withTime }),
    ).toEqual(withTime);
    await ask("finishTask", { id });
    expect(await ask("getScheduleItems")).toMatchObject([
      { id: slot.id, noteId: null, archivedNoteId: id },
    ]);
    const back = await ask("restoreArchivedTask", { id });
    expect(back.NoteScheduling).toEqual([withTime]);
    expect((await ask("getTask", { id })).NoteScheduling).toEqual([withTime]);
    await ask("deleteScheduleItem", { calendarItemId, props: { id: slot.id } });
    const again = await ask("createScheduleItemNote", { id, props });
    await ask("deleteScheduleItemNote", { id, props: again });
    expect(await ask("getScheduleItems")).toEqual([]);
    expect([...covered].sort()).toEqual(Object.keys(PROTOCOL).sort());
  });

  it.each([
    ["unknown fields", "updateTask", { id: "a", data: { id: "a", x: 1 } }],
    ["another id inside", "updateTask", { id: "a", data: { id: "b" } }],
    ["SQL as a field", "createTask", { noteData: { "title = 1; --": "" } }],
    ["a missing payload", "finishTask", null],
    ["a wrong type", "getTask", { id: 7 }],
    ["a payload where none belongs", "getTasks", { id: "a" }],
  ])("refuses %s", async (_, event, payload) => {
    const { gateway } = await setup();
    expect(await gateway.handle(event, payload)).toMatchObject({
      ok: false,
      code: "INVALID",
    });
  });

  it.each([
    "toString",
    "__proto__",
    "constructor",
    "createTaskAccessInvitation",
    "startNoteTimer",
    // An appointment
    "createScheduleItem",
    undefined,
    7,
  ])("does not carry out %s", async (event) => {
    const { gateway } = await setup();
    expect(await gateway.handle(event, {})).toMatchObject({
      ok: false,
      code: "UNAVAILABLE",
    });
  });

  it("shows nothing of what is not on the device", async () => {
    const { gateway } = await setup();
    expect(await gateway.handle("getProjectTasks", { projectId: "p" })).toEqual(
      {
        ok: true,
        data: [],
      },
    );
  });

  it("shares nothing and files nothing into unknown lists", async () => {
    const { gateway, ask } = await setup();
    const notesData = [{ title: "A" }];
    const accessOptions = {
      accessForOrganization: { accessorId: "o", accessorRole: "EDITOR" },
    };
    for (const [more, code] of [
      [{ collectionId: "c" }, "NOT_FOUND"],
      [{ projectId: "p" }, "NOT_FOUND"],
      [{ accessOptions }, "UNAVAILABLE"],
    ] as const) {
      expect(
        await gateway.handle("createTasks", { notesData, ...more }),
      ).toMatchObject({ code });
    }
    expect(await ask("getTasks")).toEqual([]);
  });

  it("puts new tasks into an area, and takes them out with it", async () => {
    const { ask, gateway } = await setup();
    const { id } = await ask("createArea", { name: "Haus", parentId: null });
    const accessOptions = {
      accessForOrganization: { accessorId: id, accessorRole: "PRIVATE" },
    };
    const one = await ask("createTask", { accessOptions });
    const [two] = await ask("createTasks", {
      notesData: [{ title: "Zwei" }],
      accessOptions,
    });
    for (const task of [one, two]) {
      expect(task.NoteAccess).toMatchObject([
        { accessRole: "PRIVATE", organizationId: id, userId: null },
      ]);
    }
    await ask("deleteArea", { id });
    const tasks = await ask("getTasks");
    expect(tasks.map((task: any) => task.NoteAccess)).toEqual([[], []]);
    // It is gone
    expect(await gateway.handle("createTask", { accessOptions })).toMatchObject(
      { code: "NOT_FOUND" },
    );
    expect(await ask("getTasks")).toHaveLength(2);
  });

  it("shares no task", async () => {
    const { ask, gateway } = await setup();
    const { id } = await ask("createTask", {});
    for (const access of [
      { role: "EDITOR", organizationId: "o" },
      { role: "PRIVATE", userId: "u" },
      { role: "PRIVATE" },
    ]) {
      expect(
        await gateway.handle("createTaskAccess", { id, ...access }),
      ).toMatchObject({ code: "UNAVAILABLE" });
    }
  });

  it("says when there is no such task", async () => {
    const { gateway } = await setup();
    for (const event of ["getTask", "finishTask", "getArchivedTask"]) {
      expect(await gateway.handle(event, { id: "none" })).toMatchObject({
        code: "NOT_FOUND",
      });
    }
  });
});
