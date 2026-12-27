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
    "createQuickProject",
    "startNoteTimer",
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
    expect(await gateway.handle("getProjects", { groupId: "g" })).toEqual({
      ok: true,
      data: [],
    });
  });

  it("shares nothing and files nothing into lists", async () => {
    const { gateway, ask } = await setup();
    for (const payload of [
      { notesData: [{ title: "A" }], collectionId: "c" },
      {
        notesData: [{ title: "A" }],
        accessOptions: {
          accessForOrganization: { accessorId: "o", accessorRole: "EDITOR" },
        },
      },
    ]) {
      expect(await gateway.handle("createTasks", payload)).toMatchObject({
        code: "UNAVAILABLE",
      });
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
