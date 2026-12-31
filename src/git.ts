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
import { folderFor } from "./folder.ts";
import { streamAndCollect } from "./process.ts";
import { keepPlainLines, showStep } from "./progress.ts";
import { runStep } from "./step.ts";

export type GitStepOptions = {
  /** The name of the step's box in the chart. Keep it constant. */
  name?: string;
  /**
   * A folder in the repository or worktree to use, with the same meaning as for `agent`. The step
   * is about the whole worktree, also when this is a folder inside it.
   */
  cwd?: string;
};

export type GitCommitOptions = GitStepOptions & {
  /** The subject line. */
  title: string;
  /** The body of the message. */
  details?: string;
  /** Commits mixed files as they were when the changes were read, a person's lines included. */
  whole?: boolean;
  /** `false` makes the commit unsigned. Without it, the person's Git settings decide. */
  sign?: false;
};

export type GitFile = {
  /** From the top of the repository. */
  path: string;
  /** Lines added, or null for a binary file. */
  added: number | null;
  /** Lines removed, or null for a binary file. */
  removed: number | null;
  /**
   * Whether the work builds on lines that a person had changed but not committed, so that it
   * cannot be committed alone. Work on lines that were committed after the snapshot counts too.
   */
  mixed: boolean;
};

/** What `git.changesSince` read. `git diff <from> <to>` shows it. */
export type GitChanges = {
  from: string;
  to: string;
  /** The changed files that HEAD does not hold yet. */
  files: GitFile[];
  /** The commit that was checked out. */
  head: string;
  /** The top folder of the worktree that the changes are in. */
  cwd: string;
};

/** Steps that commit what the graph's agents changed, and nothing that a person had left unfinished. */
export const git = {
  /**
   * Records the working tree, untracked files included, and returns an ID for `changesSince`.
   * Changes no file, and nothing that is staged. Ignored files are not recorded.
   */
  snapshot(options: GitStepOptions = {}): Promise<string> {
    return gitStep(
      options.name ?? "Record the working tree",
      async () => {
        const { top } = await openRepository(options.cwd);
        return recordWorkingTree(top);
      },
      [""],
      { snapshot: options },
    );
  },

  /**
   * Reads what changed in the working tree since a snapshot, or since "HEAD" for all uncommitted
   * changes. `dynast check` follows separate work, mixed work, and no files.
   */
  changesSince(
    before: string,
    options: GitStepOptions = {},
  ): Promise<GitChanges> {
    return gitStep(
      options.name ?? "Read the changes",
      async () => {
        const changes = await readChanges(before, options.cwd);
        keepPlainLines(describeFiles(changes.files));
        return changes;
      },
      [exampleChanges(false), exampleChanges(true), exampleChanges()],
      { changesSince: before, options },
    );
  },

  /**
   * Commits the changes on top of HEAD, and returns the new commit's ID. Hooks run as usual.
   * Throws when a file is mixed, unless `whole` is true, when there is nothing to commit, and when
   * HEAD has moved since the changes were read. Without `cwd`, uses the folder they came from.
   */
  commit(changes: GitChanges, options: GitCommitOptions): Promise<string> {
    return gitStep(
      options.name ?? "Commit",
      () => commitChanges(changes, options),
      [""],
      { commit: changes, options },
    );
  },
};

function gitStep<T>(
  name: string,
  run: () => Promise<T>,
  cases: T[],
  given: Record<string, unknown>,
) {
  return runStep(name, () => showStep(name, run), cases, "step", { given });
}

function exampleChanges(mixed?: boolean): GitChanges {
  const files =
    mixed === undefined
      ? []
      : [{ path: "a file", added: 1, removed: 0, mixed }];
  return { from: "", to: "", files, head: "", cwd: "" };
}

function describeFiles(files: GitFile[]): string[] {
  if (files.length === 0) return ["No changes"];
  const counts = files.map(({ added, removed }) =>
    added === null ? "binary" : `+${added} −${removed}`,
  );
  const width = Math.max(...counts.map((count) => count.length));
  return files.map(
    ({ path, mixed }, i) =>
      `${counts[i]!.padEnd(width)}  ${path}${mixed ? " (mixed with uncommitted lines)" : ""}`,
  );
}

async function readChanges(
  before: string,
  cwd: string | undefined,
): Promise<GitChanges> {
  const { top, head } = await openRepository(cwd);
  const from = await revParse(top, `${before}^{tree}`);
  const to = await recordWorkingTree(top);
  const [work, counts] = await Promise.all([
    applyToHead({ cwd: top, head, from, to }),
    countLines(top, from, to),
  ]);
  const files = [...work].map(([path, { alone }]) => ({
    path,
    ...(counts.get(path) ?? { added: null, removed: null }),
    mixed: alone === "mixed",
  }));
  return { from, to, files, head, cwd: top };
}

async function commitChanges(
  changes: GitChanges,
  { title, details, whole, sign, cwd }: GitCommitOptions,
): Promise<string> {
  if (!title.trim()) throw new Error("The commit has no title");
  const { top, head } = await openRepository(cwd ?? changes.cwd);
  await requireNothingUnfinished(top);
  if (head !== changes.head)
    throw new Error(
      "HEAD has moved since the changes were read, so they must be read again",
    );
  const chosen = new Set(changes.files.map(({ path }) => path));
  const work = [...(await applyToHead(changes))].filter(([path]) =>
    chosen.has(path),
  );
  if (work.length === 0) throw new Error("There is nothing to commit");
  const mixed = work
    .filter(([, { alone }]) => alone === "mixed")
    .map(([path]) => path);
  if (mixed.length > 0 && !whole)
    throw new Error(
      `The work builds on uncommitted lines, so it cannot be committed alone, in ${mixed.join(", ")}`,
    );
  await withIndex(async (index) => {
    await gitText(top, ["read-tree", head], { index });
    const entries = work.map(([path, { alone, now }]) => ({
      path,
      ...(alone === "mixed" ? now : alone),
    }));
    await gitText(
      top,
      ["update-index", "--add", "--replace", "-z", "--index-info"],
      {
        index,
        input: entries
          .map(({ mode, id, path }) => `${mode} ${id}\t${path}\0`)
          .join(""),
      },
    );
    const { ok, all } = await streamAndCollect(
      [
        "git",
        "commit",
        "--quiet",
        ...(sign === false ? ["--no-gpg-sign"] : []),
        "-m",
        title,
        ...(details?.trim() ? ["-m", details] : []),
      ],
      "dim",
      { cwd: top, env: { ...process.env, GIT_INDEX_FILE: index } },
    );
    if (!ok) throw new Error(`git commit failed: ${all.trim().slice(-2000)}`);
  });
  const commit = await revParse(top, "HEAD");
  await unstageCommitted(top, head, commit);
  return commit;
}

async function unstageCommitted(top: string, head: string, commit: string) {
  const committed = await changedEntries(top, head, commit);
  try {
    await gitText(
      top,
      [
        "--literal-pathspecs",
        "reset",
        "--quiet",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { input: [...committed.keys()].join("\0") },
    );
  } catch (error) {
    throw new Error(
      `Made commit ${commit}, but could not update the staged files. ${(error as Error).message}`,
      { cause: error },
    );
  }
}

/** `git commit` would conclude these, with the files of the work alone. */
async function requireNothingUnfinished(top: string) {
  for (const [ref, what] of [
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
  ] as const)
    if ((await runGit(top, ["rev-parse", "--quiet", "--verify", ref])).ok)
      throw new Error(
        `Finish or abort the ${what} in ${top} before the commit`,
      );
}

type Entry = { mode: string; id: string };

const isSame = (a: Entry, b: Entry) => a.mode === b.mode && a.id === b.id;

async function applyToHead({
  cwd: top,
  head,
  from,
  to,
}: Omit<GitChanges, "files">) {
  const [work, uncommitted] = await Promise.all([
    changedEntries(top, from, to),
    changedEntries(top, head, to),
  ]);
  const applied = new Map<string, { alone: Entry | "mixed"; now: Entry }>();
  await withIndex(async (index) => {
    for (const [path, { old, now }] of work) {
      const inHead = uncommitted.get(path)?.old;
      if (!inHead) continue;
      const alone = isSame(old, inHead)
        ? now
        : await mergeIntoHead(top, index, head, from, to, path);
      if (alone !== "mixed" && isSame(alone, inHead)) continue;
      applied.set(path, { alone, now });
    }
  });
  return applied;
}

async function mergeIntoHead(
  top: string,
  index: string,
  head: string,
  from: string,
  to: string,
  path: string,
): Promise<Entry | "mixed"> {
  await gitText(top, ["read-tree", head], { index });
  const patch = await runGit(top, [
    "--literal-pathspecs",
    "diff-tree",
    "-r",
    "-p",
    "--binary",
    "--full-index",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    from,
    to,
    "--",
    path,
  ]);
  if (!patch.ok) throw new Error(`git diff-tree failed: ${patch.err.trim()}`);
  const { ok } = await runGit(
    top,
    ["apply", "--cached", "--3way", "--whitespace=nowarn"],
    { index, input: patch.out },
  );
  if (!ok) return "mixed";
  const listed = await gitText(
    top,
    ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", path],
    { index },
  );
  for (const record of listed.split("\0")) {
    const [, mode, id, name] = /^(\S+) (\S+) 0\t(.*)$/s.exec(record) ?? [];
    if (mode && id && name === path) return { mode, id };
  }
  return { mode: "000000", id: "0".repeat(head.length) };
}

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

async function openRepository(cwd: string | undefined) {
  const folder = folderFor(cwd, "Git");
  const found = await runGit(folder, ["rev-parse", "--show-toplevel"]);
  if (!found.ok)
    throw new Error(`Git cannot use the folder ${folder}: ${found.err.trim()}`);
  const top = decode(found.out).replace(/\n$/, "");
  const head = await runGit(top, ["rev-parse", "--quiet", "--verify", "HEAD"]);
  if (!head.ok)
    throw new Error(`The repository in ${top} needs a first commit`);
  return { top, head: decode(head.out).trim() };
}

function revParse(top: string, name: string) {
  return gitLine(top, ["rev-parse", "--verify", name]);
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
  const counts = new Map<string, Pick<GitFile, "added" | "removed">>();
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

type RunOptions = { index?: string; input?: string | Uint8Array };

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

async function gitLine(cwd: string, args: string[], options?: RunOptions) {
  return (await gitText(cwd, args, options)).trim();
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
