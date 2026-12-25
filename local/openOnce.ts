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
      const database = open(name, key);
      opened.set(name, { key, database });
      try {
        return await database;
      } catch (error) {
        opened.delete(name);
        throw error;
      }
    }
    const database = await entry.database;
    if (database.isClosed) {
      await database.close();
      if (opened.get(name) === entry) opened.delete(name);
      return get(name, key);
    }
    if (entry.key !== key) throw new Error("Not the key of this database");
    return database;
  };
}
