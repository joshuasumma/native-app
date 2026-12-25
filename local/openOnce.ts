import { Database } from "./database";

/**
 * At most one open Database per name. Two would each have their own queue and
 * get in each other's transactions; and a database that is open already would
 * be handed out without the key being checked.
 */
export function openOnce(
  open: (name: string, key: string) => Promise<Database>,
) {
  const opened = new Map<
    string,
    { key: string; database: Promise<Database> }
  >();

  return async function get(name: string, key: string): Promise<Database> {
    const entry = opened.get(name);
    if (!entry) {
      const added = { key, database: open(name, key) };
      opened.set(name, added);
      // The key goes with it: locking must not leave it in memory
      const forget = () => {
        if (opened.get(name) === added) opened.delete(name);
      };
      try {
        const database = await added.database;
        database.onClose(forget);
        return database;
      } catch (error) {
        forget();
        throw error;
      }
    }
    const database = await entry.database;
    if (database.isClosed) {
      // A failed close must not block opening for good
      await database.close().catch(() => {});
      return get(name, key);
    }
    if (entry.key !== key) throw new Error("Not the key of this database");
    return database;
  };
}
