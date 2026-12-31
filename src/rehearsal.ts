import { AsyncLocalStorage } from "node:async_hooks";

export type StepKind = "step" | "agent" | "decide" | "sh" | "ask";

export type Rehearsal = {
  step(
    name: string,
    cases: readonly unknown[],
    kind: StepKind,
    signal: AbortSignal | undefined,
  ): Promise<unknown>;
  graph<T>(name: string, run: () => T | Promise<T>): Promise<T>;
};

const rehearsals = new AsyncLocalStorage<Rehearsal>();

export function rehearseWith<T>(rehearsal: Rehearsal, run: () => T): T {
  return rehearsals.run(rehearsal, run);
}

export function currentRehearsal(): Rehearsal | undefined {
  return rehearsals.getStore();
}

export class GraphMistake extends Error {}
