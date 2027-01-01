import { folderFor } from "./folder.ts";
import {
  changedEntries,
  type Entry,
  countLines,
  decode,
  gitLine,
  gitText,
  recordWorkingTree,
  runGit,
  withIndex,
} from "./git-core.ts";
import { streamAndCollect } from "./process.ts";
import { keepPlainLines, showStep } from "./progress.ts";
import { runStep } from "../graph/step.ts";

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
