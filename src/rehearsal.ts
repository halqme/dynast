import { AsyncLocalStorage } from "node:async_hooks";

export type AnsweredBy = "program" | "person";

export type Rehearsal = (
  name: string,
  cases: readonly unknown[],
  answeredBy: AnsweredBy,
) => Promise<unknown>;

const rehearsals = new AsyncLocalStorage<Rehearsal>();

export function rehearseWith<T>(rehearsal: Rehearsal, run: () => T): T {
  return rehearsals.run(rehearsal, run);
}

export function currentRehearsal(): Rehearsal | undefined {
  return rehearsals.getStore();
}

export class GraphMistake extends Error {}
