import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export function folderFor(cwd: string | undefined, worker: string): string {
  if (cwd === undefined) return process.cwd();
  const folder = resolve(cwd.replace(/^~(?=\/|$)/, homedir()));
  if (!existsSync(folder) || !statSync(folder).isDirectory())
    throw new Error(`There is no folder ${cwd} for ${worker} to work in`);
  return folder;
}
