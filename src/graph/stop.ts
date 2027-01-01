import { GraphMistake } from "./rehearsal.ts";

/** What a stopped `sh` gives in the chart. */
export const STOPPED_EXAMPLE = {
  ok: false,
  out: "",
  stopped: true,
} as const;

export type Ended =
  | { how: "ok" | "failed" }
  /** `by` is the name of the reason, such as "TimeoutError". */
  | { how: "stopped"; by: string; reason: string };

export function howItEnded(
  end: { result: unknown } | { error: unknown },
  signal: AbortSignal | undefined,
): Ended {
  const stopped =
    signal?.aborted &&
    ("error" in end || (isNotOk(end.result) && "stopped" in end.result));
  if (stopped) return { how: "stopped", ...describeReason(signal.reason) };
  return {
    how: "error" in end || isNotOk(end.result) ? "failed" : "ok",
  };
}

function isNotOk(result: unknown): result is { ok: false } {
  return (
    typeof result === "object" &&
    result !== null &&
    "ok" in result &&
    result.ok === false
  );
}

function describeReason(reason: unknown): { by: string; reason: string } {
  const text = reason instanceof Error ? reason.message : String(reason);
  return {
    by: reason instanceof Error ? reason.name : typeof reason,
    reason: (text.trim().split("\n")[0] || "stopped").slice(0, 80),
  };
}

export function requireSignal(name: string, signal: unknown): void {
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw new GraphMistake(
      `The signal of "${name}" is not an AbortSignal. Give it the signal of an AbortController, or AbortSignal.timeout(ms)`,
    );
}

/** Throws the reason of the signal in place of whatever error the stop led to. */
export async function unlessStopped<T>(
  signal: AbortSignal | undefined,
  run: () => T | Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  try {
    return await run();
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

/** For work that Dynast cannot stop itself, which may go on after this throws. */
export function leaveWhenStopped<T>(
  signal: AbortSignal | undefined,
  work: Promise<T>,
): Promise<T> {
  if (!signal) return work;
  const { promise, reject } = Promise.withResolvers<never>();
  const leave = () => reject(signal.reason);
  signal.addEventListener("abort", leave, { once: true });
  if (signal.aborted) leave();
  return Promise.race([work, promise]).finally(() =>
    signal.removeEventListener("abort", leave),
  );
}
