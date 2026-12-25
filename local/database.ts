/**
 * The little the stores need from SQLite: expo-sqlite on the device, Node's
 * built-in SQLite in the tests.
 */

export type SqlValue = string | number | null;

export interface SqlConnection {
  /** Statements without parameters and results */
  exec(sql: string): Promise<void>;
  /** Returns the number of changed rows */
  run(sql: string, params?: SqlValue[]): Promise<number>;
  all<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
  close(): Promise<void>;
}

/**
 * One connection, one user at a time. expo-sqlite's own exclusive transaction
 * opens a second connection, which would not have the encryption key; without
 * any lock a read in between would see half a commit.
 */
export class Database {
  private last: Promise<unknown> = Promise.resolve();
  private closing: Promise<void> | null = null;
  private readonly closeListeners: (() => void)[] = [];

  constructor(private readonly connection: SqlConnection) {}

  get isClosed() {
    return this.closing !== null;
  }

  /** Runs `listener` once the database has been closed, or failed to */
  onClose(listener: () => void) {
    this.closeListeners.push(listener);
  }

  /** For locking: after what is running, and nothing afterwards */
  close(): Promise<void> {
    if (!this.closing) {
      this.closing = this.last
        .then(() => this.connection.close())
        .finally(() => this.closeListeners.forEach((listener) => listener()));
      this.last = this.closing.catch(() => {});
    }
    return this.closing;
  }

  /** Runs `work` once everything asked for before is done */
  use<T>(work: (connection: SqlConnection) => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(new Error("The database is closed"));
    }
    const result = this.last.then(() => work(this.connection));
    this.last = result.catch(() => {});
    return result;
  }

  /** All of `work` or nothing */
  transaction<T>(work: (connection: SqlConnection) => Promise<T>): Promise<T> {
    return this.use((connection) => inTransaction(connection, work));
  }
}

export async function inTransaction<T>(
  connection: SqlConnection,
  work: (connection: SqlConnection) => Promise<T>,
): Promise<T> {
  await connection.exec("BEGIN IMMEDIATE");
  try {
    const result = await work(connection);
    await connection.exec("COMMIT");
    return result;
  } catch (error) {
    // SQLite may have rolled back by itself, e.g. on a full disk: the first
    // error is the one to report
    await connection.exec("ROLLBACK").catch(() => {});
    throw error;
  }
}
