import { deserialize, serialize } from "bun:jsc";
import { createHash } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { logEvent, sessionFolder } from "./log.ts";
import { onProcessStart } from "./process.ts";
import type { StepKind } from "./rehearsal.ts";
import { descendantsSince, type Started } from "./survivors.ts";
import { type Files, gitTop, snapshotFiles } from "./worktree.ts";

export const RESULTS_FILE = "results.jsonl";

export type Outcome =
  | { value: string }
  | { error: { name: string; message: string } }
  | { unkept: true };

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
  | { type: "start"; step: string; name: string; kind: StepKind }
  | ({ type: "kept"; step: string } & Outcome)
  | ({ type: "end"; step: string; name: string; files: Files } & Outcome)
  | { type: "files"; files: Files }
  | ({ type: "process" } & Started)
  | { type: "graph end"; ok: boolean; stoppedBy?: string }
);

type NewEntry = Entry extends infer E
  ? E extends unknown
    ? Omit<E, "seq">
    : never
  : never;

export type Plan = {
  readonly resumes: string;
  readonly files: Files;
  use(run: KeptRun, step: string, name: string): Promise<Outcome | undefined>;
};

let nextPlan: Plan | undefined;
let current: KeptRun | undefined;

onProcessStart((pid) => current?.noteProcess({ pid, started: Date.now() }));

export function resumeWith(plan: Plan): void {
  nextPlan = plan;
}

export class KeptRun {
  private seq = 0;
  private readonly seen = new Map<string, number>();
  private readonly failures = new WeakMap<object, string>();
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
  ): Promise<{ result: unknown } | { error: Error } | undefined> {
    const outcome = await this.plan?.use(this, step, name);
    if (outcome === undefined || "unkept" in outcome) return undefined;
    this.write({ type: "kept", step, ...outcome });
    if ("value" in outcome) return { result: decode(outcome.value) };
    const error = new Error(outcome.error.message);
    error.name = outcome.error.name;
    this.failures.set(error, step);
    return { error };
  }

  stepStarted(step: string, name: string, kind: StepKind): void {
    this.write({ type: "start", step, name, kind });
  }

  async stepEnded(
    step: string,
    name: string,
    end: { result: unknown } | { error: unknown },
  ): Promise<void> {
    if ("error" in end && isObject(end.error))
      this.failures.set(end.error, step);
    if (this.file === undefined) return;
    const outcome: Outcome =
      "error" in end ? failure(end.error) : kept(end.result);
    const files = await this.snapshot();
    this.write({ type: "end", step, name, ...outcome, files });
  }

  accept(files: Files): void {
    this.files = files;
    this.write({ type: "files", files });
  }

  noteProcess(process: Started): void {
    if (this.processes.has(process.pid)) return;
    this.processes.add(process.pid);
    this.write({ type: "process", ...process });
  }

  graphEnded(ok: boolean, error?: unknown): void {
    let stoppedBy: string | undefined;
    for (let cause = error, depth = 0; isObject(cause) && depth < 20; depth++) {
      stoppedBy = this.failures.get(cause);
      if (stoppedBy) break;
      cause = (cause as { cause?: unknown }).cause;
    }
    this.write({ type: "graph end", ok, ...(stoppedBy && { stoppedBy }) });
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
    if (!Bun.deepEquals(deserialize(bytes), value, true)) return undefined;
    return Buffer.from(bytes).toString("base64");
  } catch {
    return undefined;
  }
}

export function decode(text: string): unknown {
  return deserialize(Buffer.from(text, "base64"));
}

function kept(result: unknown): Outcome {
  const value = encode(result);
  return value === undefined ? { unkept: true } : { value };
}

function failure(error: unknown): Outcome {
  return error instanceof Error
    ? { error: { name: error.name, message: error.message } }
    : { error: { name: "Error", message: String(error) } };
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
