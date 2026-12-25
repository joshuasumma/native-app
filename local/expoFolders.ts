import { Directory, File } from "expo-file-system";
import { Platform } from "react-native";
import { Folders } from "./BackupService";

/** Folders the user picks, anywhere the system offers */
export const deviceFolders: Folders = {
  pick: async () => {
    try {
      return (await Directory.pickDirectoryAsync()).uri;
    } catch {
      // Cancelled
      return null;
    }
  },
  write: async (folder, name, content) => {
    const directory = new Directory(folder);
    for (const entry of directory.list()) {
      if (entry instanceof File && entry.name === name) entry.delete();
    }
    const file = directory.createFile(name, "application/octet-stream");
    file.write(content);
    if ((await file.text()) !== content) {
      throw new Error("The file was not stored completely");
    }
  },
  // Android remembers the permission; iOS forgets it with the app
  keepsAccess: Platform.OS === "android",
};

/** The text of a file the user picks, null if they cancel */
export async function pickTextFile(): Promise<string | null> {
  const picked = await File.pickFileAsync();
  return picked.canceled ? null : picked.result.text();
}
