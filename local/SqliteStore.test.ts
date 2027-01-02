import { randomUUID } from "node:crypto";
import {
  Actor,
  Change,
  createArea,
  createSlot,
  createSubtasks,
  createTasks,
  deleteSubtasks,
  deleteTask,
  finishTask,
  NEW_PLANNING,
  restoreTask,
  updatePlanning,
  updateSubtask,
  updateTask,
} from "daex-core";
import { describeStore } from "daex-core/dist/testing/storeContract";
import { describe, expect, it } from "vitest";
import { Database, SqlConnection } from "./database";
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
    const archived = (await store.loadArchivedTask("me", "t1"))!;
    expect(await store.commit(actor, restoreTask(archived))).toEqual([
      { taskId: "t1" },
    ]);
    expect((await load()).fields.title).toBe("Geheim");
  });

  it.each(["another user", "another workspace"])(
    "lets %s change nothing",
    async (who) => {
      const { database, store, clock, load } = await withTask();
      await store.commit(
        actor,
        createSubtasks(await load(), [{ text: "A" }], {
          now: clock.now,
          newId: () => "s1",
        }),
      );
      const task = await load();
      const [writer, by] =
        who === "another user"
          ? [store, { ...actor, userId: "stranger" }]
          : [new SqliteStore(database, { workspaceId: "other" }), actor];
      const refused = async () => {
        for (const changes of [
          updateTask(task, { title: "X" }),
          finishTask(task),
          deleteTask(task),
          createSubtasks(task, [{ text: "X" }], {
            now: clock.now,
            newId: () => "s2",
          }),
          updateSubtask(task, "s1", { text: "X" }),
          deleteSubtasks(task, ["s1"]),
        ]) {
          await expect(writer.commit(by, changes)).rejects.toThrow();
        }
      };
      await refused();
      expect(await load()).toEqual(task);

      await store.commit(actor, finishTask(task));
      await expect(
        writer.commit(by, restoreTask({ id: "t1", role: "OWNER" })),
      ).rejects.toThrow();
      expect(await store.loadTask("me", "t1")).toBeNull();
    },
  );

  it("finishes a task at the time it happened", async () => {
    const { store } = await setup();
    await store.commit(
      actor,
      createTasks([{ title: "A" }], () => "t1"),
    );
    const at = new Date("2026-12-20T08:00:00.000Z");
    const [change] = finishTask((await store.loadTask("me", "t1"))!);
    await store.commit(actor, [{ ...change, at } as Change]);
    expect((await store.findTask("me", "t1"))!.archive).toEqual({
      type: "COMPLETED",
      at,
    });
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
    for (const table of ["subtasks", "slots"]) {
      expect(
        await database.use((db) => db.all(`SELECT * FROM ${table}`)),
      ).toEqual([]);
    }
  });

  it("tells the plan, but not that of tasks done early", async () => {
    const { store, load } = await withTask();
    const day = (n: number) => new Date(Date.UTC(2026, 11, n));
    for (const n of [25, 27]) {
      const slots = await store.listSlots("me", "t1");
      const task = { ...(await load()), slots };
      await store.commit(
        actor,
        createSlot(task, { start: day(n) }, () => `d${n}`),
      );
    }
    const ids = async () =>
      (await store.listSchedule("me", day(25), day(28))).map(({ id }) => id);
    expect(await ids()).toEqual(["d25", "d27"]);
    expect((await store.getTask("me", "t1"))!.schedule).toHaveLength(2);
    await store.commit(actor, finishTask(await load()));
    expect(await ids()).toEqual(["d25"]);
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
         '2026-12-25T10:00:00.000Z', NULL, NULL);
        INSERT INTO subtasks VALUES
          ('sub', 'local', 'old', 'Teil', 1, '2026-12-25T10:00:00.000Z');
        INSERT INTO changes VALUES
          (1, 'local', 'me', 'app', NULL, 'task.create', 'old', NULL,
           '{"title":"Alt"}', '2026-12-25T10:00:00.000Z'),
          (2, 'local', 'me', 'app', NULL, 'task.create', 'emptied', NULL,
           NULL, '2026-12-25T10:00:00.000Z');
        INSERT INTO settings VALUES ('local', 'timeZone', 'Asia/Tokyo')`),
    );
    await migrate(database, { backup: async () => {} });
    const store = new SqliteStore(database, { workspaceId: "local" });
    expect((await store.loadTask("me", "old"))!.fields).toMatchObject({
      title: "Alt",
      timeEffortMinutes: 30,
    });
    expect((await store.loadTask("me", "old"))!.subtasks).toEqual([
      { id: "sub", text: "Teil", isFinished: true },
    ]);
    expect(await store.getTimeZone()).toBe("Asia/Tokyo");
    expect(
      await database.use((db) =>
        db.all("SELECT taskId, sent, rejected FROM changes ORDER BY seq"),
      ),
    ).toEqual([
      { taskId: "old", sent: 0, rejected: null },
      // Nothing left to send
      { taskId: "emptied", sent: 1, rejected: null },
    ]);
    const ids = await database.use((db) =>
      db.all<{ opId: string }>("SELECT DISTINCT opId FROM changes"),
    );
    expect(ids).toHaveLength(2);
    expect(ids[0].opId).toMatch(/^[0-9a-f]{32}$/);
  });

  // As version 2 wrote it
  it("still reads a database of version 2", async () => {
    const database = memoryDatabase();
    await migrate(database, {
      backup: noBackup,
      migrations: MIGRATIONS.slice(0, 2),
    });
    const at = "2026-12-25T10:00:00.000Z";
    await database.use((db) =>
      db.exec(`INSERT INTO tasks VALUES
        ('old', 'local', 'me', 'Alt', NULL, 50, 50, NULL, 30, 'OPEN', 'OPEN',
         'OPEN', 'OPEN', NULL, '${at}', '${at}', NULL, NULL);
        INSERT INTO changes (workspaceId, userId, source, action, taskId,
          after, createdAt, opId, sent) VALUES
          ('local', 'me', 'app', 'task.create', 'old', '{"title":"Alt"}',
           '${at}', '0123456789abcdef0123456789abcdef', 1)`),
    );
    await migrate(database, { backup: async () => {} });
    expect(await version(database)).toBe(MIGRATIONS.length);
    const store = new SqliteStore(database, { workspaceId: "local" });
    const task = (await store.loadTask("me", "old"))!;
    expect(task.fields).toMatchObject({ title: "Alt", areaId: null });
    await store.commitAreas(
      actor,
      createArea([], { name: "Haus", parentId: null }, () => "a"),
    );
    await store.commit(actor, updateTask(task, { areaId: "a" }));
    expect((await store.loadTask("me", "old"))!.fields.areaId).toBe("a");
  });

  // As version 4 wrote it
  it("still reads a database of version 4", async () => {
    const database = memoryDatabase();
    await migrate(database, {
      backup: noBackup,
      migrations: MIGRATIONS.slice(0, 4),
    });
    const at = "2026-12-25T10:00:00.000Z";
    await database.use((db) =>
      db.exec(`INSERT INTO tasks VALUES
        ('old', 'local', 'me', 'Alt', NULL, 50, 50, NULL, 30, 'OPEN', 'OPEN',
         'OPEN', 'OPEN', NULL, '${at}', '${at}', NULL, NULL, NULL)`),
    );
    await migrate(database, { backup: async () => {} });
    const store = new SqliteStore(database, { workspaceId: "local" });
    const task = (await store.loadTask("me", "old"))!;
    expect(task.fields).toMatchObject({
      ...{ timeEffortMinutes: 30, remainingEffortMinutes: null },
      ...{ plannedWeek: null, waitingFor: null, followUpAt: null },
    });
    await store.commit(actor, updateTask(task, { plannedWeek: "2026-12-28" }));
    expect((await store.loadTask("me", "old"))!.fields.plannedWeek).toBe(
      "2026-12-28",
    );
  });

  // As version 5 wrote it
  it("still reads a database of version 5", async () => {
    const database = memoryDatabase();
    await migrate(database, {
      backup: noBackup,
      migrations: MIGRATIONS.slice(0, 5),
    });
    const at = "2026-12-25T10:00:00.000Z";
    await database.use((db) =>
      db.exec(`INSERT INTO tasks VALUES
        ('old', 'local', 'me', 'Alt', NULL, 50, 50, NULL, 30, 'WAITING', 'OPEN',
         'OPEN', 'OPEN', NULL, '${at}', '${at}', NULL, NULL, NULL,
         '2026-12-28', 10, 'Anna', '2026-12-30')`),
    );
    await migrate(database, { backup: async () => {} });
    const store = new SqliteStore(database, { workspaceId: "local" });
    expect((await store.loadTask("me", "old"))!.fields).toMatchObject({
      ...{ plannedWeek: "2026-12-28", waitingFor: "Anna" },
      ...{ listId: null, position: null },
    });
    expect(await store.listProjects("me")).toEqual([]);
  });

  // As version 6 wrote it
  it("still reads a database of version 6", async () => {
    const database = memoryDatabase();
    await migrate(database, {
      backup: noBackup,
      migrations: MIGRATIONS.slice(0, 6),
    });
    const at = "2026-12-25T10:00:00.000Z";
    await database.use((db) =>
      db.exec(`INSERT INTO projects VALUES
        ('p', 'local', 'me', 'Umzug', NULL, NULL, NULL, NULL, NULL, 60,
         '${at}', '${at}');
        INSERT INTO lists VALUES
        ('inbox', 'local', 'p', 1, '', NULL, NULL, NULL, 'OPEN', 'a0');`),
    );
    await migrate(database, { backup: async () => {} });
    const store = new SqliteStore(database, { workspaceId: "local" });
    expect(await store.listProjects("me")).toMatchObject([
      { id: "p", inboxListId: "inbox", weeklyMinutes: 60 },
    ]);
    const planning = await store.getPlanning("me");
    expect(planning).toEqual(NEW_PLANNING);
    await store.commitPlanning(
      actor,
      updatePlanning(planning, { bufferPercent: 0 }),
    );
    expect((await store.getPlanning("me")).bufferPercent).toBe(0);
  });

  // As version 7 wrote it
  it("still reads a database of version 7", async () => {
    const database = memoryDatabase();
    await migrate(database, {
      backup: noBackup,
      migrations: MIGRATIONS.slice(0, 7),
    });
    const at = "2026-12-25T10:00:00.000Z";
    await database.use((db) =>
      db.exec(`INSERT INTO tasks VALUES
        ('old', 'local', 'me', 'Alt', NULL, 50, 50, NULL, 30, 'OPEN', 'OPEN',
         'OPEN', 'OPEN', NULL, '${at}', '${at}', NULL, NULL, NULL,
         NULL, NULL, NULL, NULL, NULL, NULL);
        INSERT INTO planning VALUES
        ('local', 'me', '${JSON.stringify(NEW_PLANNING)}')`),
    );
    await migrate(database, { backup: async () => {} });
    const store = new SqliteStore(database, { workspaceId: "local" });
    const task = (await store.loadTask("me", "old"))!;
    expect(task.fields.title).toBe("Alt");
    expect(await store.listSlots("me")).toEqual([]);
    const start = new Date("2027-01-02T00:00:00.000Z");
    await store.commit(
      actor,
      createSlot({ ...task, slots: [] }, { start }, () => "d"),
    );
    expect(await store.listSlots("me")).toEqual([
      {
        ...{ id: "d", taskId: "old", isTaskDone: false },
        ...{ start, end: start, status: "OPEN" },
      },
    ]);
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

  const withSubtask = async () => {
    const { database, store, clock } = await setup();
    await store.commit(
      actor,
      createTasks([{ title: "A" }], () => "t1"),
    );
    await store.commit(
      actor,
      createSubtasks((await store.loadTask("me", "t1"))!, [{ text: "Teil" }], {
        now: clock.now,
        newId: () => "s1",
      }),
    );
    const subtasks = () =>
      database.use((db) => db.all("SELECT id FROM subtasks"));
    return { database, subtasks };
  };

  // How SQLite changes what ALTER TABLE cannot
  const rebuild = (rows: string) => `
    CREATE TABLE rebuilt (id TEXT PRIMARY KEY, title TEXT);
    INSERT INTO rebuilt SELECT id, title FROM tasks ${rows};
    DROP TABLE tasks;
    ALTER TABLE rebuilt RENAME TO tasks`;

  it("keeps the subtasks when a step rebuilds the tasks", async () => {
    const { database, subtasks } = await withSubtask();
    await migrate(database, {
      backup: async () => {},
      migrations: [...MIGRATIONS, rebuild("")],
    });
    expect(await subtasks()).toEqual([{ id: "s1" }]);
  });

  it("refuses a step that leaves subtasks without their task", async () => {
    const { database, subtasks } = await withSubtask();
    await expect(
      migrate(database, {
        backup: async () => {},
        migrations: [...MIGRATIONS, rebuild("WHERE 0")],
      }),
    ).rejects.toThrow("without");
    expect(await version(database)).toBe(MIGRATIONS.length);
    expect(await subtasks()).toEqual([{ id: "s1" }]);
  });

  it("has the foreign keys on afterwards, also after a failure", async () => {
    const { database } = await setup();
    const enforced = () => database.use((db) => db.all("PRAGMA foreign_keys"));
    expect(await enforced()).toEqual([{ foreign_keys: 1 }]);
    await expect(
      migrate(database, {
        backup: async () => {},
        migrations: [...MIGRATIONS, "NOT SQL"],
      }),
    ).rejects.toThrow();
    expect(await enforced()).toEqual([{ foreign_keys: 1 }]);
  });

  it("refuses a database of a newer app", async () => {
    const { database } = await setup();
    await expect(
      migrate(database, { backup: async () => {}, migrations: [] }),
    ).rejects.toThrow("newer app");
  });
});

describe("transactions", () => {
  // As on a full disk: SQLite has rolled back by itself
  it("reports why it failed, not that the rollback did", async () => {
    const connection: SqlConnection = {
      exec: async (sql) => {
        if (sql === "ROLLBACK") throw new Error("no transaction is active");
      },
      run: async () => 0,
      all: async () => [],
      close: async () => {},
    };
    await expect(
      new Database(connection).transaction(async () => {
        throw new Error("disk is full");
      }),
    ).rejects.toThrow("disk is full");
  });
});
