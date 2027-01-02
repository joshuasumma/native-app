/// <reference types="node" />
import { randomUUID } from "node:crypto";
import { parseExport } from "daex-core";
import { describe, expect, it } from "vitest";
import { BackupService, Folders } from "./BackupService";
import { LocalGateway } from "./LocalGateway";
import { migrate } from "./migrations";
import { SqliteStore } from "./SqliteStore";
import { memoryDatabase } from "./testing/nodeDatabase";

let time = new Date("2026-12-25T10:00:00.000Z");
const now = () => time;
const days = (n: number) => (time = new Date(time.getTime() + n * 86_400_000));

const emptyStore = async () => {
  const database = memoryDatabase();
  await migrate(database, { backup: async () => {} });
  return new SqliteStore(database, { workspaceId: "local", now });
};

async function setup() {
  const store = await emptyStore();
  const gateway = new LocalGateway({ store, newId: randomUUID, now });
  const files = new Map<string, string>();
  const folders: Folders & { picks: string | null; broken: boolean } = {
    picks: "folder",
    broken: false,
    keepsAccess: true,
    pick: async () => folders.picks,
    write: async (folder, name, content) => {
      if (folders.broken) throw new Error("No space");
      files.set(`${folder}/${name}`, content);
    },
  };
  const backup = new BackupService({
    store,
    folders,
    now,
    seal: async (text) => `sealed:${text}`,
  });
  const ask = async (event: string, payload?: unknown) => {
    const answer = await gateway.handle(event, payload ?? null);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data as any;
  };
  const read = (name: string) =>
    parseExport(files.get(`folder/${name}`)!.replace("sealed:", ""));
  return { store, backup, folders, files, ask, read };
}

/** One of everything a workspace can hold */
const DAY_OFF = "2027-01-04";

async function fill(ask: (e: string, p?: unknown) => Promise<any>) {
  const open = await ask("createTask", {
    noteData: {
      title: "offen",
      description: "Text",
      dueDate: "2026-12-31T00:00:00.000Z",
    },
  });
  await ask("createSubtasks", {
    id: open.id,
    data: { subtasks: [{ text: "a" }, { text: "b", isFinished: true }] },
  });
  const top = await ask("createArea", { name: "Verein", parentId: null });
  const sub = await ask("createArea", { name: "Kasse", parentId: top.id });
  await ask("createTaskAccess", {
    ...{ id: open.id, role: "PRIVATE", groupId: sub.id },
  });
  const project = await ask("createQuickProject", { name: "Umzug" });
  const { id: projectId } = project;
  const list = await ask("createCollectionInProject", { projectId });
  await ask("updateCollectionInProject", {
    projectId,
    updateCollectionData: {
      ...{ id: list.id, name: "Packen", dueDate: "2027-01-08T00:00:00.000Z" },
    },
  });
  await ask("createProjectMilestone", {
    ...{ projectId, title: "Schlüssel", date: "2027-01-08T00:00:00.000Z" },
  });
  await ask("addTaskToProject", { projectId, taskId: open.id });
  await ask("keepProjectPlan", { projectId });
  await ask("updatePlanning", {
    ...{ bufferPercent: 10, absences: [{ start: DAY_OFF, end: DAY_OFF }] },
  });
  const done = await ask("createTask", { noteData: { title: "fertig" } });
  for (const { id } of [open, done]) {
    const day = "2026-12-25T00:00:00.000Z";
    const props = { type: "taskSchedule", scheduleStart: day };
    await ask("createScheduleItemNote", { id, props });
  }
  await ask("finishTask", { id: done.id });
  const gone = await ask("createTask", { noteData: { title: "weg" } });
  await ask("deleteTask", { id: gone.id });
}

describe("export and import", () => {
  it("loses nothing", async () => {
    const { store, ask } = await setup();
    await fill(ask);
    await store.setSetting("timeZone", "Europe/Berlin");
    await store.setSetting("backup.folder", "of this device");
    const { data } = await store.exportData();
    // As it travels: through text and the schema
    const read = parseExport(JSON.stringify(data));
    expect(read).toEqual(data);
    expect(data.tasks).toHaveLength(3);
    expect(data.areas.map(({ name }) => name)).toEqual(["Verein", "Kasse"]);
    expect(data.tasks[0].areaId).toBe(data.areas[1].id);
    expect(data.projects).toMatchObject([
      { name: "Umzug", lists: [{ name: "Packen" }], baselines: [{}] },
    ]);
    expect(data.tasks[0].listId).toBe(data.projects[0].inboxListId);
    const day = "2026-12-25T00:00:00.000Z";
    expect(data.tasks.map(({ slots }) => slots)).toMatchObject([
      [{ start: day, end: day, status: "OPEN" }],
      [{ start: day, end: day, status: "OPEN" }],
      [],
    ]);
    expect(data.planning).toMatchObject({
      ...{ ownerId: "local", bufferPercent: 10 },
      absences: [{ start: DAY_OFF, end: DAY_OFF }],
    });
    // Whatever their order
    const reversed = { ...read, areas: [...read.areas].reverse() };
    await (await emptyStore()).importData(reversed);
    expect(data.settings).toEqual({ timeZone: "Europe/Berlin" });

    const other = await emptyStore();
    await other.importData(read);
    expect((await other.exportData()).data).toEqual(data);
  });

  it("fills only an empty database", async () => {
    const { store, ask } = await setup();
    await fill(ask);
    const { data } = await store.exportData();
    await expect(store.importData(data)).rejects.toThrow("empty");
  });
});

describe("BackupService", () => {
  it("saves into the picked folder and remembers when", async () => {
    const { backup, ask, read, files, folders } = await setup();
    await fill(ask);
    expect(await backup.status()).toMatchObject({
      lastAt: null,
      changed: true,
    });

    folders.picks = null;
    expect(await backup.saveToFolder()).toBe(false);
    expect(files.size).toBe(0);

    folders.picks = "folder";
    expect(await backup.saveToFolder()).toBe(true);
    const [name] = [...files.keys()];
    expect(name).toBe("folder/daex-2026-12-25_1000.daexbackup");
    expect(read(name.slice(7)).tasks).toHaveLength(3);
    expect(await backup.status()).toMatchObject({ changed: false });
  });

  it("copies changes into the chosen folder, two files in turn", async () => {
    const { backup, ask, read, files } = await setup();
    await backup.copyIfChanged();
    expect(files.size).toBe(0);

    await backup.startAutomatic();
    await ask("createTask", { noteData: { title: "1" } });
    await backup.copyIfChanged();
    expect(read("daex-auto-2.daexbackup").tasks).toHaveLength(1);

    await ask("createTask", { noteData: { title: "2" } });
    await backup.copyIfChanged();
    expect(read("daex-auto-1.daexbackup").tasks).toHaveLength(2);
    expect(files.size).toBe(2);

    await backup.stopAutomatic();
    await ask("createTask", { noteData: { title: "3" } });
    await backup.copyIfChanged();
    expect(read("daex-auto-1.daexbackup").tasks).toHaveLength(2);
  });

  it("reminds once changes are a week without a backup", async () => {
    const { backup, ask, folders } = await setup();
    await backup.startAutomatic();
    folders.broken = true;
    await ask("createTask", { noteData: { title: "1" } });
    await expect(backup.copyIfChanged()).rejects.toThrow("No space");
    days(6);
    await ask("createTask", { noteData: { title: "2" } });
    expect((await backup.status()).due).toBe(false);
    days(1);
    expect((await backup.status()).due).toBe(true);

    folders.broken = false;
    await backup.copyIfChanged();
    expect((await backup.status()).due).toBe(false);
  });

  it("does not offer the automatic copy where access is lost", async () => {
    const { backup, folders } = await setup();
    folders.keepsAccess = false;
    expect((await backup.status()).automatic).toBe("unsupported");
  });
});
