import { AsyncLocalStorage } from "node:async_hooks";
import { logEvent } from "./log.ts";
import { logChangedRefs, toLoggable } from "./ref.ts";
import { currentRehearsal, GraphMistake, type StepKind } from "./rehearsal.ts";

export {
  GraphMistake,
  type Rehearsal,
  rehearseWith,
  type StepKind,
} from "./rehearsal.ts";

type RunRecord = { id: number; facts: Record<string, unknown>; name?: string };

const records = new AsyncLocalStorage<RunRecord>();
let lastRunId = 0;

export async function runStep<T>(
  name: string,
  run: () => T | Promise<T>,
  cases: readonly T[] = [],
  kind: StepKind = "step",
): Promise<T> {
  const rehearsal = currentRehearsal();
  if (rehearsal) return (await rehearsal.step(name, cases, kind)) as T;
  const record: RunRecord = { id: ++lastRunId, facts: {}, name };
  const parent = records.getStore()?.id;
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
    end(!isNotOk(result), kind === "ask" ? { answer: result } : {});
    return result;
  } catch (error) {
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
  const record: RunRecord = { id: ++lastRunId, facts: {} };
  const parent = records.getStore()?.id;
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
    return result;
  } catch (error) {
    end(false);
    throw error;
  }
}

export function noteStep(event: string, facts: Record<string, unknown>): void {
  const record = records.getStore();
  if (!record) return;
  Object.assign(record.facts, facts);
  logEvent({ event, step: record.id, ...facts });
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
