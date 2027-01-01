import { lstatSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  changedEntries,
  countLines,
  gitText,
  recordWorkingTree,
  runGit,
  withIndex,
} from "./git-core.ts";

export type Files = { tree: string; head: string | null } | null;

const NONE = "000000";
const SUBMODULE = "160000";

export async function gitTop(folder: string): Promise<string | null> {
  const found = await runGit(folder, ["rev-parse", "--show-toplevel"]);
  return found.ok ? new TextDecoder().decode(found.out).trim() : null;
}

export async function snapshotFiles(top: string): Promise<Files> {
  const [tree, head] = await Promise.all([
    recordWorkingTree(top),
    runGit(top, ["rev-parse", "--quiet", "--verify", "HEAD"]),
  ]);
  return {
    tree,
    head: head.ok ? new TextDecoder().decode(head.out).trim() : null,
  };
}

export async function describeChanges(
  top: string,
  from: string,
  to: string,
): Promise<string[]> {
  const [entries, counts] = await Promise.all([
    changedEntries(top, from, to),
    countLines(top, from, to),
  ]);
  const files = [...entries].map(([path, { old, now }]) => {
    const count = counts.get(path);
    return {
      path,
      count:
        count === undefined || count.added === null
          ? "binary"
          : `+${count.added} −${count.removed}`,
      what:
        old.mode === NONE
          ? " (new)"
          : now.mode === NONE
            ? " (deleted)"
            : old.mode !== now.mode
              ? ` (mode ${old.mode} → ${now.mode})`
              : "",
    };
  });
  const width = Math.max(0, ...files.map(({ count }) => count.length));
  return files.map(
    ({ path, count, what }) => `${count.padEnd(width)}  ${path}${what}`,
  );
}

export async function restoreFiles(
  top: string,
  present: string,
  wanted: string,
): Promise<void> {
  const changes = [...(await changedEntries(top, wanted, present))].filter(
    ([, { old, now }]) => old.mode !== SUBMODULE && now.mode !== SUBMODULE,
  );
  for (const [path, { old }] of changes) {
    if (old.mode !== NONE) continue;
    rmSync(join(top, path), { force: true });
    removeEmptyFolders(top, dirname(path));
  }
  const write = changes
    .filter(
      ([path, { old, now }]) =>
        old.mode !== NONE && (now.mode !== NONE || !exists(join(top, path))),
    )
    .map(([path]) => path);
  if (write.length === 0) return;
  await withIndex(async (index) => {
    await gitText(top, ["read-tree", wanted], { index });
    await gitText(top, ["checkout-index", "--force", "-z", "--stdin"], {
      index,
      input: write.map((path) => `${path}\0`).join(""),
    });
  });
}

export async function missingFiles(
  top: string,
  present: string,
  wanted: string,
): Promise<string[]> {
  return [...(await changedEntries(top, wanted, present))]
    .filter(([, { old, now }]) => now.mode === NONE && old.mode !== SUBMODULE)
    .map(([path]) => path);
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function removeEmptyFolders(top: string, folder: string): void {
  for (let at = folder; at !== "." && at !== "/"; at = dirname(at)) {
    try {
      rmdirSync(join(top, at));
    } catch {
      return;
    }
  }
}
