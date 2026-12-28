import { AsyncLocalStorage } from "node:async_hooks";
import { showStepFailure } from "./terminal.ts";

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

export function isRehearsing(): boolean {
  return rehearsals.getStore() !== undefined;
}

const loads = new Set<Promise<unknown>>();

/** Lets a rehearsal tell code that is still loading from a graph that is stuck. */
export async function waitForLoad<T>(load: Promise<T>): Promise<T> {
  loads.add(load);
  try {
    return await load;
  } finally {
    loads.delete(load);
  }
}

export function pendingLoads(): readonly Promise<unknown>[] {
  return [...loads];
}

export async function runStep<T>(
  name: string,
  run: () => T | Promise<T>,
  cases: readonly T[] = [],
  answeredBy: AnsweredBy = "program",
): Promise<T> {
  const rehearsal = rehearsals.getStore();
  if (rehearsal) return (await rehearsal(name, cases, answeredBy)) as T;
  try {
    return await run();
  } catch (error) {
    showStepFailure(name);
    throw error;
  }
}
