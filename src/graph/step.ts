import { AsyncLocalStorage } from "node:async_hooks";
import { type Conversation, type Earlier, KeptRun } from "../runtime/keep.ts";
import { logEvent } from "../runtime/log.ts";
import { logChangedRefs, toLoggable } from "./ref.ts";
import { currentRehearsal, GraphMistake, type StepKind } from "./rehearsal.ts";
import { howItEnded, requireSignal } from "./stop.ts";

export {
  GraphMistake,
  type Rehearsal,
  rehearseWith,
  type StepKind,
} from "./rehearsal.ts";

type Place = { run: KeptRun; key: string };

/**
 * A request that reached an agent. Without `answer`, it was stopped. `sentTo` is the session that
 * got it, "" when that is unknown, and undefined when no session was recorded.
 */
export type Turn = { request: string; answer?: string; sentTo?: string };

/** The requests that go to one agent in one conversation, step after step. */
export type Thread = {
  /** What was asked and answered, for a new conversation when the agent lost this one. */
  readonly turns: Turn[];
  /** The step that it was made in. A step that gives its kept result would leave out its turns. */
  readonly within: number | undefined;
  left?: () => Earlier | undefined;
};

type RunRecord = {
  id: number;
  /** The closest step around, or this one. */
  within?: number;
  stepKey?: string;
  thread?: Thread;
  facts: Record<string, unknown>;
  name?: string;
  kind?: StepKind;
  place?: Place;
  talked?: true;
  sentTo?: string;
};

export type StepOptions = {
  given?: unknown;
  thread?: Thread;
  signal?: AbortSignal;
  /**
   * Called when the step gave a result or was stopped, also when `dynast resume` gives that again,
   * with the session that its request reached.
   */
  onEnded?(end: { stopped: boolean; sentTo: string | undefined }): void;
};

const records = new AsyncLocalStorage<RunRecord>();
const beingStopped = new Set<Promise<unknown>>();
let lastRunId = 0;

export async function runStep<T>(
  name: string,
  run: () => T | Promise<T>,
  cases: readonly T[] = [],
  kind: StepKind = "step",
  options: StepOptions = {},
): Promise<T> {
  const { signal } = options;
  requireSignal(name, signal);
  const rehearsal = currentRehearsal();
  if (rehearsal) return (await rehearsal.step(name, cases, kind, signal)) as T;
  const running = runForReal(name, run, kind, options);
  if (!signal) return running;
  const wait = () => {
    const ended = running.then(
      () => {},
      () => {},
    );
    beingStopped.add(ended);
    void ended.then(() => beingStopped.delete(ended));
  };
  signal.addEventListener("abort", wait, { once: true });
  if (signal.aborted) wait();
  return running.finally(() => signal.removeEventListener("abort", wait));
}

async function runForReal<T>(
  name: string,
  run: () => T | Promise<T>,
  kind: StepKind,
  { given, thread, signal, onEnded }: StepOptions,
): Promise<T> {
  const outer = records.getStore();
  const place = placeIn(outer?.place, kind, name, given);
  const kept = await place?.run.kept(place.key, name, signal);
  if (kept && thread && place) {
    const before = kept.stopped ? thread.left : undefined;
    thread.left = () => place.run.leftBy(place.key) ?? before?.();
  }
  if (kept && place && (kept.stopped || !("error" in kept))) {
    const session = place.run.leftBy(place.key);
    const sentTo = session && ("lost" in session ? "" : session.sessionId);
    onEnded?.({ stopped: kept.stopped, sentTo });
  }
  if (kept && "error" in kept) throw kept.error;
  if (kept) return kept.result as T;
  const id = ++lastRunId;
  const record: RunRecord = {
    id,
    within: id,
    stepKey: place?.key,
    facts: {},
    name,
    kind,
    place,
    thread,
  };
  const parent = outer?.id;
  place?.run.stepStarted(place.key, name, kind, outer?.stepKey);
  logChangedRefs("step start", record.id);
  logEvent({
    event: "step start",
    step: record.id,
    name,
    kind,
    ...(parent !== undefined && { parent }),
  });
  const start = performance.now();
  const end = (ok: boolean, more: Record<string, unknown>) => {
    logChangedRefs("step end", record.id);
    logEvent({
      event: "step end",
      step: record.id,
      name,
      ok,
      ms: Math.round(performance.now() - start),
      ...record.facts,
      ...more,
    });
  };
  try {
    const result = await records.run(record, run);
    const ended = howItEnded({ result }, signal);
    const by = ended.how === "stopped" ? ended.by : undefined;
    await place?.run.stepEnded(place.key, name, { result }, by);
    onEnded?.({ stopped: by !== undefined, sentTo: record.sentTo });
    end(ended.how === "ok", {
      ...(kind === "ask" && { answer: result }),
      ...(ended.how === "stopped" && { stopped: ended.reason }),
    });
    return result;
  } catch (error) {
    const ended = howItEnded({ error }, signal);
    const by = ended.how === "stopped" ? ended.by : undefined;
    if (by !== undefined) onEnded?.({ stopped: true, sentTo: record.sentTo });
    await place?.run.stepEnded(place.key, name, { error }, by);
    end(false, {
      error: error instanceof Error ? error.message : String(error),
      ...(ended.how === "stopped" && { stopped: ended.reason }),
    });
    throw error;
  }
}

const subgraphs = new WeakMap<object, string>();

export function subgraphName(run: unknown): string | undefined {
  return typeof run === "function" ? subgraphs.get(run) : undefined;
}

export function makeGraph<A extends unknown[], R>(
  name: string,
  run: (...args: A) => R,
): (...args: A) => Promise<Awaited<R>> {
  if (typeof name !== "string" || !name.trim())
    throw new GraphMistake(
      'Give graph a name first, such as graph("Commit", async () => {})',
    );
  const wrapped = (...args: A): Promise<Awaited<R>> => {
    const rehearsal = currentRehearsal();
    if (rehearsal)
      return rehearsal.graph(name, () => run(...args)) as Promise<Awaited<R>>;
    return runAndLogGraph(name, args, () => run(...args)) as Promise<
      Awaited<R>
    >;
  };
  Object.defineProperty(wrapped, "length", { value: run.length });
  Object.defineProperty(wrapped, "name", { value: name });
  subgraphs.set(wrapped, name);
  return wrapped;
}

export async function runAndLogGraph<T>(
  name: string,
  args: readonly unknown[],
  run: () => T | Promise<T>,
): Promise<T> {
  const outer = records.getStore();
  const place = outer
    ? placeIn(outer.place, "graph", name, args)
    : { run: await KeptRun.start(name, args), key: "" };
  const record: RunRecord = {
    id: ++lastRunId,
    within: outer?.within,
    stepKey: outer?.stepKey,
    facts: {},
    place,
  };
  const parent = outer?.id;
  logEvent({
    event: "graph start",
    graph: name,
    id: record.id,
    ...(parent !== undefined && { parent }),
    args: args.map(toLoggable),
  });
  const start = performance.now();
  const end = async (ok: boolean) => {
    // The graph may go on as soon as it aborts a signal, but the run is not over before the stop is.
    if (!outer) await Promise.all(beingStopped);
    logChangedRefs("graph end");
    logEvent({
      event: "graph end",
      graph: name,
      id: record.id,
      ok,
      ms: Math.round(performance.now() - start),
    });
  };
  try {
    const result = await records.run(record, run);
    await end(true);
    if (!outer) place?.run.graphEnded(true);
    return result;
  } catch (error) {
    await end(false);
    if (!outer) place?.run.graphEnded(false, error);
    throw error;
  }
}

function placeIn(
  outer: Place | undefined,
  kind: StepKind | "graph",
  name: string,
  given: unknown,
): Place | undefined {
  return (
    outer && {
      run: outer.run,
      key: outer.run.key(outer.key, kind, name, given),
    }
  );
}

export function noteStep(event: string, facts: Record<string, unknown>): void {
  const record = records.getStore();
  if (!record) return;
  Object.assign(record.facts, facts);
  logEvent({ event, step: record.id, ...facts });
}

export function makeThread(): Thread {
  const record = records.getStore();
  if (!record && !currentRehearsal())
    throw new GraphMistake(
      "Call conversation inside a graph, so that each run has its own",
    );
  return { turns: [], within: record?.within };
}

export function requireSameStep(thread: Thread): void {
  if (records.getStore()?.within !== thread.within)
    throw new GraphMistake(
      "Call conversation inside the step that uses it. Otherwise dynast resume could not tell what was said in it",
    );
}

export type StepConversation = {
  name: string;
  /** The conversation of this very step, which was cut off. */
  earlier: Earlier | undefined;
  /** The conversation that the step before this one left, and what was said in it. */
  left: Earlier | undefined;
  turns: Thread["turns"];
  record(session: Conversation | null): void;
  /** The request goes to the agent in this session now. */
  send(session: string): void;
};

export function stepConversation(): StepConversation | undefined {
  const record = records.getStore();
  const { place, name, kind, thread } = record ?? {};
  if (!record || !place || name === undefined || record.talked) return;
  if (kind !== "agent" && kind !== "decide") return;
  record.talked = true;
  return {
    name,
    earlier: place.run.earlier(place.key),
    left: thread?.left?.(),
    turns: thread?.turns ?? [],
    record: (session) => {
      place.run.conversationOpened(place.key, session);
      if (thread && session) thread.left = () => session;
    },
    send: (session) => {
      record.sentTo = session;
    },
  };
}

export function currentStepId(): number | undefined {
  return records.getStore()?.id;
}

export function currentStep(): { id: number; name: string } | undefined {
  const record = records.getStore();
  return record?.name === undefined
    ? undefined
    : { id: record.id, name: record.name };
}
