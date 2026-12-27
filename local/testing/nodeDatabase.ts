/// <reference types="node" />
// eslint-disable-next-line import/no-unresolved -- built into Node, newer than the rule knows
import { DatabaseSync } from "node:sqlite";
import { Database, SqlConnection } from "../database";

/** For the tests: an unencrypted database in memory */
export const memoryDatabase = () => fileDatabase(":memory:");

/** The same in a file */
export function fileDatabase(path: string): Database {
  // Off as in SQLite on the device, Node alone has them on
  const db = new DatabaseSync(path, {
    enableForeignKeyConstraints: false,
  });
  const connection: SqlConnection = {
    exec: async (sql) => db.exec(sql),
    run: async (sql, params = []) =>
      Number(db.prepare(sql).run(...params).changes),
    all: async <T>(sql: string, params = [] as (string | number | null)[]) =>
      // Node's rows have no prototype, which the matchers tell apart
      db
        .prepare(sql)
        .all(...params)
        .map((row) => ({ ...row })) as T[],
    close: async () => db.close(),
  };
  return new Database(connection);
}
