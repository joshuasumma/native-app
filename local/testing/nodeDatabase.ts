/// <reference types="node" />
// eslint-disable-next-line import/no-unresolved -- built into Node, newer than the rule knows
import { DatabaseSync } from "node:sqlite";
import { Database, SqlConnection } from "../database";

/** For the tests: an unencrypted database in memory */
export function memoryDatabase(): Database {
  const db = new DatabaseSync(":memory:");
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
  };
  return new Database(connection);
}
