/// <reference types="node" />
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CopyPorts, keepCopy, removeCopies } from "./databaseCopy";
import { migrate, MIGRATIONS } from "./migrations";
import { fileDatabase } from "./testing/nodeDatabase";

const NAME = "daex.db";
const VERSION = MIGRATIONS.length;
const COPY = `${NAME}.v${VERSION}`;

let directory: string;
let database: ReturnType<typeof fileDatabase>;

const files = () => readdirSync(directory).sort();
const path = (name: string) => join(directory, name);

const titles = async (name: string) => {
  const opened = fileDatabase(path(name));
  try {
    return await opened.use((db) => db.all("SELECT title FROM tasks"));
  } finally {
    await opened.close();
  }
};

const ports = (changed: Partial<CopyPorts> = {}): CopyPorts => ({
  list: files,
  remove: async (file) => rmSync(path(file), { force: true }),
  replace: async (from, to) => renameSync(path(from), path(to)),
  write: (file) =>
    database.use(
      async (db) => void (await db.run("VACUUM INTO ?", [path(file)])),
    ),
  check: async (file, version) => {
    const opened = fileDatabase(path(file));
    try {
      const [row] = await opened.use((db) =>
        db.all<{ user_version: number }>("PRAGMA user_version"),
      );
      if (row.user_version !== version) throw new Error("Another version");
    } finally {
      await opened.close();
    }
  },
  ...changed,
});

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "daex-copy-"));
  database = fileDatabase(path(NAME));
  await migrate(database, { backup: async () => {} });
  await database.use((db) =>
    db.exec(`INSERT INTO tasks
      (id, workspaceId, ownerId, title, urgency, importance, kanbanStatus,
       scheduledStatus, activeStatus, storeStatus, createdAt, updatedAt) VALUES
      ('t1', 'local', 'me', 'Jetzt', 50, 50, 'OPEN', 'OPEN', 'OPEN', 'OPEN',
       '2026-12-25T10:00:00.000Z', '2026-12-25T10:00:00.000Z')`),
  );
});

afterEach(async () => {
  await database.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("the copy before an update", () => {
  it("replaces an older one and leaves nothing else behind", async () => {
    writeFileSync(path(COPY), "old");
    writeFileSync(path(`${COPY}.new`), "half written");
    await keepCopy(ports(), NAME, VERSION);
    expect(files()).toEqual([NAME, COPY]);
    expect(await titles(COPY)).toEqual([{ title: "Jetzt" }]);
  });

  it.each(["write", "check", "replace"] as const)(
    "keeps the older one if it fails to %s",
    async (step) => {
      writeFileSync(path(COPY), "old");
      const failing = ports({
        [step]: async () => {
          throw new Error("Disk full");
        },
      });
      await expect(keepCopy(failing, NAME, VERSION)).rejects.toThrow(
        "Disk full",
      );
      expect(files()).toEqual([NAME, COPY]);
    },
  );
});

describe("after the update", () => {
  it("removes the copies and nothing else", async () => {
    const others = [
      `${NAME}.vault.json`,
      `${NAME}.vault.json.old-1`,
      `${NAME}.unfinished-1`,
      "other.db.v1",
    ];
    const copies = [
      `${NAME}.v1`,
      `${NAME}.v12`,
      `${NAME}.v2.new`,
      `${NAME}.v1-wal`,
    ];
    for (const name of [...others, ...copies]) writeFileSync(path(name), "");
    await removeCopies(ports(), NAME);
    expect(files()).toEqual([NAME, ...others].sort());
    expect(existsSync(path(NAME))).toBe(true);
  });

  it("tells a start that updated from one that found all up to date", async () => {
    const next = [...MIGRATIONS, "CREATE TABLE added (id TEXT)"];
    const options = {
      backup: (version: number) => {
        // As expoDatabase does it, inside the migration's turn
        expect(version).toBe(VERSION);
        return Promise.resolve();
      },
      migrations: next,
    };
    expect(await migrate(database, options)).toBe("updated");
    expect(await migrate(database, options)).toBe("current");
  });
});
