import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type Conversation,
  decode,
  type Earlier,
  type Entry,
  type KeptRun,
  type Outcome,
  type Plan,
  RESULTS_FILE,
  resumeWith,
  TIMEOUT,
} from "./keep.ts";
import { logEvent, logText, sessionFolder, sessionsFolder } from "./log.ts";
import { oneLine, paint } from "../terminal/style.ts";
import { type Started, stillRunning } from "./survivors.ts";
import { question, showProgress } from "../terminal/terminal.ts";
import {
  describeChanges,
  type Files,
  gitTop,
  missingFiles,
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
  stopped?: true;
  session?: Conversation;
  /** Restore took away the work that its conversation tells of. */
  workGone?: true;
  /** For a step that a resume began and did not end: the cuts to make once it ends. */
  cuts?: Cuts;
  within?: string;
  /** When the graph last got its result, for real or from the record. */
  gotAt?: Moment;
};

type Moment = { epoch: number; seq: number };

function isBefore(a: OldStep, b: OldStep): boolean {
  if (!a.gotAt || !b.gotAt || a.within !== b.within) return false;
  return (a.gotAt.epoch - b.gotAt.epoch || a.gotAt.seq - b.gotAt.seq) < 0;
}

/** Stopped by the graph, and so because of what it got before. A timeout rests on nothing else. */
function wasCalledOff({ outcome }: OldStep): boolean {
  const by = outcome && "stopped" in outcome ? outcome.stopped : undefined;
  return by !== undefined && by !== TIMEOUT;
}

/** How long to wait for a step that ended earlier and that the graph may no longer ask for. */
const QUIET_LOOKS = 20;
const LOOK_MS = 25;

/** Per epoch, the seq from which on a result may rest on a step that ran again. */
type Cuts = Map<number, number>;

/**
 * What a step that runs for real makes useless once it ends: in the epoch of its old record, what
 * started after that record ended, and when it is new, all of the older epochs. Not before it ends,
 * as what the graph asks for while it runs, such as in parallel, cannot rest on it.
 */
function cutsBy(old: OldStep | undefined, epoch: number): Cuts {
  if (old === undefined)
    return new Map(
      Array.from({ length: epoch }, (_, each) => [each, -Infinity]),
    );
  const cuts: Cuts = new Map(old.cuts);
  if (old.end !== undefined && old.epoch < epoch) cuts.set(old.epoch, old.end);
  return cuts;
}

function cut(cuts: Cuts, more: Cuts | undefined): void {
  for (const [epoch, seq] of more ?? [])
    cuts.set(epoch, Math.min(cuts.get(epoch) ?? Infinity, seq));
}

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
  chain: string[];
  ended?: { ok: boolean };
};

export function resume(
  project: string,
  name: string | undefined,
  stop: (reason: string) => never,
): { graph: string; args: unknown[] } {
  const { folder, run, runs } = findRun(project, name);
  const session = basename(folder);
  const running = stillRunning([run.dynast]);
  if (running.length > 0)
    throw new Error(
      `The run ${session} still goes on, as process ${run.dynast.pid}. Let it end, or stop it, before resuming it`,
    );
  const family = holdChain(dirname(folder), session, run, runs);
  const left = stillRunning(family.flatMap(({ run }) => run.processes));
  if (left.length > 0)
    throw new Error(
      [
        `Processes that the run ${session}, or a resume of the same run, started still run, and may still change files:`,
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

type FoundRun = { folder: string; run: OldRun };

function findRun(
  project: string,
  name: string | undefined,
): FoundRun & { runs: FoundRun[] } {
  const parent = sessionsFolder(project);
  const own = sessionFolder();
  const runs = (existsSync(parent) ? readdirSync(parent) : [])
    .sort()
    .reverse()
    .map((session) => join(parent, session))
    .filter((folder) => folder !== own)
    .map((folder) => ({ folder, run: readRun(folder) }))
    .filter((found): found is FoundRun => found.run !== undefined);
  // A run and every resume of it, also two that went on with the same run, are one family, known
  // by the run they all go back to. Once one of them ended well, the work of all is done.
  const rootOf = ({ folder, run }: FoundRun) =>
    run.chain[0] ?? basename(folder);
  const resumed = new Set<string>();
  const finishedBy = new Map<string, string>();
  for (const found of runs) {
    for (const earlier of found.run.chain.slice(0, -1)) resumed.add(earlier);
    // The newest come first, so the one that is left is the first that ended well.
    if (found.run.ended?.ok)
      finishedBy.set(rootOf(found), basename(found.folder));
  }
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
  const session = basename(found.folder);
  const root = rootOf(found);
  const by = finishedBy.get(root);
  if (by !== undefined) {
    const why =
      by === session
        ? `The run ${session} ended`
        : by === root
          ? `The run ${root} ended, and ${session} went on with it`
          : root === session
            ? `The resume ${by} finished the run ${session}`
            : `The resume ${by} finished the run ${root}, which ${session} went on with too`;
    const older = runs.find(
      (other) =>
        !resumed.has(basename(other.folder)) && !finishedBy.has(rootOf(other)),
    );
    throw new Error(
      name === undefined && older
        ? `${why}, so there is nothing to resume. To go on with an older run, name it: dynast resume ${basename(older.folder)}`
        : `${why}, so there is nothing to resume`,
    );
  }
  return { ...found, runs };
}

/** Returns the first run and every resume of it. */
function holdChain(
  parent: string,
  session: string,
  run: OldRun,
  runs: readonly FoundRun[],
): FoundRun[] {
  const [root = session] = run.chain;
  const family = runs.filter(({ run }) => run.chain.includes(root));
  for (const { folder, run: other } of family) {
    if (basename(folder) === session) continue;
    const [going] = stillRunning([other.dynast]);
    if (going)
      throw new Error(
        `The resume ${basename(folder)} of the same run still goes on, as process ${going.pid}. Let it end, or stop it, before resuming ${session}`,
      );
  }
  const file = openSync(join(parent, root, RESULTS_FILE), "r");
  if (lockNow(file)) return family;
  closeSync(file);
  throw new Error(
    `Another resume of the same run has just started. Let it end, or stop it, before resuming ${session}`,
  );
}

/** flock, which Bun has no call for. Without it, only a resume that wrote its record is seen. */
function lockNow(file: number): boolean {
  let flock: ((fd: number, operation: number) => number) | undefined;
  try {
    const library =
      process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    flock = dlopen(library, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    }).symbols.flock;
  } catch {
    return true;
  }
  const LOCK_EX = 2;
  const LOCK_NB = 4;
  return flock(file, LOCK_EX | LOCK_NB) === 0;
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
      ? [
          {
            pid: entry.pid,
            started: entry.started,
            ...(entry.group && { group: entry.group }),
          },
        ]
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
    chain: [...(base?.chain ?? []), basename(folder)],
  };
  const used = new Set<string>();
  const ranAgain: OldStep[] = [];
  const cuts: Cuts = new Map();
  let failedLast: string[] = [];
  for (const entry of entries) {
    if (entry.type === "kept" || entry.type === "start") failedLast = [];
    if (entry.type === "end" && "error" in entry) failedLast.push(entry.step);
    if (entry.type === "kept") {
      used.add(entry.step);
      const old = run.steps.get(entry.step);
      const gotAt = { epoch, seq: entry.seq };
      run.steps.set(
        entry.step,
        old?.outcome === undefined
          ? {
              epoch,
              start: entry.seq,
              end: entry.seq,
              outcome: outcomeOf(entry),
              within: old?.within,
              gotAt,
            }
          : { ...old, gotAt },
      );
    } else if (entry.type === "start") {
      const old = run.steps.get(entry.step);
      used.add(entry.step);
      if (old) ranAgain.push(old);
      run.steps.set(entry.step, {
        epoch,
        start: entry.seq,
        within: entry.within,
        name: entry.name,
        touchesFiles: entry.kind !== "ask",
        cuts: cutsBy(old, epoch),
        ...(old?.session &&
          !old.dropped && { session: old.session, workGone: old.workGone }),
      });
    } else if (entry.type === "session") {
      const step = run.steps.get(entry.step);
      if (step?.epoch === epoch) {
        delete step.workGone;
        if (entry.session) step.session = entry.session;
        else delete step.session;
      }
    } else if (entry.type === "end") {
      const step = run.steps.get(entry.step);
      if (step?.epoch === epoch && step.end === undefined) {
        step.end = entry.seq;
        step.gotAt = { epoch, seq: entry.seq };
        step.outcome = outcomeOf(entry);
        cut(cuts, step.cuts);
        delete step.cuts;
      }
    } else if (entry.type === "graph end") {
      run.ended = { ok: entry.ok };
      runAgain(run, [entry.stoppedBy ?? []].flat());
    } else if (entry.type === "files" && entry.restored) {
      for (const [key, step] of run.steps)
        if (step.session) run.steps.set(key, { ...step, workGone: true });
    }
    if ("files" in entry) {
      run.files = entry.files;
      run.filesAt = { epoch, seq: entry.seq, git: head.git };
    }
  }
  // Cut off before the graph could end by them, or go on from them.
  if (run.ended === undefined) runAgain(run, failedLast);
  for (const [key, step] of run.steps) {
    if (used.has(key) || step.epoch === epoch || step.end === undefined)
      continue;
    if (
      (step.start ?? Infinity) > (cuts.get(step.epoch) ?? Infinity) ||
      (wasCalledOff(step) && ranAgain.some((other) => isBefore(other, step)))
    )
      run.steps.set(key, {
        epoch: step.epoch,
        start: step.start,
        dropped: true,
        session: step.session,
        within: step.within,
        gotAt: step.gotAt,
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

function runAgain(run: OldRun, failed: readonly string[]): void {
  for (const key of failed) {
    const step = run.steps.get(key);
    if (step)
      run.steps.set(key, { ...step, outcome: { unkept: true }, stopped: true });
  }
}

function outcomeOf(entry: Outcome): Outcome {
  const stopped = "stopped" in entry && { stopped: entry.stopped };
  if ("value" in entry) return { value: entry.value, ...stopped };
  if ("error" in entry)
    return {
      ...stopped,
      error: entry.error,
      ...(entry.thrown !== undefined && { thrown: entry.thrown }),
    };
  return { unkept: true };
}

class Resumption implements Plan {
  readonly files: Files;
  private readonly cuts: Cuts = new Map();
  /** The steps that the graph asked for again, or that it was not seen to ask for any more. */
  private readonly passed = new Map<string, "given" | "runs" | "left out">();
  private signs = 0;
  private checked: Promise<void> | undefined;
  private restored = false;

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
    signal?: AbortSignal,
  ): Promise<Outcome | undefined> {
    this.signs++;
    const old = this.old.steps.get(step);
    const outcome = old?.outcome;
    const usable =
      old !== undefined &&
      outcome !== undefined &&
      !("unkept" in outcome) &&
      (old.start ?? Infinity) < (this.cuts.get(old.epoch) ?? Infinity);
    if (usable && (await this.waitForTurn(step, old, outcome, signal))) {
      this.passed.set(step, "given");
      this.signs++;
      showKept(name, outcome);
      return outcome;
    }
    this.passed.set(step, "runs");
    this.checked ??= this.checkFiles(run, name).catch((error: unknown) =>
      this.stop(
        `Cannot compare the files with the run's: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    await this.checked;
    return undefined;
  }

  /**
   * Waits for the results that the graph got before this one, so that `Promise.race` has the same
   * winner as then. Returns whether the outcome still holds.
   */
  private async waitForTurn(
    step: string,
    old: OldStep,
    outcome: Outcome,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const before = [...this.old.steps]
      .filter(([key, other]) => key !== step && isBefore(other, old))
      .map(([key]) => key);
    const calledOff = wasCalledOff(old);
    // Only the signal still has the reason itself.
    const needsReason =
      calledOff && "error" in outcome && outcome.thrown === undefined;
    let seen = this.signs;
    let quiet = 0;
    while (true) {
      if (calledOff && before.some((key) => this.passed.get(key) === "runs"))
        return false;
      if (needsReason && signal?.aborted) return true;
      const waits = before.some((key) => !this.passed.has(key));
      if (!needsReason && !waits) return true;
      if (quiet === QUIET_LOOKS) {
        for (const key of before)
          if (!this.passed.has(key)) this.passed.set(key, "left out");
        return !needsReason;
      }
      await Bun.sleep(waits && quiet === 0 ? 0 : LOOK_MS);
      quiet = this.signs === seen ? quiet + 1 : 0;
      seen = this.signs;
    }
  }

  ended(step: string): void {
    this.signs++;
    cut(this.cuts, cutsBy(this.old.steps.get(step), this.old.epoch + 1));
  }

  private async checkFiles(run: KeptRun, name: string): Promise<void> {
    const before = this.old.files;
    this.tellCutBeside();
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
    const talking = [...this.old.steps.keys()].some(
      (key) => this.earlier(key) !== undefined,
    );
    lines.push(
      "  Stop      Change nothing, and end. dynast resume can go on later",
      talking
        ? "  Go on     Go on with the files as they are. An agent that was cut off goes on with its conversation and its half-done work"
        : "  Go on     Go on with the files as they are",
    );
    if (changed.length > 0)
      lines.push(
        talking
          ? "  Restore   Put the files back as the last finished step left them, and go on. An agent that was cut off begins again in a new conversation, as its work was taken away. Staged and ignored files stay"
          : "  Restore   Put the files back as the last finished step left them, and go on. Staged and ignored files stay",
      );
    showProgress(`${lines.join("\n")}\n`);
    const choice = await this.ask(
      name,
      changed.length > 0 ? ["Stop", "Go on", "Restore"] : ["Stop", "Go on"],
    );
    if (choice === "Go on") return run.accept(now);
    // git restore leaves an untracked file that is not in the tree, though Restore made it again.
    const made = await missingFiles(top, now.tree, before.tree);
    showProgress(
      [
        `The files as they were are kept in Git as tree ${now.tree}. To bring them back:`,
        `  git -C ${quote(top)} restore --source=${now.tree} --worktree -- :/`,
        ...(made.length > 0
          ? [
              `  rm -f -- ${made.map((path) => quote(join(top, path))).join(" ")}`,
            ]
          : []),
      ].join("\n") + "\n",
    );
    await restoreFiles(top, now.tree, before.tree);
    this.restored = true;
    run.accept({ tree: before.tree, head: now.head }, true);
  }

  earlier(step: string): Earlier | undefined {
    const old = this.old.steps.get(step);
    if (!old?.session || old.dropped) return undefined;
    if (old.end !== undefined && !old.stopped) return undefined;
    if (this.restored || old.workGone)
      return {
        lost: "Restore took away its unfinished work, which its conversation tells of",
      };
    return old.session;
  }

  leftBy(step: string): Earlier | undefined {
    const old = this.old.steps.get(step);
    if (!old?.session) return undefined;
    if (this.restored || old.workGone)
      return {
        lost: "Restore put the files back, and its conversation may tell of work that is gone",
      };
    const { sessionId } = old.session;
    const wentElsewhere = [...this.old.steps.values()].some(
      (other) =>
        other.session?.sessionId === sessionId &&
        (other.epoch - old.epoch || (other.start ?? 0) - (old.start ?? 0)) > 0,
    );
    return wentElsewhere
      ? {
          lost: "its conversation went on with a request that has changed since",
        }
      : old.session;
  }

  failedAsBefore(name: string, again: boolean): void {
    const step = `“${oneLine(name, 40)}”`;
    showProgress(
      again
        ? `No step ran for real, and the graph's error came from the kept failure of ${step}, so the next dynast resume runs ${step} again.\n`
        : [
            `No step ran for real, and the last kept failure given again was that of ${step}. A step came after it, so the graph went on from it, and every resume gives it again.`,
            `To have ${step} run again, throw the graph's own error with { cause: error }, the error that ${step} threw. The next dynast resume still gives the failure, and sees where the error came from. The one after runs ${step} again.`,
          ].join("\n") + "\n",
    );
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
    "stopped" in outcome && outcome.stopped !== undefined
      ? "stop kept"
      : "error" in outcome
        ? `failure kept: ${outcome.error.message}`
        : "result kept";
  const line = `↺ ${oneLine(name, how.length + 5)} · ${how}`;
  showProgress(`${paint("dim", line)}\n`);
  logText(line);
  logEvent({ event: "step kept", name });
}

function quote(text: string): string {
  return /^[\w./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

function short(commit: string | null): string {
  return commit === null ? "no commit" : commit.slice(0, 12);
}
