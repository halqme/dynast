import { AsyncLocalStorage } from "node:async_hooks";
import { logEvent } from "./log.ts";
import { logChangedRefs } from "./ref.ts";
import { type AnsweredBy, currentRehearsal } from "./rehearsal.ts";

export {
  type AnsweredBy,
  GraphMistake,
  type Rehearsal,
  rehearseWith,
} from "./rehearsal.ts";

export type StepKind = "step" | "agent" | "sh" | "ask";

type StepRecord = { id: number; facts: Record<string, unknown> };

const records = new AsyncLocalStorage<StepRecord>();
let lastId = 0;

export async function runStep<T>(
  name: string,
  run: () => T | Promise<T>,
  cases: readonly T[] = [],
  answeredBy: AnsweredBy = "program",
  kind: StepKind = answeredBy === "person" ? "ask" : "step",
): Promise<T> {
  const rehearsal = currentRehearsal();
  if (rehearsal) return (await rehearsal(name, cases, answeredBy)) as T;
  const record: StepRecord = { id: ++lastId, facts: {} };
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

export function noteStep(event: string, facts: Record<string, unknown>): void {
  const record = records.getStore();
  if (!record) return;
  Object.assign(record.facts, facts);
  logEvent({ event, step: record.id, ...facts });
}

export function isNotOk(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "ok" in result &&
    result.ok === false
  );
}
