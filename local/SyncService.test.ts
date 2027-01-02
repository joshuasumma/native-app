/// <reference types="node" />
import { randomUUID } from "node:crypto";
import {
  createList,
  createTasks,
  deleteProject,
  finishTask,
  NEW_PLANNING,
  parseExport,
  parseSyncAnswer,
  Planning,
  SYNC_VERSION,
  updatePlanning,
  updateProject,
  updateSlot,
  updateTask,
} from "daex-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackupService } from "./BackupService";
import { LOCAL_USER_ID, LocalGateway } from "./LocalGateway";
import { migrate } from "./migrations";
import { SqliteStore } from "./SqliteStore";
import { serverAddress, SyncService } from "./SyncService";
import { SyncStore } from "./SyncStore";
import { memoryDatabase } from "./testing/nodeDatabase";
import { TestServer } from "./testing/syncServer";

const URL = "https://daex.example.org";
const now = () => new Date();
const days = (n: number) => vi.setSystemTime(Date.now() + n * 86_400_000);

let server: TestServer;

/** One phone, as session.ts puts it together */
async function phone({ withSignal = false } = {}) {
  const database = memoryDatabase();
  await migrate(database, { backup: async () => {} });
  const options = { workspaceId: "local", now };
  const store = new SqliteStore(database, options);
  const adopted: string[][] = [];
  const syncStore = new SyncStore(database, {
    ...options,
    userId: LOCAL_USER_ID,
    newId: randomUUID,
  });
  const sync = new SyncService({
    store: syncStore,
    fetch: (url, init) => server.fetch(url, init),
    now,
    ...(withSignal && { openSignal: server.openSignal }),
    onAdopted: ({ taskIds }) => adopted.push(taskIds),
  });
  const gateway = new LocalGateway({
    store,
    newId: randomUUID,
    now,
    onCommit: () => sync.syncSoon(),
  });
  const ask = async (event: string, payload?: unknown) => {
    const answer = await gateway.handle(event, payload ?? null);
    if (!answer.ok) throw new Error(`${event}: ${answer.message}`);
    return answer.data as any;
  };
  return {
    ...{ database, store, syncStore, sync, ask, adopted },
    connect: async () => {
      await sync.prepare(URL, server.code, "Handy");
      await sync.accept();
    },
    create: async (title: string): Promise<string> =>
      (await ask("createTask", { noteData: { title } })).id,
    rename: (id: string, title: string) =>
      ask("updateTask", { id, data: { id, title } }),
    titles: async () =>
      (await ask("getTasks")).map((t: any) => t.title).sort() as string[],
    log: () =>
      database.use((db) =>
        db.all<{ action: string; after: string | null; sent: number }>(
          "SELECT * FROM changes ORDER BY seq",
        ),
      ),
  };
}

const open = (server: TestServer, id: string) => ({
  ...server.task(id),
  role: "OWNER" as const,
});

/** As the interface plans a task for a day */
const planned = (day: string) => ({
  ...{ type: "taskSchedule", title: "", timeZone: "" },
  ...{ scheduleStart: day, scheduleEnd: day },
});

const phones: Awaited<ReturnType<typeof phone>>[] = [];
const newPhone = async (options?: Parameters<typeof phone>[0]) => {
  const made = await phone(options);
  phones.push(made);
  return made;
};

beforeEach(() => {
  vi.useFakeTimers({
    now: new Date("2026-12-28T10:00:00.000Z"),
    toFake: ["Date", "setTimeout", "clearTimeout"],
  });
  server = new TestServer(now);
});

afterEach(() => {
  phones.splice(0).forEach(({ sync }) => sync.stop());
  vi.useRealTimers();
});

describe("SyncService", () => {
  it("does nothing without a server", async () => {
    const { sync, create } = await newPhone();
    await create("A");
    await sync.syncNow();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(server.requests).toEqual([]);
    expect(await sync.status()).toMatchObject({ server: null, waiting: 1 });
  });

  it("brings both sides together when connecting", async () => {
    const { create, ask, connect, sync, titles } = await newPhone();
    const id = await create("Vom Handy");
    await ask("createSubtasks", { id, data: { subtasks: [{ text: "S" }] } });
    const done = await create("Erledigt");
    await ask("finishTask", { id: done });
    server.change(createTasks([{ title: "Vom Server" }], () => "s1"));

    await connect();
    expect(await titles()).toEqual(["Vom Handy", "Vom Server"]);
    expect(server.task(id).subtasks).toMatchObject([{ text: "S" }]);
    expect(server.task(done).archive?.type).toBe("COMPLETED");
    expect(await sync.status()).toMatchObject({
      ...{ server: URL, email: "ich@example.org", waiting: 0, rejected: 0 },
      ...{ problem: null, running: false, lastAt: now() },
    });
  });

  it("sends a change after a moment, and looks every minute", async () => {
    const { create, connect, titles, adopted } = await newPhone();
    await connect();
    const id = await create("A");
    expect(server.tasks.has(id)).toBe(false);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(server.task(id).fields.title).toBe("A");
    // Its own change is no news
    expect(adopted).toEqual([]);

    server.change(updateTask(open(server, id), { title: "B" }));
    await vi.advanceTimersByTimeAsync(60_100);
    expect(await titles()).toEqual(["B"]);
    expect(adopted).toEqual([[id]]);
  });

  // Until the server takes areas (requirements/bereiche-app.md, step 3)
  it("carries nothing out twice when the answer is lost", async () => {
    const { create, connect, sync } = await newPhone();
    await connect();
    const id = await create("A");
    server.failNext = "after";
    await sync.syncNow();
    expect(await sync.status()).toMatchObject({
      problem: "OFFLINE",
      waiting: 1,
    });
    const { carriedOut } = server;
    server.change(updateTask(open(server, id), { title: "Danach" }));
    await sync.syncNow();
    expect(server.carriedOut).toBe(carriedOut);
    expect(server.task(id).fields.title).toBe("Danach");
    expect(await sync.status()).toMatchObject({ problem: null, waiting: 0 });
  });

  it("keeps what is done while the server answers", async () => {
    const phone = await newPhone();
    const { create, rename, connect, sync, titles, adopted } = phone;
    await connect();
    const id = await create("A");
    server.meanwhile = () => rename(id, "Inzwischen");
    await sync.syncNow();
    expect(await titles()).toEqual(["Inzwischen"]);
    // Not even for a moment did it look like before
    expect(adopted).toEqual([]);
    // The change asked for another round itself
    expect(server.task(id).fields.title).toBe("Inzwischen");
  });

  it("waits longer after each failure, and not for a new network", async () => {
    const { connect, sync, create } = await newPhone();
    await connect();
    await create("A");
    const count = () => server.requests.length;
    const start = count();
    const failFor = async (ms: number) => {
      server.failNext = 503;
      await vi.advanceTimersByTimeAsync(ms);
      return count() - start;
    };
    expect(await failFor(2_100)).toBe(1);
    expect(await sync.status()).toMatchObject({ problem: "FAILED" });
    sync.syncSoon();
    expect(await failFor(59_000)).toBe(1);
    expect(await failFor(1_100)).toBe(2);
    expect(await failFor(119_000)).toBe(2);
    expect(await failFor(1_100)).toBe(3);
    server.failNext = null;
    await sync.syncNow();
    expect(await sync.status()).toMatchObject({ problem: null, waiting: 0 });
  });

  it("stops when the device was removed, and keeps the tasks", async () => {
    const { connect, sync, create, titles } = await newPhone();
    await connect();
    await create("A");
    server.tokens.clear();
    await sync.syncNow();
    expect(await sync.status()).toMatchObject({
      problem: "REMOVED",
      waiting: 1,
    });
    const { length } = server.requests;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(server.requests).toHaveLength(length);
    expect(await titles()).toEqual(["A"]);

    // Connected again, it goes on where it stopped
    await connect();
    expect(server.open).toHaveLength(1);
    expect(await sync.status()).toMatchObject({ problem: null, waiting: 0 });
  });

  it("takes nothing over once locked or disconnected", async () => {
    const { connect, sync, titles } = await newPhone();
    await connect();
    server.change(createTasks([{ title: "Neu" }], () => "s1"));
    server.meanwhile = () => sync.disconnect();
    await sync.syncNow();
    expect(await titles()).toEqual([]);
    expect(await sync.status()).toMatchObject({ server: null, problem: null });

    await connect();
    server.change(createTasks([{ title: "Neuer" }], () => "s2"));
    server.meanwhile = async () => sync.stop();
    await sync.syncNow();
    expect(await titles()).toEqual(["Neu"]);
    const { length } = server.requests;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(server.requests).toHaveLength(length);
  });

  it("refuses an answer for a connection that has ended", async () => {
    const { connect, sync, syncStore } = await newPhone();
    await connect();
    const { token } = (await syncStore.nextBatch())!;
    await sync.disconnect();
    const answer = {
      version: SYNC_VERSION as typeof SYNC_VERSION,
      results: [],
      states: [],
      areas: [],
      projects: [],
      planning: NEW_PLANNING,
      more: false,
    };
    await expect(
      syncStore.adopt(token, { ...answer, cursor: "9" }),
    ).rejects.toThrow("Not connected");
  });

  it("shows what connecting would do, and does nothing yet", async () => {
    const { create, sync, titles, ask, store } = await newPhone();
    const kept = await create("Beide");
    const deleted = await create("Dort gelöscht");
    await create("Nur hier");
    await ask("finishTask", { id: await create("Nur hier, erledigt") });
    for (const [title, id] of [
      ["Beide", kept],
      ["x", deleted],
      ["Nur dort", "s1"],
    ]) {
      server.change(createTasks([{ title }], () => id));
    }
    server.remove(deleted);
    const before = await store.exportData();
    const { requests } = server;
    const prepare = () => sync.prepare(URL, server.code, "Handy");
    expect(await prepare()).toEqual({
      ...{ toServer: 2, toDevice: 1, toDelete: 1, isOther: false },
      areas: { toServer: 0, toDevice: 0, toDelete: 0 },
      projects: { toServer: 0, toDevice: 0, toDelete: 0 },
      ...{ server: URL, email: "ich@example.org" },
    });
    expect(requests.at(-1)!.message.operations).toEqual([]);
    expect(await store.exportData()).toEqual(before);
    expect(await sync.status()).toMatchObject({ server: null });

    await sync.decline();
    expect(server.tokens.size).toBe(0);
    await expect(sync.accept()).rejects.toThrow("FAILED");

    // Trying again leaves no device behind either
    await prepare();
    await prepare();
    expect(server.tokens.size).toBe(1);
    await sync.accept();
    expect(await titles()).toEqual(["Beide", "Nur dort", "Nur hier"]);
  });

  it("survives being closed at any moment while connecting", async () => {
    const { sync } = await newPhone();
    const early = sync.prepare(URL, server.code, "Handy");
    await sync.decline();
    await expect(early).rejects.toThrow("FAILED");
    expect(server.tokens.size).toBe(0);

    await sync.prepare(URL, server.code, "Handy");
    const accepted = sync.accept();
    await sync.decline();
    await accepted;
    expect(server.tokens.size).toBe(1);
    expect(await sync.status()).toMatchObject({ server: URL, problem: null });
  });

  it("warns that another account gets copies", async () => {
    const { create, sync, connect } = await newPhone();
    await create("A");
    await connect();
    await sync.disconnect();
    expect(server.tokens.size).toBe(0);
    server.accountId = "account-2";
    expect(await sync.prepare(URL, server.code, "Handy")).toMatchObject({
      toServer: 1,
      isOther: true,
    });
  });

  it("lists what was refused until the user has seen it", async () => {
    const { connect, sync, create, rename, log } = await newPhone();
    const mine = await create("Fremd belegt");
    server.foreign.add(mine);
    await connect();
    const id = await create("A");
    await sync.syncNow();
    server.remove(id);
    await rename(id, "Verlorener Text");
    await sync.syncNow();
    expect(await sync.listRejected()).toMatchObject([
      { title: null, reason: "GONE", text: "Verlorener Text" },
      { title: "Fremd belegt", reason: "FORBIDDEN", isOnlyHere: true },
    ]);
    await sync.dismissRejected();
    expect(await sync.listRejected()).toMatchObject([{ isOnlyHere: true }]);
    expect(JSON.stringify(await log())).not.toContain("Verlorener Text");
  });

  it("tells about what the server refuses, and shows its state", async () => {
    const { connect, sync, create, rename, titles, log } = await newPhone();
    await connect();
    const id = await create("A");
    await sync.syncNow();
    server.remove(id);
    await rename(id, "Verlorener Text");
    await sync.syncNow();
    expect(await titles()).toEqual([]);
    expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 1 });
    const [created, renamed] = await log();
    // The text stays until the user has seen it, the rest is forgotten
    expect(renamed.after).toContain("Verlorener Text");
    expect(created).toMatchObject({ after: null, sent: 1 });
  });

  it("sends a task again that the server has lost", async () => {
    const { connect, sync, create, rename, ask, titles } = await newPhone();
    await connect();
    const id = await create("A");
    await ask("createSubtasks", { id, data: { subtasks: [{ text: "S" }] } });
    await sync.syncNow();
    // An older backup was restored there
    server.tasks.delete(id);
    await rename(id, "B");
    await sync.syncNow();
    await sync.syncNow();
    expect(await titles()).toEqual(["B"]);
    expect(server.task(id)).toMatchObject({
      fields: { title: "B" },
      subtasks: [{ text: "S" }],
    });
    expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 0 });
  });

  it("does not delete a task that belongs to somebody else there", async () => {
    const { connect, sync, create, rename, titles } = await newPhone();
    const id = await create("Meine");
    server.foreign.add(id);
    await connect();
    await rename(id, "Immer noch meine");
    await sync.syncNow();
    expect(await titles()).toEqual(["Immer noch meine"]);
    expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 2 });
  });

  it("shows the same day on both sides", async () => {
    const { connect, sync, create, ask, adopted } = await newPhone();
    const id = await create("A");
    const day = "2026-12-28T00:00:00.000Z";
    await ask("createScheduleItemNote", { id, props: planned(day) });
    await connect();
    const [slot] = server.task(id).slots;
    expect(slot).toMatchObject({ start: new Date(day), status: "OPEN" });

    // Done for today in the browser
    const there = { ...open(server, id) };
    server.change(updateSlot(there, slot.id, { status: "FINISHED" }));
    adopted.length = 0;
    await sync.syncNow();
    expect(adopted).toEqual([[id]]);
    const [here] = await ask("getScheduleItems");
    expect(here).toMatchObject({ id: slot.id, status: "FINISHED" });

    const next = "2026-12-29T00:00:00.000Z";
    const moved = { ...here, scheduleStart: next, scheduleEnd: next };
    await ask("updateScheduleItem", { calendarItemId: slot.id, props: moved });
    await ask("finishTask", { id });
    await sync.syncNow();
    expect(server.task(id).slots).toEqual([
      {
        ...{ id: slot.id, status: "FINISHED" },
        ...{ start: new Date(next), end: new Date(next) },
      },
    ]);
    await ask("restoreArchivedTask", { id });
    await ask("deleteScheduleItemNote", { id, props: { id: slot.id } });
    await sync.syncNow();
    expect(server.task(id).slots).toEqual([]);
    expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 0 });
  });

  it("gives another account copies, and the old one keeps its own", async () => {
    const { connect, sync, create, ask, titles } = await newPhone();
    const id = await create("A");
    await ask("createSubtasks", { id, data: { subtasks: [{ text: "S" }] } });
    const day = "2026-12-28T00:00:00.000Z";
    await ask("createScheduleItemNote", { id, props: planned(day) });
    server.change(createTasks([{ title: "Vom alten Konto" }], () => "s1"));
    server.change(finishTask(open(server, "s1")));
    await connect();
    await sync.disconnect();

    const old = server;
    server = new TestServer(now);
    server.accountId = "account-2";
    // Both accounts are on the same server, which knows the ids already
    [...old.tasks.keys()].forEach((taken) => server.foreign.add(taken));
    await connect();
    expect(await titles()).toEqual(["A"]);
    expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 0 });
    expect(server.open.map((t) => t.fields.title).sort()).toEqual([
      "A",
      "Vom alten Konto",
    ]);
    const copy = server.open.find((t) => t.fields.title === "A")!;
    expect(copy).toMatchObject({ subtasks: [{ text: "S" }], archive: null });
    expect(old.task(id).fields.title).toBe("A");
    expect(copy.slots).toMatchObject([{ start: new Date(day) }]);
    expect(copy.slots[0].id).not.toBe(old.task(id).slots[0].id);
  });

  it("does not bring back what was deleted, from an old backup", async () => {
    const first = await newPhone();
    const id = await first.create("Gelöscht");
    await first.create("Geblieben");
    await first.connect();
    await first.create("Noch nicht gesendet");
    const { data } = await first.store.exportData();
    await first.ask("deleteTask", { id });
    await first.sync.syncNow();
    server.remove(id);

    const text = JSON.stringify(data);
    expect(text).not.toContain("token-1");
    expect(text).not.toContain("ich@example.org");
    const second = await newPhone();
    await second.store.importData(parseExport(text));
    expect(await second.sync.status()).toMatchObject({ server: null });
    expect(await second.titles()).toHaveLength(3);
    await second.connect();
    expect(await second.titles()).toEqual(["Geblieben", "Noch nicht gesendet"]);
    expect(server.open).toHaveLength(2);
    expect(await second.sync.status()).toMatchObject({ rejected: 0 });
  });

  it("empties the trash only after telling the server", async () => {
    const { connect, sync, create, ask, store, log } = await newPhone();
    await connect();
    const id = await create("Müll");
    await sync.syncNow();
    await ask("deleteTask", { id });
    days(31);
    await store.purgeTrash();
    expect(await sync.status()).toMatchObject({ waiting: 1 });
    await sync.syncNow();
    expect(server.task(id).archive?.type).toBe("DELETED");
    await store.purgeTrash();
    expect(await log()).toMatchObject([
      { action: "task.create", after: null, sent: 1 },
      { action: "task.delete", after: null, sent: 1 },
    ]);
  });

  it("sends nothing about a trash emptied before connecting", async () => {
    const { connect, sync, create, ask, store } = await newPhone();
    const id = await create("Müll");
    await ask("deleteTask", { id });
    days(31);
    await store.purgeTrash();
    await connect();
    expect(server.tasks.size).toBe(0);
    expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 0 });
  });

  it("has a new backup made after taking something over", async () => {
    const { connect, store, sync } = await newPhone();
    await connect();
    const backup = new BackupService({
      store,
      now,
      seal: async (text) => text,
      folders: {
        keepsAccess: true,
        pick: async () => "f",
        write: async () => {},
      },
    });
    await backup.saveToFolder();
    expect((await backup.status()).changed).toBe(false);
    vi.setSystemTime(Date.now() + 1000);
    server.change(createTasks([{ title: "Neu" }], () => "s1"));
    await sync.syncNow();
    expect((await backup.status()).changed).toBe(true);
    vi.setSystemTime(Date.now() + 1000);
    await backup.saveToFolder();
    expect((await backup.status()).changed).toBe(false);
  });

  it("sends a long log in parts, by number and by size", async () => {
    const { connect, create, ask, rename, sync } = await newPhone();
    const id = await create("A");
    for (let i = 0; i < 250; i++) await rename(id, `A${i}`);
    for (const letter of ["x", "y", "z"]) {
      const description = letter.repeat(400_000);
      await ask("updateTask", { id, data: { id, description } });
    }
    await connect();
    const sizes = server.requests
      .slice(2)
      .map(({ message }) => JSON.stringify(message).length);
    expect(sizes.length).toBeGreaterThan(2);
    expect(Math.max(...sizes)).toBeLessThan(1_500_000);
    expect(server.task(id).fields).toMatchObject({ title: "A249" });
    expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 0 });
  });

  it("refuses wrong codes, addresses and other websites", async () => {
    const { sync } = await newPhone();
    const connectTo = (address: string, code = server.code) =>
      sync.prepare(address, code, "Handy");
    await expect(connectTo(URL, "falsch")).rejects.toMatchObject({
      problem: "CODE",
    });
    await expect(connectTo("http://daex.example.org")).rejects.toMatchObject({
      problem: "ADDRESS",
    });
    for (const [answer, problem] of [
      ["before", "OFFLINE"],
      [200, "FAILED"],
      [404, "ADDRESS"],
      [429, "TOO_OFTEN"],
    ] as const) {
      server.failNext = answer;
      await expect(connectTo(URL)).rejects.toMatchObject({ problem });
    }
    expect(await sync.status()).toMatchObject({ server: null });
  });

  it("tells where to create an account, if the server lets one", async () => {
    const { sync } = await newPhone();
    expect(await sync.registerPage(" DAEX.example.org/ ")).toBe(
      `${URL}/register`,
    );
    // Nothing about this device
    expect(server.requests).toEqual([
      { url: `${URL}/config.js`, token: undefined, message: null },
    ]);
    server.registration = false;
    await expect(sync.registerPage(URL)).rejects.toMatchObject({
      problem: "CLOSED",
    });
    for (const [answer, problem] of [
      ["before", "OFFLINE"],
      [200, "ADDRESS"],
      [404, "ADDRESS"],
      [502, "FAILED"],
    ] as const) {
      server.failNext = answer;
      await expect(sync.registerPage(URL)).rejects.toMatchObject({ problem });
    }
    await expect(sync.registerPage("http://x.org")).rejects.toMatchObject({
      problem: "ADDRESS",
    });
    expect(await sync.status()).toMatchObject({ server: null });
  });

  describe("with the signal", () => {
    const settle = () => vi.advanceTimersByTimeAsync(0);
    const listening = () => newPhone({ withSignal: true });

    it("fetches at once what was done elsewhere", async () => {
      const { create, connect, titles } = await listening();
      const id = await create("Alt");
      await connect();
      server.change([updateTask(open(server, id), { title: "Neu" })].flat());
      await settle();
      expect(await titles()).toEqual(["Neu"]);
    });

    it("does not ask because of its own changes", async () => {
      const { create, connect, rename, sync } = await listening();
      const id = await create("A");
      await connect();
      await rename(id, "B");
      const before = server.requests.length;
      await sync.syncNow();
      await settle();
      expect(server.task(id).fields.title).toBe("B");
      expect(server.requests.length).toBe(before + 1);
    });

    it("asks once more when told while it is running", async () => {
      const { create, connect, titles, sync } = await listening();
      const id = await create("Alt");
      await connect();
      // The answer is on its way already
      server.meanwhile = async () => {
        server.change([updateTask(open(server, id), { title: "Neu" })].flat());
      };
      await sync.syncNow();
      expect(await titles()).toEqual(["Neu"]);
    });

    it("opens it again with the next sync, not by itself", async () => {
      const { create, connect, titles } = await listening();
      const id = await create("Alt");
      await connect();
      const asked = server.requests.length;
      server.endSignals();
      server.change([updateTask(open(server, id), { title: "Neu" })].flat());
      await vi.advanceTimersByTimeAsync(59_000);
      expect(server.signals.size).toBe(0);
      expect(server.requests.length).toBe(asked);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(server.signals.size).toBe(1);
      expect(await titles()).toEqual(["Neu"]);
    });

    it("learns at once that the device was removed", async () => {
      const { connect, sync } = await listening();
      await connect();
      const [token] = server.tokens;
      server.tokens.delete(token);
      server.endSignals(token);
      await settle();
      expect(await sync.status()).toMatchObject({ problem: "REMOVED" });
      expect(server.signals.size).toBe(0);
    });

    it("does not hurry a server that fails", async () => {
      const { create, connect, sync } = await listening();
      const id = await create("Alt");
      await connect();
      server.failNext = 500;
      await sync.syncNow();
      const asked = server.requests.length;
      server.change([updateTask(open(server, id), { title: "Neu" })].flat());
      await settle();
      expect(server.requests.length).toBe(asked);
    });

    it("closes it when locked, disconnected or never connected", async () => {
      const [locked, left, never] = [
        await listening(),
        await listening(),
        await listening(),
      ];
      await never.sync.syncNow();
      expect(server.signals.size).toBe(0);
      await locked.connect();
      await left.connect();
      expect(server.signals.size).toBe(2);
      locked.sync.stop();
      await left.sync.disconnect();
      expect(server.signals.size).toBe(0);
    });
  });

  describe("areas", () => {
    /** Club > Board on the phone, with a task in Board */
    const withAreas = async (isConnected = true) => {
      const made = await newPhone();
      const { ask } = made;
      const add = async (name: string, parentId: string | null = null) =>
        (await ask("createArea", { name, parentId })).id as string;
      const club = await add("Verein");
      const board = await add("Vorstand", club);
      const id = await made.create("A");
      await ask("createTaskAccess", { id, role: "PRIVATE", groupId: board });
      if (isConnected) await made.connect();
      const areaOf = async (taskId: string) => {
        const task = (await ask("getTasks")).find((t: any) => t.id === taskId);
        const [access] = task.NoteAccess;
        return access ? (access.groupId ?? access.organizationId) : null;
      };
      const names = async () =>
        (await ask("getAreas")).map((a: any) => a.name).sort() as string[];
      return { ...made, add, club, board, id, areaOf, names };
    };
    const area = (id: string, name: string, more = {}) => ({
      ...{ id, name, parentId: null, isShared: false, namedAt: now() },
      ...more,
    });

    it("go to the server with their tasks, and come from there", async () => {
      const { sync, club, board, id, names, areaOf } = await withAreas();
      expect(server.areas).toMatchObject([
        { id: club, name: "Verein", parentId: null },
        { id: board, name: "Vorstand", parentId: club },
      ]);
      expect(server.task(id).fields.areaId).toBe(board);
      expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 0 });

      // One comes before the one it belongs to
      server.areas = [
        area("low", "Kasse", { parentId: "top" }),
        area("top", "Arbeit"),
        ...server.areas,
      ];
      server.editArea(club, { name: "Club", namedAt: now() });
      server.change(updateTask(open(server, id), { areaId: "low" }));
      server.change(createTasks([{ title: "C", areaId: "top" }], () => "c"));
      await sync.syncNow();
      expect(await names()).toEqual(["Arbeit", "Club", "Kasse", "Vorstand"]);
      expect([await areaOf(id), await areaOf("c")]).toEqual(["low", "top"]);
    });

    it("are told about, and not without a change", async () => {
      const seen: boolean[] = [];
      const { syncStore, club } = await withAreas();
      const adopt = async () => {
        const batch = (await syncStore.nextBatch())!;
        const response = await server.fetch(`${URL}/api/sync`, {
          method: "POST",
          headers: { Authorization: `Bearer ${batch.token}` },
          body: JSON.stringify({
            ...{ version: SYNC_VERSION, now: now(), cursor: batch.cursor },
            operations: batch.operations,
          }),
          signal: new AbortController().signal,
        });
        const answer = parseSyncAnswer(JSON.parse(await response.text()));
        seen.push((await syncStore.adopt(batch.token, answer)).areas);
      };
      await adopt();
      server.editArea(club, { name: "Club" });
      await adopt();
      await adopt();
      expect(seen).toEqual([false, true, false]);
    });

    it("keep what is still to be sent", async () => {
      const { ask, add, sync, club, board, id, names } = await withAreas();
      server.failNext = "before";
      await ask("updateArea", { id: club, name: "Verein 2" });
      const below = await add("Fest", board);
      await sync.syncNow();
      server.editArea(board, { name: "Leitung" });
      server.meanwhile = async () => {
        await ask("updateArea", { id: below, name: "Sommerfest" });
      };
      await sync.syncNow();
      expect(await names()).toEqual(["Leitung", "Sommerfest", "Verein 2"]);
      await sync.syncNow();
      expect(server.areas.map((a) => a.name).sort()).toEqual(await names());
      expect(server.task(id).fields.areaId).toBe(board);
    });

    it("leave their tasks behind when deleted on either side", async () => {
      const { ask, add, sync, club, id, names, areaOf } = await withAreas();
      const home = await add("Zuhause");
      const other = await ask("createTask", { noteData: { title: "B" } });
      await ask("createTaskAccess", {
        ...{ id: other.id, role: "PRIVATE", organizationId: home },
      });
      await ask("deleteArea", { id: club });
      await sync.syncNow();
      expect(server.areas.map((a) => a.id)).toEqual([home]);
      expect(server.task(id).fields.areaId).toBeNull();
      server.changeAreas([
        { action: "area.delete", areaId: home, before: { name: "Zuhause" } },
      ]);
      await sync.syncNow();
      expect(await names()).toEqual([]);
      expect([await areaOf(id), await areaOf(other.id)]).toEqual([null, null]);
    });

    it("can be used but not changed while shared", async () => {
      const { ask, sync, club, board, id, areaOf } = await withAreas();
      server.editArea(board, { isShared: true });
      await sync.syncNow();
      expect(
        (await ask("getAreas")).map((a: any) => [a.id, a.isShared]),
      ).toEqual(
        expect.arrayContaining([
          [club, false],
          [board, true],
        ]),
      );
      for (const [event, payload] of [
        ["updateArea", { id: board, name: "X" }],
        ["createArea", { name: "X", parentId: board }],
        ["deleteArea", { id: board }],
        // Would delete the one below as well
        ["deleteArea", { id: club }],
      ] as const) {
        await expect(ask(event, payload)).rejects.toThrow("No right");
      }
      await ask("deleteTaskAccess", { id, accessId: `area:${id}` });
      expect(await areaOf(id)).toBeNull();
      await ask("createTaskAccess", { id, role: "PRIVATE", groupId: board });
      await sync.syncNow();
      expect(server.task(id).fields.areaId).toBe(board);
      await sync.disconnect();
      await ask("updateArea", { id: board, name: "Meiner" });
    });

    it("come back with their tasks when the server refuses", async () => {
      const { ask, sync, club, board, id, areaOf, names } = await withAreas();
      await ask("deleteArea", { id: club });
      expect(await areaOf(id)).toBeNull();
      server.editArea(board, { isShared: true });
      await sync.syncNow();
      expect(await names()).toEqual(["Verein", "Vorstand"]);
      expect(await areaOf(id)).toBe(board);
      expect(await sync.listRejected()).toMatchObject([
        { isArea: true, title: "Verein", reason: "FORBIDDEN" },
        { isArea: true, title: "Vorstand", reason: "FORBIDDEN" },
      ]);
      await sync.dismissRejected();
      expect(await sync.listRejected()).toEqual([]);
    });

    it("are counted before connecting", async () => {
      server.areas = [area("work", "Arbeit"), area("home", "Zuhause")];
      const { sync, connect, club } = await withAreas(false);
      const none = { toServer: 0, toDevice: 0, toDelete: 0 };
      expect(await sync.prepare(URL, server.code, "Handy")).toMatchObject({
        areas: { toServer: 2, toDevice: 2, toDelete: 0 },
      });
      await sync.accept();
      await sync.disconnect();
      expect(await sync.prepare(URL, server.code, "Handy")).toMatchObject({
        areas: none,
      });
      server.areas = server.areas.filter(
        (a) => ![a.id, a.parentId].includes(club),
      );
      expect(await sync.prepare(URL, server.code, "Handy")).toMatchObject({
        areas: { ...none, toDelete: 2 },
      });
      await connect();
      expect(server.areas).toHaveLength(2);
    });

    it("are copied to another account, with their tasks", async () => {
      const { sync, connect, club, board, names, ask } = await withAreas();
      await sync.disconnect();
      server = new TestServer(now);
      server.accountId = "account-2";
      server.areas = [area("work", "Arbeit")];
      expect(await sync.prepare(URL, server.code, "Handy")).toMatchObject({
        ...{ isOther: true, areas: { toServer: 2, toDevice: 1, toDelete: 0 } },
      });
      await connect();
      expect(await names()).toEqual(["Arbeit", "Verein", "Vorstand"]);
      const byName = (name: string) =>
        server.areas.find((a) => a.name === name)!;
      expect(byName("Vorstand").parentId).toBe(byName("Verein").id);
      expect([club, board]).not.toContain(byName("Vorstand").id);
      const [task] = await ask("getTasks");
      expect(server.task(task.id).fields.areaId).toBe(byName("Vorstand").id);
      expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 0 });
    });
  });

  describe("projects", () => {
    /** On the phone, with a list and two tasks in it, B waits for A */
    const withProject = async (isConnected = true) => {
      const made = await newPhone();
      const { ask, sync } = made;
      const { id: projectId, inboxCollectionId: inbox } = await ask(
        "createQuickProject",
        { name: "Umzug" },
      );
      const { id: list } = await ask("createCollectionInProject", {
        projectId,
      });
      const update = (data: object) =>
        ask("updateCollectionInProject", {
          ...{ projectId, updateCollectionData: { id: list, ...data } },
        });
      await update({ name: "Packen" });
      const [a, b] = (
        await ask("createTasks", {
          notesData: [{ title: "A" }, { title: "B" }],
          collectionId: list,
        })
      ).map((task: any) => task.id as string);
      const link = { projectId, blockedId: b, blockerId: a };
      await ask("addTaskDependency", link);
      if (isConnected) await made.connect();
      const project = async () => (await ask("getProjects"))[0];
      const notesOf = async () => {
        const { Collections, inboxCollection } = await project();
        return [inboxCollection, ...Collections].map((c: any) =>
          c.notes.map((note: any) => note.noteId),
        );
      };
      const there = () => server.projects[0];
      const isDone = async () => {
        await sync.syncNow();
        expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 0 });
      };
      return {
        ...{ ...made, projectId, inbox, list, a, b, link, update },
        ...{ project, notesOf, there, isDone },
      };
    };

    it("go to the server with everything in them", async () => {
      const { ask, projectId, inbox, list, a, b, ...more } =
        await withProject();
      const { there, isDone } = more;
      expect(there()).toMatchObject({
        ...{ id: projectId, name: "Umzug", inboxListId: inbox },
        lists: [{ id: list, name: "Packen" }],
        dependencies: [{ blockedId: b, blockerId: a }],
      });
      expect(server.task(b).fields).toMatchObject({
        ...{ listId: list, position: "a1", storeStatus: "COLLECTED" },
      });
      const date = "2027-01-08T00:00:00.000Z";
      const { milestone } = await ask("createProjectMilestone", {
        ...{ projectId, title: "Schlüssel", date },
      });
      const status = "FINISHED";
      await ask("updateProjectMilestone", {
        ...{ projectId, id: milestone.id, status },
      });
      const updateProjectData = { id: projectId, weeklyMinutes: 120 };
      await ask("updateProject", { projectId, updateProjectData });
      await ask("keepProjectPlan", { projectId });
      await isDone();
      expect(there()).toMatchObject({
        ...{ weeklyMinutes: 120, baselines: [{ taskCount: 2 }] },
        milestones: [{ title: "Schlüssel", status, date: new Date(date) }],
      });
    });

    it("come from the server, and what is done on both sides", async () => {
      const { ask, update, project, notesOf, there, ...ids } =
        await withProject();
      const { projectId, inbox, list, a, b, sync, isDone } = ids;
      server.changeProjects([
        ...updateProject(there(), { name: "Umzug 2027" }),
        ...createList(there(), { name: "Fahren" }, () => "move"),
      ]);
      const place = { listId: "move", position: "a0" };
      server.change(updateTask(open(server, b), place));
      await update({ color: "#fff" });
      await ask("updateNotePositionsInProject", {
        projectId,
        updatedNotes: [
          ...[{ taskId: a, position: "a0", fromCollectionId: list }],
        ].map((note) => ({ ...note, toCollectionId: inbox })),
      });
      await isDone();
      expect(await project()).toMatchObject({
        name: "Umzug 2027",
        Collections: [
          { name: "Packen", color: "#fff" },
          { id: "move", name: "Fahren" },
        ],
      });
      expect(await notesOf()).toEqual([[a], [], [b]]);
      expect(server.task(a).fields.listId).toBe(inbox);

      // Gone there: the tasks stay
      server.changeProjects(deleteProject(there()));
      await sync.syncNow();
      expect(await ask("getProjects")).toEqual([]);
      expect(await ask("getTasks")).toHaveLength(2);
    });

    it("empty a deleted list into the inbox on both sides", async () => {
      const { ask, projectId, list, a, b, inbox, ...more } =
        await withProject();
      server.change(
        createTasks([{ title: "C", listId: list, position: "a5" }], () => "c"),
      );
      await ask("deleteCollectionInProject", {
        ...{ projectId, collectionId: list },
      });
      expect(await more.notesOf()).toEqual([[a, b]]);
      await more.isDone();
      expect(await more.notesOf()).toEqual([[a, b, "c"]]);
      expect(server.task("c").fields.listId).toBe(inbox);
    });

    it("refuse the second half of a circle", async () => {
      const { ask, projectId, a, b, link, sync, there } = await withProject();
      await ask("removeTaskDependency", link);
      await sync.syncNow();
      server.changeProjects([
        { action: "dependency.create", projectId, blockedId: b, blockerId: a },
      ]);
      await ask("addTaskDependency", {
        ...{ projectId, blockedId: a, blockerId: b },
      });
      await sync.syncNow();
      expect(await sync.listRejected()).toMatchObject([
        { isProject: true, title: "Umzug", reason: "CONFLICT" },
      ]);
      expect(there().dependencies).toEqual([{ blockedId: b, blockerId: a }]);
      const plan = await ask("getProjectPlan", { projectId });
      expect(plan.dependencies).toEqual([{ blockedId: b, blockerId: a }]);
    });

    it("are copied to another account", async () => {
      const { sync, connect, ask, projectId, project, ...more } =
        await withProject();
      await ask("keepProjectPlan", { projectId });
      await sync.syncNow();
      await sync.disconnect();
      server = new TestServer(now);
      server.accountId = "account-2";
      expect(await sync.prepare(URL, server.code, "Handy")).toMatchObject({
        projects: { toServer: 1, toDevice: 0, toDelete: 0 },
      });
      await connect();
      const { id, Collections } = await project();
      expect(id).not.toBe(projectId);
      const [first, second] = Collections[0].notes.map((n: any) => n.noteId);
      expect(server.projects).toMatchObject([
        {
          ...{ id, name: "Umzug", baselines: [{ taskCount: 2 }] },
          lists: [{ id: Collections[0].id, name: "Packen" }],
          dependencies: [{ blockedId: second, blockerId: first }],
        },
      ]);
      expect(server.task(first).fields.listId).toBe(Collections[0].id);
      await more.isDone();
    });
  });

  describe("working hours and absences", () => {
    const day = { start: "09:00", end: "17:00" };
    const workHours = [day, day, day, day, day, null, null];
    const easter = { start: "2027-03-26", end: "2027-03-29" };
    const summer = { start: "2027-07-05", end: "2027-07-16" };
    const browser = (wanted: Partial<Planning>) => {
      const { changedAt: _, ...current } = server.planning;
      server.changePlanning(updatePlanning(current, wanted));
    };

    it("are the same on both sides, days off from both are kept", async () => {
      const { ask, connect, sync, adopted, log } = await newPhone();
      await ask("updatePlanning", { absences: [summer] });
      browser({ workHours, absences: [easter] });
      await connect();
      const both = {
        ...{ ...NEW_PLANNING, workHours, absences: [easter, summer] },
      };
      expect(server.planning).toMatchObject(both);
      expect(await ask("getPlanning")).toEqual({
        ...{ ...both, estimateFactor: null },
      });
      // No task, but something to show
      expect(adopted).toEqual([[]]);
      // Nothing about absences stays in the log
      expect(JSON.stringify(await log())).not.toContain(summer.start);

      const { length } = adopted;
      await ask("updatePlanning", { absences: [easter] });
      await sync.syncNow();
      expect(server.planning.absences).toEqual([easter]);
      // The page knows what was done on it
      expect(adopted).toHaveLength(length);
      expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 0 });
    });

    it("keep what was entered while the server was answering", async () => {
      const { ask, connect, sync } = await newPhone();
      await connect();
      await ask("updatePlanning", { bufferPercent: 0 });
      server.meanwhile = async () => {
        await ask("updatePlanning", { absences: [easter] });
      };
      await sync.syncNow();
      expect(await ask("getPlanning")).toMatchObject({
        ...{ bufferPercent: 0, absences: [easter] },
      });
      await sync.syncNow();
      expect(server.planning.absences).toEqual([easter]);
    });

    it("go to another account, whose own hours stay", async () => {
      const { ask, connect, sync } = await newPhone();
      await ask("updatePlanning", { workHours, absences: [summer] });
      await connect();
      const change = async (accountId: string, wanted: Partial<Planning>) => {
        await sync.disconnect();
        server = new TestServer(now);
        server.accountId = accountId;
        browser(wanted);
        await connect();
        const { estimateFactor: _, ...here } = await ask("getPlanning");
        expect(server.planning).toMatchObject(here);
        return here;
      };
      // Its reserve was changed, its hours never
      expect(
        await change("account-2", { bufferPercent: 0, absences: [easter] }),
      ).toEqual({
        ...{ workHours, bufferPercent: 0, weekHours: [] },
        absences: [easter, summer],
      });
      const mornings = Array(7).fill({ start: "08:00", end: "12:00" });
      expect(await change("account-3", { workHours: mornings })).toMatchObject({
        workHours: mornings,
        absences: [easter, summer],
      });
    });
  });

  it("pauses when the versions don't fit", async () => {
    const { sync, connect } = await newPhone();
    await connect();
    server.failNext = 409;
    await sync.syncNow();
    expect(await sync.status()).toMatchObject({ problem: "OUTDATED" });
    const { length } = server.requests;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(server.requests).toHaveLength(length);
  });
});

it.each([
  ["daex.example.org", "https://daex.example.org"],
  [" https://DAEX.example.org/ ", "https://daex.example.org"],
  ["https://10.0.2.2:8443", "https://10.0.2.2:8443"],
  ["http://daex.example.org", null],
  ["https://daex.example.org/pfad", null],
  ["https://user@evil.example", null],
  ["https://daex.example.org?x", null],
  ["", null],
])("reads the address %j", (typed, address) => {
  if (address) expect(serverAddress(typed)).toBe(address);
  else expect(() => serverAddress(typed)).toThrow("ADDRESS");
});

/** A run that fails is repeated by its seed */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

it.each(Array.from({ length: 25 }, (_, seed) => seed))(
  "ends with the same on two phones and the server (%i)",
  async (seed) => {
    const next = random(seed);
    const below = (limit: number) => Math.floor(next() * limit);
    server = new TestServer(now, 3);
    const devices = [await newPhone(), await newPhone()];
    let word = 0;
    for (const device of devices) {
      await device.create(`w${++word}`);
      await device.connect();
    }
    for (let step = 0; step < 60; step++) {
      vi.setSystemTime(Date.now() + 1000 * below(100));
      const { ask, create, rename, sync } = devices[below(2)];
      if (next() < 0.35) {
        const fails = [null, null, "before", "after", 500] as const;
        server.failNext = fails[below(fails.length)];
        await sync.syncNow();
        server.failNext = null;
        continue;
      }
      const tasks = await ask("getTasks");
      if (!tasks.length || next() < 0.15) {
        await create(`w${++word}`);
        continue;
      }
      const { id } = tasks[below(tasks.length)];
      const text = `w${++word}`;
      const { subtasks, NoteScheduling } = await ask("getTask", { id });
      const [subtask] = subtasks;
      const [slot] = NoteScheduling;
      const day = `2027-01-0${1 + below(3)}T00:00:00.000Z`;
      const plan = { scheduleStart: day, scheduleEnd: day };
      const update = (data: object) =>
        ask("updateTask", { id, data: { id, ...data } });
      const archived = await ask("getCompletedTasks", { startIndex: 0 });
      const actions = [
        () => rename(id, text),
        () => update({ urgency: below(101) }),
        () => update({ description: text }),
        () => ask("createSubtasks", { id, data: { subtasks: [{ text }] } }),
        () =>
          subtask &&
          ask("updateSubtask", { id, data: { id: subtask.id, text } }),
        () =>
          subtask && ask("deleteSubtasks", { id, data: { ids: [subtask.id] } }),
        () => ask("createScheduleItemNote", { id, props: planned(day) }),
        () => ask("createScheduleItemNote", { id, props: planned(day) }),
        () =>
          slot &&
          ask("updateScheduleItemNote", {
            id,
            props: {
              id: slot.id,
              ...(below(2)
                ? plan
                : { status: below(2) ? "FINISHED" : "DISCARDED" }),
            },
          }),
        () =>
          slot && ask("deleteScheduleItemNote", { id, props: { id: slot.id } }),
        () => ask("finishTask", { id }),
        () => ask("deleteTask", { id }),
        () => archived[0] && ask("restoreArchivedTask", { id: archived[0].id }),
        () => server.remove(id),
      ];
      // Before the sync the server may not know the task
      const known = server.tasks.has(id);
      await actions[below(known ? actions.length : actions.length - 1)]();
    }
    server.failNext = null;
    for (const { sync } of [...devices, ...devices]) await sync.syncNow();

    const sorted = (tasks: { id: string }[]) =>
      [...tasks].sort((a, b) => a.id.localeCompare(b.id));
    const expected = sorted(
      server.open.map(({ id, fields, archive, subtasks, slots }) => ({
        ...{ id, archive, subtasks, slots },
        ...fields,
      })),
    );
    for (const { store, sync } of devices) {
      expect(await sync.status()).toMatchObject({ waiting: 0, problem: null });
      const { data } = await store.exportData();
      const mine = data.tasks.map(
        ({ ownerId, createdAt, updatedAt, ...task }) => task,
      );
      expect(sorted(mine)).toEqual(JSON.parse(JSON.stringify(expected)));
    }
  },
);
