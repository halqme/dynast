import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  decode,
  type Entry,
  type KeptRun,
  type Outcome,
  type Plan,
  RESULTS_FILE,
  resumeWith,
} from "./keep.ts";
import { logEvent, logText, sessionFolder, sessionsFolder } from "./log.ts";
import { oneLine, paint } from "./style.ts";
import { type Started, stillRunning } from "./survivors.ts";
import { question, showProgress } from "./terminal.ts";
import {
  describeChanges,
  type Files,
  gitTop,
  restoreFiles,
  snapshotFiles,
} from "./worktree.ts";

/**
 * A run and the resumes of it make a chain, and each link is an epoch. The seq of a record counts
 * within its epoch only: a step that a resume ran for real depends on nothing of an older epoch
 * that the resume did not use, so a cut in one epoch says nothing about another.
 */
type OldStep = {
  epoch: number;
  start?: number;
  end?: number;
  outcome?: Outcome;
  name?: string;
  touchesFiles?: boolean;
  /** Its result may rest on one that a resume made again, so it is of no use, as if cut off. */
  dropped?: true;
};

type OldRun = {
  graph: string;
  args: string | null;
  dynast: Started;
  steps: Map<string, OldStep>;
  processes: Started[];
  files: Files;
  /** When `files` was recorded, and whether that run was in a Git repository. */
  filesAt: { epoch: number; seq: number; git: boolean };
  /**
   * The steps cut off while others finished, whose unfinished work may be in `files`. A resume
   * goes on from those files, also after Restore, so the work stays there until the step finishes.
   */
  cutBeside: Set<string>;
  epoch: number;
  ended?: { ok: boolean };
};

export function resume(
  project: string,
  name: string | undefined,
  stop: (reason: string) => never,
): { graph: string; args: unknown[] } {
  const { folder, run } = findRun(project, name);
  const session = basename(folder);
  const running = stillRunning([run.dynast]);
  if (running.length > 0)
    throw new Error(
      `The run ${session} still goes on, as process ${run.dynast.pid}. Let it end, or stop it, before resuming it`,
    );
  const left = stillRunning(run.processes);
  if (left.length > 0)
    throw new Error(
      [
        `Processes that the run ${session} started still run, and may still change files:`,
        ...left.map(({ pid, command }) => `  ${pid}  ${oneLine(command, 10)}`),
        `Stop them before resuming it, such as with: kill ${left.map(({ pid }) => pid).join(" ")}`,
      ].join("\n"),
    );
  if (run.args === null)
    throw new Error(
      `The run ${session} was given arguments that cannot be given again`,
    );
  const args = decode(run.args) as unknown[];
  logEvent({ event: "resume", run: session });
  showProgress(`${paint("dim", `Resuming ${session}`)}\n`);
  resumeWith(new Resumption(session, run, project, stop));
  return { graph: run.graph, args };
}

function findRun(
  project: string,
  name: string | undefined,
): { folder: string; run: OldRun } {
  const parent = sessionsFolder(project);
  const own = sessionFolder();
  const runs = (existsSync(parent) ? readdirSync(parent) : [])
    .sort()
    .reverse()
    .map((session) => join(parent, session))
    .filter((folder) => folder !== own)
    .map((folder) => ({ folder, run: readRun(folder) }))
    .filter(
      (found): found is { folder: string; run: OldRun } =>
        found.run !== undefined,
    );
  const [newest] = runs;
  const found =
    name === undefined
      ? newest
      : runs.find(({ folder }) => basename(folder) === name);
  if (found === undefined)
    throw new Error(
      name === undefined
        ? `There is no run to resume in ${project}`
        : `There is no run named ${name} in ${parent}`,
    );
  if (found.run.ended?.ok) {
    const older = runs.find(({ run }) => !run.ended?.ok);
    const ended = `The run ${basename(found.folder)} ended, so there is nothing to resume`;
    throw new Error(
      name === undefined && older
        ? `${ended}. To go on with an older run, name it: dynast resume ${basename(older.folder)}`
        : ended,
    );
  }
  return found;
}

/**
 * The request box and the chat run graph after graph in one session, and each appends to its file.
 * The last graph is the one to resume, with its records alone; the processes of all still count.
 */
function readEntries(
  folder: string,
): { head: GraphEntry; entries: Entry[]; processes: Started[] } | undefined {
  let text: string;
  try {
    text = readFileSync(join(folder, RESULTS_FILE), "utf8");
  } catch {
    return undefined;
  }
  const all: Entry[] = [];
  for (const line of text.split("\n")) {
    try {
      all.push(JSON.parse(line));
    } catch {
      // The last line is cut short when the run was killed while writing it.
    }
  }
  const at = all.findLastIndex((entry) => entry.type === "graph");
  if (at === -1) return undefined;
  const processes = all.flatMap((entry) =>
    entry.type === "process"
      ? [{ pid: entry.pid, started: entry.started }]
      : [],
  );
  return {
    head: all[at] as GraphEntry,
    entries: all.slice(at + 1),
    processes,
  };
}

type GraphEntry = Extract<Entry, { type: "graph" }>;

/**
 * A resume that ends early, even at its question, holds only the results it used by then. So it is
 * read over the run it resumes, and knows what that one knew.
 */
function readRun(
  folder: string,
  seen: ReadonlySet<string> = new Set(),
): OldRun | undefined {
  const read = readEntries(folder);
  if (read === undefined) return undefined;
  const { head, entries } = read;
  const base =
    head.resumes === undefined || seen.has(head.resumes)
      ? undefined
      : readRun(
          join(dirname(folder), head.resumes),
          new Set([...seen, basename(folder)]),
        );
  const epoch = base ? base.epoch + 1 : 0;
  const run: OldRun = {
    graph: head.graph,
    args: head.args,
    dynast: { pid: head.pid, started: head.started },
    steps: new Map(base?.steps),
    processes: [...(base?.processes ?? []), ...read.processes],
    files: base ? base.files : head.files,
    filesAt: base?.filesAt ?? { epoch, seq: head.seq, git: head.git },
    cutBeside: new Set(),
    epoch,
  };
  const used = new Set<string>();
  const cuts = new Map<number, number>();
  let cutAll = false;
  for (const entry of entries) {
    if (entry.type === "kept") {
      used.add(entry.step);
      if (run.steps.get(entry.step)?.outcome === undefined)
        run.steps.set(entry.step, {
          epoch,
          start: entry.seq,
          end: entry.seq,
          outcome: outcomeOf(entry),
        });
    } else if (entry.type === "start") {
      // This resume ran the step again, as its record was of no use. What started after that
      // record ended may have used it, as the plan saw, unless this resume used it.
      const old = run.steps.get(entry.step);
      if (old === undefined) cutAll = true;
      else if (old.epoch < epoch && old.end !== undefined)
        cuts.set(old.epoch, Math.min(cuts.get(old.epoch) ?? Infinity, old.end));
      used.add(entry.step);
      run.steps.set(entry.step, {
        epoch,
        start: entry.seq,
        name: entry.name,
        touchesFiles: entry.kind !== "ask",
      });
    } else if (entry.type === "end") {
      const step = run.steps.get(entry.step);
      if (step?.epoch === epoch && step.end === undefined) {
        step.end = entry.seq;
        step.outcome = outcomeOf(entry);
      }
    } else if (entry.type === "graph end") {
      run.ended = { ok: entry.ok };
      const stopped =
        entry.stoppedBy === undefined
          ? undefined
          : run.steps.get(entry.stoppedBy);
      if (stopped && entry.stoppedBy)
        run.steps.set(entry.stoppedBy, {
          ...stopped,
          outcome: { unkept: true },
        });
    }
    if ("files" in entry) {
      run.files = entry.files;
      run.filesAt = { epoch, seq: entry.seq, git: head.git };
    }
  }
  for (const [key, step] of run.steps) {
    if (used.has(key) || step.epoch === epoch || step.end === undefined)
      continue;
    const cut = cutAll ? -Infinity : (cuts.get(step.epoch) ?? Infinity);
    if ((step.start ?? Infinity) > cut)
      run.steps.set(key, {
        epoch: step.epoch,
        start: step.start,
        dropped: true,
      });
  }
  // A step cut off while others finished left its unfinished work in the record of the files after
  // those, and in one folder nothing tells that work apart.
  const { epoch: filesEpoch, seq: filesSeq } = run.filesAt;
  for (const [key, step] of run.steps)
    if (
      step.end === undefined &&
      step.touchesFiles &&
      step.start !== undefined &&
      (base?.cutBeside.has(key) ||
        step.epoch < filesEpoch ||
        (step.epoch === filesEpoch && step.start < filesSeq))
    )
      run.cutBeside.add(key);
  return run;
}

function outcomeOf(entry: Outcome): Outcome {
  if ("value" in entry) return { value: entry.value };
  if ("error" in entry) return { error: entry.error };
  return { unkept: true };
}

class Resumption implements Plan {
  readonly files: Files;
  /** Per epoch, the seq from which on no result is used. */
  private readonly cutoffs = new Map<number, number>();
  private cutAll = false;
  private checked: Promise<void> | undefined;

  constructor(
    readonly resumes: string,
    private readonly old: OldRun,
    private readonly project: string,
    private readonly stop: (reason: string) => never,
  ) {
    this.files = old.files;
  }

  async use(
    run: KeptRun,
    step: string,
    name: string,
  ): Promise<Outcome | undefined> {
    const old = this.old.steps.get(step);
    const outcome = old?.outcome;
    const usable =
      old !== undefined &&
      outcome !== undefined &&
      !("unkept" in outcome) &&
      !this.cutAll &&
      (old.start ?? Infinity) < (this.cutoffs.get(old.epoch) ?? Infinity);
    if (usable) {
      showKept(name, outcome);
      return outcome;
    }
    if (old?.start === undefined) this.cutAll = true;
    else if (old.end !== undefined)
      this.cutoffs.set(
        old.epoch,
        Math.min(this.cutoffs.get(old.epoch) ?? Infinity, old.end),
      );
    this.checked ??= this.checkFiles(run, name).catch((error: unknown) =>
      this.stop(
        `Cannot compare the files with the run's: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    await this.checked;
    return undefined;
  }

  private async checkFiles(run: KeptRun, name: string): Promise<void> {
    const before = this.old.files;
    if (before !== null) this.tellCutBeside();
    const top = await gitTop(this.project);
    const now = top === null ? null : await snapshotFiles(top);
    if (top === null || now === null || before === null) {
      const why =
        top === null
          ? `${this.project} is not in a Git repository`
          : this.old.filesAt.git
            ? "The run could not record its files after its last finished step"
            : "The run kept no record of its files, as it was not in a Git repository";
      showProgress(
        `${why}, so Dynast cannot tell whether the files are as its last finished step left them.\n`,
      );
      await this.ask(name, ["Stop", "Go on"]);
      run.accept(now);
      return;
    }
    const changed =
      now.tree === before.tree
        ? []
        : await describeChanges(top, before.tree, now.tree);
    const moved = now.head !== before.head;
    if (changed.length === 0 && !moved) return;
    const lines = [];
    if (changed.length > 0)
      lines.push(
        "The files are not as the last finished step left them:",
        ...changed.map((line) => `  ${line}`),
      );
    if (moved)
      lines.push(
        `HEAD has moved since the last finished step, from ${short(before.head)} to ${short(now.head)}. Dynast leaves it there.`,
      );
    lines.push(
      "  Stop      Change nothing, and end. dynast resume can go on later",
      "  Go on     Go on with the files as they are",
    );
    if (changed.length > 0)
      lines.push(
        "  Restore   Put the files back as the last finished step left them, and go on. Staged and ignored files stay",
      );
    showProgress(`${lines.join("\n")}\n`);
    const choice = await this.ask(
      name,
      changed.length > 0 ? ["Stop", "Go on", "Restore"] : ["Stop", "Go on"],
    );
    if (choice === "Go on") return run.accept(now);
    showProgress(
      `The files as they were are kept in Git as tree ${now.tree}. To bring them back:\n  git restore --source=${now.tree} --worktree -- :/\n`,
    );
    await restoreFiles(top, now.tree, before.tree);
    run.accept({ tree: before.tree, head: now.head });
  }

  private tellCutBeside(): void {
    const names = new Set<string>();
    for (const key of this.old.cutBeside) {
      const { name } = this.old.steps.get(key) ?? {};
      if (name !== undefined) names.add(`“${oneLine(name, 40)}”`);
    }
    if (names.size === 0) return;
    const [one, ...more] = [...names];
    const who =
      more.length === 0
        ? `${one} was`
        : `${[one, ...more.slice(0, -1)].join(", ")} and ${more.at(-1)} were`;
    showProgress(
      `${who} cut off while other steps finished, so ${more.length === 0 ? "its" : "their"} unfinished work may already be in the files, and Restore cannot take it out.\n`,
    );
  }

  private async ask<const T extends string>(
    name: string,
    choices: readonly T[],
  ): Promise<T | "Stop"> {
    let choice: T;
    try {
      choice = await question(
        `How to go on, before “${oneLine(name, 30)}” runs`,
        choices,
        "question",
      );
    } catch (error) {
      this.stop(
        `${error instanceof Error ? error.message : String(error)}\nNothing was changed`,
      );
    }
    if (choice === "Stop")
      this.stop("Stopped. Nothing was changed. dynast resume can go on later");
    return choice;
  }
}

function showKept(name: string, outcome: Outcome): void {
  const how =
    "error" in outcome
      ? `failure kept: ${outcome.error.message}`
      : "result kept";
  const line = `↺ ${oneLine(name, how.length + 5)} · ${how}`;
  showProgress(`${paint("dim", line)}\n`);
  logText(line);
  logEvent({ event: "step kept", name });
}

function short(commit: string | null): string {
  return commit === null ? "no commit" : commit.slice(0, 12);
}
