import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type RunOptions = { index?: string; input?: string | Uint8Array };

export function recordWorkingTree(top: string): Promise<string> {
  return withIndex(async (index) => {
    const own = resolve(
      top,
      await gitLine(top, ["rev-parse", "--git-path", "index"]),
    );
    if (existsSync(own)) {
      // Git reads a file again when it is not older than the index, so the copy must not look newer.
      const written = Math.floor(statSync(own).mtimeMs / 1000);
      copyFileSync(own, index);
      utimesSync(index, written, written);
    }
    await gitText(top, ["add", "-A"], { index });
    return gitLine(top, ["write-tree"], { index });
  });
}

export async function withIndex<T>(
  use: (index: string) => Promise<T>,
): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), "dynast-index-"));
  const clean = () => rmSync(folder, { recursive: true, force: true });
  // Ctrl+C exits without reaching the finally below.
  process.once("exit", clean);
  try {
    return await use(join(folder, "index"));
  } finally {
    process.off("exit", clean);
    clean();
  }
}

export async function changedEntries(top: string, from: string, to: string) {
  const out = await gitText(top, [
    "diff-tree",
    "-r",
    "--raw",
    "-z",
    "--no-renames",
    from,
    to,
  ]);
  const entries = new Map<string, { old: Entry; now: Entry }>();
  for (const [, oldMode, mode, oldId, id, path] of out.matchAll(
    /:(\d+) (\d+) (\w+) (\w+) \w+\0([^\0]+)\0/g,
  ))
    entries.set(path!, {
      old: { mode: oldMode!, id: oldId! },
      now: { mode: mode!, id: id! },
    });
  return entries;
}

export async function countLines(top: string, from: string, to: string) {
  const out = await gitText(top, [
    "diff-tree",
    "-r",
    "--numstat",
    "-z",
    "--no-renames",
    from,
    to,
  ]);
  const counts = new Map<
    string,
    { added: number | null; removed: number | null }
  >();
  for (const [, added, removed, path] of out.matchAll(
    /(\d+|-)\t(\d+|-)\t([^\0]+)\0/g,
  ))
    counts.set(
      path!,
      added === "-"
        ? { added: null, removed: null }
        : { added: Number(added), removed: Number(removed) },
    );
  return counts;
}

export async function runGit(
  cwd: string,
  args: string[],
  options: RunOptions = {},
) {
  const { index, input } = options;
  const child = Bun.spawn(["git", ...args], {
    cwd,
    env: { ...process.env, ...(index && { GIT_INDEX_FILE: index }) },
    stdin:
      input === undefined
        ? "ignore"
        : typeof input === "string"
          ? new TextEncoder().encode(input)
          : input,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { ok: code === 0, out, err };
}

export async function gitText(
  cwd: string,
  args: string[],
  options?: RunOptions,
) {
  const { ok, out, err } = await runGit(cwd, args, options);
  if (!ok) throw new Error(`git ${args.join(" ")} failed: ${err.trim()}`);
  return decode(out);
}

export type Entry = { mode: string; id: string };

export async function gitLine(
  cwd: string,
  args: string[],
  options?: RunOptions,
) {
  return (await gitText(cwd, args, options)).trim();
}

export function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
