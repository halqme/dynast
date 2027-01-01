import { logEvent } from "../runtime/log.ts";
import { currentRehearsal, GraphMistake } from "./rehearsal.ts";

/** A value whose changes go to the session log. */
export type Ref<T> = { readonly name: string; value: T };

type Seen = "assignment" | "step start" | "step end" | "graph end";

const tracked = new Set<Tracked<unknown>>();
let lastId = 0;

class Tracked<T> implements Ref<T> {
  private readonly id: number | undefined;
  private current: T;
  private seen: unknown;

  constructor(
    readonly name: string,
    value: T,
  ) {
    this.current = value;
    this.seen = snapshot(value);
    if (currentRehearsal()) return;
    this.id = ++lastId;
    tracked.add(this as Tracked<unknown>);
    logEvent({
      event: "ref",
      ref: this.id,
      name,
      to: toLoggable(this.seen),
      seen: "creation",
    });
  }

  get value(): T {
    return this.current;
  }

  set value(value: T) {
    this.current = value;
    this.notice("assignment");
  }

  notice(seen: Seen, step?: number): void {
    const now = snapshot(this.current);
    if (Bun.deepEquals(now, this.seen, true)) return;
    const before = this.seen;
    this.seen = now;
    if (this.id === undefined || currentRehearsal()) return;
    logEvent({
      event: "ref",
      ref: this.id,
      name: this.name,
      from: toLoggable(before),
      to: toLoggable(now),
      seen,
      ...(step !== undefined && { step }),
    });
  }
}

/**
 * Holds a value, and writes each change of `.value` to the session log. A change inside it, such
 * as `list.value.push(x)`, is noticed at the start or end of the next step.
 * In `dynast check` it works the same, and writes nothing.
 *
 * @param name Names it in the log, as the variable's name cannot be read.
 */
export function ref<T>(name: string, value: T): Ref<T> {
  if (typeof name !== "string" || !name.trim())
    throw new GraphMistake('Give ref a name first, such as ref("fixes", 0)');
  return new Tracked(name, value);
}

export function logChangedRefs(
  seen: Exclude<Seen, "assignment">,
  step?: number,
) {
  for (const each of tracked) each.notice(seen, step);
}

function snapshot(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return Bun.inspect(value);
  }
}

export function toLoggable(value: unknown): unknown {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    // A cycle, or a BigInt, which JSON cannot hold.
  }
  const parsed: unknown = text === undefined ? undefined : JSON.parse(text);
  return text !== undefined && Bun.deepEquals(parsed, value, true)
    ? parsed
    : Bun.inspect(value);
}
