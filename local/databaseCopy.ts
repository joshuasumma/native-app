/**
 * The copy a database gets before an update changes it: `<name>.v<version>`.
 * It is there for one start only. Kept longer, it would hold what the user has
 * deleted since (decision 0006).
 */

export interface CopyPorts {
  /** The names of the files next to the database */
  list(): string[];
  /** No error if it is not there */
  remove(file: string): Promise<void>;
  /** Moves `from` over `to`, which may exist */
  replace(from: string, to: string): Promise<void>;
  /** Writes the open database into a new file */
  write(file: string): Promise<void>;
  /** Fails unless the file opens with the key, is whole and of this version */
  check(file: string, version: number): Promise<void>;
}

const JOURNALS = ["-journal", "-wal", "-shm"];

/** An older copy goes only once the new one is there and has been checked */
export async function keepCopy(
  ports: CopyPorts,
  database: string,
  version: number,
): Promise<void> {
  const copy = `${database}.v${version}`;
  const next = `${copy}.new`;
  const drop = async () => {
    for (const suffix of ["", ...JOURNALS]) await ports.remove(next + suffix);
  };
  // Left over from an update that did not finish
  await drop();
  try {
    await ports.write(next);
    await ports.check(next, version);
    await ports.replace(next, copy);
  } catch (error) {
    // The first error is the one to report
    await drop().catch(() => {});
    throw error;
  }
}

/** For a start that found the database up to date: the update has worked */
export async function removeCopies(
  ports: Pick<CopyPorts, "list" | "remove">,
  database: string,
): Promise<void> {
  for (const file of ports.list()) {
    if (!file.startsWith(`${database}.v`)) continue;
    const rest = file.slice(database.length);
    if (/^\.v\d+(\.new)?(-journal|-wal|-shm)?$/.test(rest)) {
      await ports.remove(file);
    }
  }
}
