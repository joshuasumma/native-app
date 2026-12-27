/// <reference types="node" />
import { randomUUID } from "node:crypto";
import {
  createTasks,
  finishTask,
  parseExport,
  SYNC_VERSION,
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
    onAdopted: (ids) => adopted.push(ids),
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
  it("keeps the areas here, and the tasks in them", async () => {
    const { ask, create, connect, sync } = await newPhone();
    const { id: areaId } = await ask("createArea", {
      ...{ name: "Haus", parentId: null },
    });
    const id = await create("A");
    await ask("createTaskAccess", {
      ...{ id, role: "PRIVATE", organizationId: areaId },
    });
    await connect();
    expect(await sync.status()).toMatchObject({ waiting: 0, rejected: 0 });
    expect(JSON.stringify(server.requests)).not.toContain("Haus");
    server.change(updateTask(open(server, id), { title: "B" }));
    server.change(createTasks([{ title: "C", areaId: "unknown" }], () => "s1"));
    await sync.syncNow();
    const tasks = await ask("getTasks");
    const areaOf = (title: string) =>
      tasks.find((t: any) => t.title === title).NoteAccess[0]?.organizationId;
    expect(areaOf("B")).toBe(areaId);
    expect(areaOf("C")).toBeUndefined();
  });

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

  it("gives another account copies, and the old one keeps its own", async () => {
    const { connect, sync, create, ask, titles } = await newPhone();
    const id = await create("A");
    await ask("createSubtasks", { id, data: { subtasks: [{ text: "S" }] } });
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
      const { subtasks } = await ask("getTask", { id });
      const [subtask] = subtasks;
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
      server.open.map(({ id, fields, archive, subtasks }) => ({
        ...{ id, archive, subtasks },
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
