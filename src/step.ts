import { AsyncLocalStorage } from "node:async_hooks";
import { showProgress } from "./terminal.ts";

export type Rehearsal = (
  name: string,
  cases: readonly unknown[],
) => Promise<unknown>;

const rehearsals = new AsyncLocalStorage<Rehearsal>();

export function rehearseWith<T>(rehearsal: Rehearsal, run: () => T): T {
  return rehearsals.run(rehearsal, run);
}

export async function runStep<T>(
  name: string,
  run: () => T | Promise<T>,
  cases: readonly T[] = [],
): Promise<T> {
  const rehearsal = rehearsals.getStore();
  if (rehearsal) return (await rehearsal(name, cases)) as T;
  try {
    return await run();
  } catch (error) {
    showProgress(`✗ ${name}\n`);
    throw error;
  }
}
