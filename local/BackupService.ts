import { ADOPTED_AT, SqliteStore } from "./SqliteStore";

/**
 * Backups of the device: on demand into a folder, automatically into a chosen
 * one, and a reminder when changes are only on the phone for too long.
 */

export const REMIND_AFTER_DAYS = 7;

export interface Folders {
  /** Null if the user cancels */
  pick(): Promise<string | null>;
  /** Replaces a file of that name, and fails unless it reads back the same */
  write(folder: string, name: string, content: string): Promise<void>;
  // Whether a picked folder can still be written to after a restart
  keepsAccess: boolean;
}

export interface BackupPorts {
  store: SqliteStore;
  /** The encrypted file for this content */
  seal: (text: string) => Promise<string>;
  folders: Folders;
  now?: () => Date;
}

export interface BackupStatus {
  lastAt: Date | null;
  // Changes that are in no backup yet
  changed: boolean;
  // They have been for too long
  due: boolean;
  automatic: "on" | "off" | "unsupported";
}

const stamp = (date: Date) =>
  date.toISOString().slice(0, 16).replace("T", "_").replace(":", "");

export class BackupService {
  private last: Promise<unknown> = Promise.resolve();
  private readonly now: () => Date;

  constructor(private readonly ports: BackupPorts) {
    this.now = ports.now ?? (() => new Date());
  }

  async status(): Promise<BackupStatus> {
    const { store, folders } = this.ports;
    const at = await store.getSetting("backup.at");
    const first = await store.firstChangeAfter(await this.savedSeq());
    const age = first ? this.now().getTime() - first.getTime() : 0;
    return {
      lastAt: at ? new Date(at) : null,
      changed: await this.isChanged(),
      due: age >= REMIND_AFTER_DAYS * 86_400_000,
      automatic: !folders.keepsAccess
        ? "unsupported"
        : (await store.getSetting("backup.folder"))
          ? "on"
          : "off",
    };
  }

  /** False if no folder was picked */
  saveToFolder(): Promise<boolean> {
    return this.oneAtATime(async () => {
      const folder = await this.ports.folders.pick();
      if (!folder) return false;
      await this.save(folder, `daex-${stamp(this.now())}.daexbackup`);
      return true;
    });
  }

  /** Readable by anyone: only on the user's explicit wish */
  exportOpen(): Promise<boolean> {
    return this.oneAtATime(async () => {
      const folder = await this.ports.folders.pick();
      if (!folder) return false;
      const { data } = await this.ports.store.exportData();
      const name = `daex-export-${stamp(this.now())}.json`;
      await this.ports.folders.write(folder, name, JSON.stringify(data));
      return true;
    });
  }

  /** Saves right away, so that a folder that cannot be written is noticed */
  startAutomatic(): Promise<boolean> {
    return this.oneAtATime(async () => {
      const folder = await this.ports.folders.pick();
      if (!folder) return false;
      await this.saveAutomatic(folder);
      await this.ports.store.setSetting("backup.folder", folder);
      return true;
    });
  }

  stopAutomatic(): Promise<void> {
    return this.oneAtATime(() =>
      this.ports.store.setSetting("backup.folder", null),
    );
  }

  /** Does nothing without a chosen folder or without changes */
  copyIfChanged(): Promise<void> {
    return this.oneAtATime(async () => {
      const folder = await this.ports.store.getSetting("backup.folder");
      if (!folder) return;
      if (await this.isChanged()) await this.saveAutomatic(folder);
    });
  }

  /** Two files in turn: one is whole even if writing the other stops */
  private async saveAutomatic(folder: string) {
    const { store } = this.ports;
    const next = (await store.getSetting("backup.slot")) === "1" ? "2" : "1";
    await this.save(folder, `daex-auto-${next}.daexbackup`);
    await store.setSetting("backup.slot", next);
  }

  private async save(folder: string, name: string) {
    const { store, seal, folders } = this.ports;
    const { data, lastSeq } = await store.exportData();
    await folders.write(folder, name, await seal(JSON.stringify(data)));
    await store.setSetting("backup.seq", String(lastSeq));
    await store.setSetting("backup.at", data.exportedAt);
  }

  /** Here, or by the sync */
  private async isChanged() {
    const { store } = this.ports;
    if (await store.firstChangeAfter(await this.savedSeq())) return true;
    const adoptedAt = await store.getSetting(ADOPTED_AT);
    const savedAt = await store.getSetting("backup.at");
    // Both ISO; the same moment may have been too late for the backup
    return adoptedAt !== null && adoptedAt >= (savedAt ?? "");
  }

  private async savedSeq() {
    return Number((await this.ports.store.getSetting("backup.seq")) ?? 0);
  }

  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const result = this.last.then(work);
    this.last = result.catch(() => {});
    return result;
  }
}
