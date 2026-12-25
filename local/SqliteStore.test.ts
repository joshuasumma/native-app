import { randomUUID } from "node:crypto";
import {
  Actor,
  createSubtasks,
  createTasks,
  deleteTask,
  finishTask,
  updateTask,
} from "daex-core";
import { describeStore } from "daex-core/dist/testing/storeContract";
import { describe, expect, it } from "vitest";
import { migrate, MIGRATIONS } from "./migrations";
import { SqliteStore, TRASH_DAYS } from "./SqliteStore";
import { memoryDatabase } from "./testing/nodeDatabase";

const noBackup = async () => {
  throw new Error("A new database needs no backup");
};

const setup = async () => {
  const database = memoryDatabase();
  await migrate(database, { backup: noBackup });
  const clock = { now: new Date("2026-12-25T12:00:00.000Z") };
  const store = new SqliteStore(database, {
    workspaceId: "local",
    now: () => clock.now,
    timeZone: "Europe/Berlin",
  });
  return { database, store, clock };
};

describeStore("SQLite", async () => {
  const { store } = await setup();
  return {
    store,
    userId: randomUUID(),
    strangerId: randomUUID(),
    newId: randomUUID,
  };
});

const actor: Actor = { userId: "me", source: "app", client: null };

describe("SqliteStore on the device", () => {
  const withTask = async () => {
    const context = await setup();
    const { store } = context;
    await store.commit(
      actor,
      createTasks([{ title: "Geheim" }], () => "t1"),
    );
    const load = async () => (await store.loadTask("me", "t1"))!;
    return { ...context, load };
  };

  const logged = (database: ReturnType<typeof memoryDatabase>) =>
    database.use((db) =>
      db.all<{ action: string; before: string | null; after: string | null }>(
        "SELECT action, before, after FROM changes ORDER BY seq",
      ),
    );

  const days = (from: Date, count: number) =>
    new Date(from.getTime() + count * 86_400_000);

  it("logs every change, and none of a commit that fails", async () => {
    const { database, store, load } = await withTask();
    const task = await load();
    await store.commit(actor, updateTask(task, { title: "Neu" }));
    await expect(
      store.commit(actor, [
        ...updateTask(task, { urgency: 1 }),
        ...finishTask({ ...task, id: "unknown" }),
      ]),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await logged(database)).toMatchObject([
      { action: "task.create", before: null },
      { action: "task.update", after: '{"title":"Neu"}' },
    ]);
  });

  it("keeps a restored task under its id", async () => {
    const { store, load } = await withTask();
    const [done] = await store.commit(actor, finishTask(await load()));
    expect(done).toEqual({ taskId: "t1", archivedTaskId: "t1" });
  });

  it("empties the trash after 30 days, finished tasks never", async () => {
    const { database, store, clock, load } = await withTask();
    await store.commit(
      actor,
      createTasks([{ title: "Fertig" }], () => "t2"),
    );
    await store.commit(
      actor,
      createSubtasks(await load(), [{ text: "Auch geheim" }], {
        now: clock.now,
        newId: () => "s1",
      }),
    );
    await store.commit(actor, deleteTask(await load()));
    await store.commit(actor, finishTask((await store.loadTask("me", "t2"))!));
    const deletedAt = clock.now;

    clock.now = days(deletedAt, TRASH_DAYS - 1);
    await store.purgeTrash();
    expect(await store.loadArchivedTask("me", "t1")).not.toBeNull();

    clock.now = days(deletedAt, TRASH_DAYS + 1);
    await store.purgeTrash();
    expect(await store.loadArchivedTask("me", "t1")).toBeNull();
    expect(await store.loadArchivedTask("me", "t2")).not.toBeNull();
    const log = await logged(database);
    expect(JSON.stringify(log)).not.toContain("geheim");
    expect(JSON.stringify(log)).not.toContain("Geheim");
    expect(JSON.stringify(log)).toContain("Fertig");
    expect(
      await database.use((db) => db.all("SELECT * FROM subtasks")),
    ).toEqual([]);
  });

  it("shows another workspace nothing", async () => {
    const { database } = await withTask();
    const other = new SqliteStore(database, { workspaceId: "other" });
    expect(await other.loadTask("me", "t1")).toBeNull();
    expect(await other.listOpenTasks("me")).toEqual([]);
  });

  it("reads and commits one after the other", async () => {
    const { store, load } = await withTask();
    const task = await load();
    const [, seen] = await Promise.all([
      store.commit(actor, updateTask(task, { title: "A" })),
      load(),
      store.commit(actor, updateTask(task, { urgency: 1 })),
    ]);
    expect(seen.fields.title).toBe("A");
    expect((await load()).fields.urgency).toBe(1);
  });

  it("takes the time zone from the settings", async () => {
    const { database, store } = await setup();
    expect(await store.getTimeZone()).toBe("Europe/Berlin");
    await database.use((db) =>
      db.run(`INSERT INTO settings VALUES ('local', 'timeZone', 'Asia/Tokyo')`),
    );
    expect(await store.getTimeZone()).toBe("Asia/Tokyo");
  });
});

describe("migrations", () => {
  const version = async (database: ReturnType<typeof memoryDatabase>) =>
    database.use(async (db) => {
      const [row] = await db.all<{ user_version: number }>(
        "PRAGMA user_version",
      );
      return row.user_version;
    });

  // As version 1 wrote it: stays as it is when the schema moves on
  it("still reads a database of version 1", async () => {
    const database = memoryDatabase();
    await migrate(database, {
      backup: noBackup,
      migrations: MIGRATIONS.slice(0, 1),
    });
    await database.use((db) =>
      db.exec(`INSERT INTO tasks VALUES
        ('old', 'local', 'me', 'Alt', NULL, 50, 50, NULL, 30, 'OPEN', 'OPEN',
         'OPEN', 'OPEN', NULL, '2026-12-25T10:00:00.000Z',
         '2026-12-25T10:00:00.000Z', NULL, NULL)`),
    );
    await migrate(database, { backup: async () => {} });
    const store = new SqliteStore(database, { workspaceId: "local" });
    expect((await store.loadTask("me", "old"))!.fields).toMatchObject({
      title: "Alt",
      timeEffortMinutes: 30,
    });
  });

  const next = [...MIGRATIONS, "CREATE TABLE added (id TEXT)"];

  it("copies an existing database before changing it", async () => {
    const { database } = await setup();
    const copies: number[] = [];
    const backup = async (from: number) => void copies.push(from);
    await migrate(database, { backup, migrations: next });
    await migrate(database, { backup, migrations: next });
    expect(copies).toEqual([MIGRATIONS.length]);
    expect(await version(database)).toBe(next.length);
  });

  it("changes nothing without the copy", async () => {
    const { database } = await setup();
    await expect(
      migrate(database, {
        backup: async () => {
          throw new Error("Disk full");
        },
        migrations: next,
      }),
    ).rejects.toThrow("Disk full");
    expect(await version(database)).toBe(MIGRATIONS.length);
  });

  it("leaves a failed step out entirely", async () => {
    const { database } = await setup();
    await expect(
      migrate(database, {
        backup: async () => {},
        migrations: [...next.slice(0, -1), `${next.at(-1)}; NOT SQL;`],
      }),
    ).rejects.toThrow();
    expect(await version(database)).toBe(MIGRATIONS.length);
    await migrate(database, { backup: async () => {}, migrations: next });
  });

  it("refuses a database of a newer app", async () => {
    const { database } = await setup();
    await expect(
      migrate(database, { backup: async () => {}, migrations: [] }),
    ).rejects.toThrow("newer app");
  });
});
