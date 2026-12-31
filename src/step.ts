import { AsyncLocalStorage } from "node:async_hooks";
import { type Conversation, type Earlier, KeptRun } from "./keep.ts";
import { logEvent } from "./log.ts";
import { logChangedRefs, toLoggable } from "./ref.ts";
import { currentRehearsal, GraphMistake, type StepKind } from "./rehearsal.ts";

export {
  GraphMistake,
  type Rehearsal,
  rehearseWith,
  type StepKind,
} from "./rehearsal.ts";

type Place = { run: KeptRun; key: string };

/** The requests that go to one agent in one conversation, step after step. */
export type Thread = {
  /** What was asked and answered, for a new conversation when the agent lost this one. */
  readonly turns: { request: string; answer: string }[];
  /** The step that it was made in. A step that gives its kept result would leave out its turns. */
  readonly within: number | undefined;
  left?: () => Earlier | undefined;
};

type RunRecord = {
  id: number;
  /** The closest step around, or this one. */
  within?: number;
  thread?: Thread;
  facts: Record<string, unknown>;
  name?: string;
  kind?: StepKind;
  place?: Place;
  talked?: true;
};

const records = new AsyncLocalStorage<RunRecord>();
let lastRunId = 0;

export async function runStep<T>(
  name: string,
  run: () => T | Promise<T>,
  cases: readonly T[] = [],
  kind: StepKind = "step",
  given?: unknown,
  thread?: Thread,
): Promise<T> {
  const rehearsal = currentRehearsal();
  if (rehearsal) return (await rehearsal.step(name, cases, kind)) as T;
  const place = placeIn(records.getStore()?.place, kind, name, given);
  const kept = await place?.run.kept(place.key, name);
  if (kept && thread && place) thread.left = () => place.run.leftBy(place.key);
  if (kept && "error" in kept) throw kept.error;
  if (kept) return kept.result as T;
  const id = ++lastRunId;
  const record: RunRecord = {
    id,
    within: id,
    facts: {},
    name,
    kind,
    place,
    thread,
  };
  const parent = records.getStore()?.id;
  place?.run.stepStarted(place.key, name, kind);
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
    await place?.run.stepEnded(place.key, name, { result });
    end(!isNotOk(result), kind === "ask" ? { answer: result } : {});
    return result;
  } catch (error) {
    await place?.run.stepEnded(place.key, name, { error });
    end(false, {
      error: error instanceof Error ? error.message : String(error),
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
  const end = (ok: boolean) => {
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
    end(true);
    if (!outer) place?.run.graphEnded(true);
    return result;
  } catch (error) {
    end(false);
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

export function isNotOk(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "ok" in result &&
    result.ok === false
  );
}
