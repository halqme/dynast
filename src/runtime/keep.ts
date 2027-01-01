import { deserialize, serialize } from "bun:jsc";
import { createHash } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { logEvent, sessionFolder } from "./log.ts";
import { onProcessStart } from "./process-events.ts";
import type { StepKind } from "../graph/rehearsal.ts";
import { descendantsSince, type Started } from "./survivors.ts";
import { type Files, gitTop, snapshotFiles } from "./worktree.ts";

export const RESULTS_FILE = "results.jsonl";

/**
 * `stopped` is the name of the reason that a signal stopped the step with. Without `thrown`, that
 * reason does not come back from a record.
 */
export type Outcome =
  | { value: string; stopped?: string }
  | {
      error: { name: string; message: string };
      thrown?: string;
      stopped?: string;
    }
  | { unkept: true };

/** The name of the reason of `AbortSignal.timeout`. */
export const TIMEOUT = "TimeoutError";

export type Conversation = {
  sessionId: string;
  command: string;
  agent?: string;
};

export type Earlier = Conversation | { lost: string };

export type Entry = { seq: number } & (
  | {
      type: "graph";
      graph: string;
      args: string | null;
      pid: number;
      started: number;
      resumes?: string;
      git: boolean;
      files: Files;
    }
  | {
      type: "start";
      step: string;
      name: string;
      kind: StepKind;
      /** The step around it. */
      within?: string;
    }
  | ({ type: "kept"; step: string } & Outcome)
  | ({ type: "end"; step: string; name: string; files: Files } & Outcome)
  | { type: "files"; files: Files; restored?: true }
  | { type: "session"; step: string; session: Conversation | null }
  | ({ type: "process" } & Started)
  | {
      type: "graph end";
      ok: boolean;
      stoppedBy?: string | string[];
    }
);

type NewEntry = Entry extends infer E
  ? E extends unknown
    ? Omit<E, "seq">
    : never
  : never;

export type Plan = {
  readonly resumes: string;
  readonly files: Files;
  use(
    run: KeptRun,
    step: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<Outcome | undefined>;
  /** A step that ran for real ended, so what the graph does from now on may rest on it. */
  ended(step: string): void;
  /**
   * The graph failed while no step ran for real, after it was given the kept failure of the step
   * named. `again` says whether the graph's error came from that failure, so that it runs again.
   */
  failedAsBefore(name: string, again: boolean): void;
  earlier(step: string): Earlier | undefined;
  /** The conversation that a step left for the next request in it, when the step is not run again. */
  leftBy(step: string): Earlier | undefined;
};

let nextPlan: Plan | undefined;
let current: KeptRun | undefined;

export function resumeWith(plan: Plan): void {
  nextPlan = plan;
}

export class KeptRun {
  private seq = 0;
  private readonly seen = new Map<string, number>();
  private readonly failures = new WeakMap<object, string[]>();
  private failedLast: string[] = [];
  private ranAny = false;
  private givenAgain: { step: string; name: string } | undefined;
  private readonly processes = new Set<number>();
  private readonly sampling: ReturnType<typeof setInterval> | undefined;

  private constructor(
    private file: number | undefined,
    private readonly top: string | null,
    private files: Files,
    private readonly plan: Plan | undefined,
  ) {
    const since = Date.now() - 1000;
    if (file !== undefined)
      this.sampling = setInterval(() => {
        descendantsSince(process.pid, since)
          .then((found) => found.forEach((each) => this.noteProcess(each)))
          .catch(() => {});
      }, 2000).unref();
  }

  static async start(
    graph: string,
    args: readonly unknown[],
  ): Promise<KeptRun> {
    const plan = nextPlan;
    nextPlan = undefined;
    const folder = sessionFolder();
    let file: number | undefined;
    let top: string | null = null;
    try {
      if (folder) file = openSync(join(folder, RESULTS_FILE), "a", 0o600);
      if (file !== undefined) top = await gitTop(process.cwd());
    } catch (error) {
      cannotKeep(error);
    }
    const run = new KeptRun(file, top, null, plan);
    run.files = plan ? plan.files : await run.snapshot();
    run.write({
      type: "graph",
      graph,
      args: encode(args) ?? null,
      pid: process.pid,
      started: Math.round(performance.timeOrigin),
      ...(plan && { resumes: plan.resumes }),
      git: top !== null,
      files: run.files,
    });
    current = run;
    // Not when this module loads: its imports lead back to process.ts, which may not be ready then.
    onProcessStart((pid) =>
      current?.noteProcess({ pid, started: Date.now(), group: true }),
    );
    return run;
  }

  key(parent: string, kind: string, name: string, given: unknown): string {
    let text: string;
    try {
      text = JSON.stringify([parent, kind, name, given ?? null], plainly);
    } catch {
      text = Bun.inspect([parent, kind, name, given]);
    }
    const hash = createHash("sha256").update(text).digest("hex").slice(0, 32);
    const count = this.seen.get(hash) ?? 0;
    this.seen.set(hash, count + 1);
    return `${hash}.${count}`;
  }

  async kept(
    step: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<
    | (({ result: unknown } | { error: unknown }) & { stopped: boolean })
    | undefined
  > {
    const outcome = await this.plan?.use(this, step, name, signal);
    if (outcome === undefined || "unkept" in outcome) return undefined;
    this.write({ type: "kept", step, ...outcome });
    this.failedLast = [];
    const stopped = outcome.stopped !== undefined;
    if ("value" in outcome) return { result: decode(outcome.value), stopped };
    this.failedLast.push(step);
    this.givenAgain = { step, name };
    let error: unknown;
    if (outcome.thrown === undefined && stopped) error = signal?.reason;
    else if (outcome.thrown === undefined) {
      error = new Error(outcome.error.message);
      (error as Error).name = outcome.error.name;
    } else error = decode(outcome.thrown);
    if (isObject(error)) this.failures.set(error, [step]);
    return { error, stopped };
  }

  stepStarted(
    step: string,
    name: string,
    kind: StepKind,
    within: string | undefined,
  ): void {
    this.failedLast = [];
    this.ranAny = true;
    this.write({ type: "start", step, name, kind, within });
  }

  async stepEnded(
    step: string,
    name: string,
    end: { result: unknown } | { error: unknown },
    stopped?: string,
  ): Promise<void> {
    if ("error" in end) {
      this.failedLast.push(step);
      if (isObject(end.error))
        this.failures.set(end.error, [
          ...(this.failures.get(end.error) ?? []),
          step,
        ]);
    }
    if (this.file !== undefined) {
      const outcome: Outcome =
        "error" in end ? failure(end.error, stopped) : kept(end.result);
      if (stopped !== undefined && "value" in outcome)
        outcome.stopped = stopped;
      const files = await this.snapshot();
      this.write({ type: "end", step, name, ...outcome, files });
    }
    this.plan?.ended(step);
  }

  earlier(step: string): Earlier | undefined {
    return this.plan?.earlier(step);
  }

  leftBy(step: string): Earlier | undefined {
    return this.plan?.leftBy(step);
  }

  conversationOpened(step: string, session: Conversation | null): void {
    this.write({ type: "session", step, session });
  }

  accept(files: Files, restored = false): void {
    this.files = files;
    this.write({ type: "files", files, ...(restored && { restored }) });
  }

  noteProcess(process: Started): void {
    if (this.processes.has(process.pid)) return;
    this.processes.add(process.pid);
    this.write({ type: "process", ...process });
  }

  graphEnded(ok: boolean, error?: unknown): void {
    const stoppedBy = new Set<string>();
    if (!ok) {
      for (
        let cause = error, depth = 0;
        isObject(cause) && depth < 20;
        depth++
      ) {
        const steps = this.failures.get(cause);
        if (steps) {
          steps.forEach((step) => stoppedBy.add(step));
          break;
        }
        cause = (cause as { cause?: unknown }).cause;
      }
      this.failedLast.forEach((step) => stoppedBy.add(step));
      if (!this.ranAny && this.givenAgain)
        this.plan?.failedAsBefore(
          this.givenAgain.name,
          stoppedBy.has(this.givenAgain.step),
        );
    }
    this.write({
      type: "graph end",
      ok,
      ...(stoppedBy.size > 0 && { stoppedBy: [...stoppedBy] }),
    });
    clearInterval(this.sampling);
    if (this.file !== undefined) closeSync(this.file);
    this.file = undefined;
    if (current === this) current = undefined;
  }

  private async snapshot(): Promise<Files> {
    if (this.top === null) return null;
    try {
      this.files = await snapshotFiles(this.top);
    } catch (error) {
      cannotKeep(error);
      this.files = null;
    }
    return this.files;
  }

  private write(entry: NewEntry): void {
    if (this.file === undefined) return;
    try {
      writeSync(
        this.file,
        `${JSON.stringify({ seq: ++this.seq, ...entry })}\n`,
      );
    } catch (error) {
      this.file = undefined;
      cannotKeep(error);
    }
  }
}

export function encode(value: unknown): string | undefined {
  try {
    const bytes = serialize(value, { binaryType: "nodebuffer" });
    const back = deserialize(bytes);
    if (
      !Bun.deepEquals(back, value, true) ||
      !sameKinds(back, value, new Map())
    )
      return undefined;
    return Buffer.from(bytes).toString("base64");
  } catch {
    return undefined;
  }
}

export function decode(text: string): unknown {
  return deserialize(Buffer.from(text, "base64"));
}

/** `Bun.deepEquals` passes a Uint8Array for a Buffer, and an object with a prototype for one without. */
function sameKinds(
  back: unknown,
  value: unknown,
  seen: Map<object, unknown>,
): boolean {
  if (!isObject(value) || !isObject(back)) return true;
  if (Object.getPrototypeOf(back) !== Object.getPrototypeOf(value))
    return false;
  if (seen.has(value)) return seen.get(value) === back;
  seen.set(value, back);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return true;
  const own = (from: object, key: PropertyKey) =>
    Object.getOwnPropertyDescriptor(from, key)?.value;
  if (value instanceof Map || value instanceof Set) {
    const items = (each: Map<unknown, unknown> | Set<unknown>) =>
      each instanceof Map ? [...each].flat() : [...each];
    const [ours, theirs] = [items(value), items(back as typeof value)];
    return ours.every((each, at) => sameKinds(theirs[at], each, seen));
  }
  return Reflect.ownKeys(value).every((key) =>
    sameKinds(own(back, key), own(value, key), seen),
  );
}

function kept(result: unknown): Outcome {
  const value = encode(result);
  return value === undefined ? { unkept: true } : { value };
}

function failure(error: unknown, stopped?: string): Outcome {
  // The reason of `abort()` has the place it was made in on it, which does not come back.
  const plain =
    stopped !== undefined && error instanceof DOMException
      ? new DOMException(error.message, error.name)
      : error;
  const thrown = encode(plain);
  if (thrown === undefined && stopped === undefined) return { unkept: true };
  return {
    error:
      error instanceof Error
        ? { name: error.name, message: error.message }
        : { name: "Error", message: String(error) },
    ...(thrown !== undefined && { thrown }),
    ...(stopped !== undefined && { stopped }),
  };
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function plainly(_key: string, value: unknown): unknown {
  if (typeof value === "function") return `function ${value}`;
  if (typeof value === "bigint") return `${value}n`;
  if (value === undefined) return "undefined";
  if (value instanceof Map) return { Map: [...value] };
  if (value instanceof Set) return { Set: [...value] };
  return value;
}

let warned = false;

function cannotKeep(error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  logEvent({ event: "keep failed", message: reason });
  if (warned) return;
  warned = true;
  process.stderr.write(`Cannot keep results for dynast resume: ${reason}\n`);
}
