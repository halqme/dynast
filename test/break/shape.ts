/** The random graphs, as data: the graph under test runs one, and the trials say what must come of it. */
export type Shape =
  | { t: "step"; id: string; value: number; fails?: boolean; inside?: Shape }
  | { t: "caught"; id: string }
  | { t: "wrapped"; step: Shape; cause?: boolean }
  /** `waits` lets the others end when one fails, before the graph fails. */
  | { t: "beside"; shapes: Shape[]; waits?: boolean }
  | { t: "chain"; shapes: Shape[] }
  | { t: "background"; id: string }
  | { t: "calls"; id: string }
  | { t: "agent"; id: string }
  | { t: "conversation"; id: string };

class Mine {
  x = 1;
}

const values: (() => unknown)[] = [
  () => 7,
  () => undefined,
  () => new Map([["k", new Date(5)]]),
  () => Buffer.from("hi"),
  () => Object.assign(Object.create(null), { a: 1 }),
  () => new Mine(),
];
export const VALUES = values.length;
/** Values from this one on do not come back from a record as they were, so their steps run again. */
export const FIRST_UNKEPT = 3;

export function valueOf(value: number): unknown {
  return values[value]?.();
}

/** Tells apart what `JSON.stringify` does not, such as a Buffer and a Uint8Array. */
export function show(value: unknown): string {
  if (typeof value !== "object" || value === null)
    return `${typeof value}:${String(value)}`;
  const kind = Object.getPrototypeOf(value)?.constructor.name ?? "bare";
  if (value instanceof Date) return `Date:${value.getTime()}`;
  if (value instanceof Map)
    return `Map:${[...value].map(([key, item]) => `${key}=${show(item)}`).join()}`;
  return `${kind}:${JSON.stringify(value)}`;
}

/** This shape and every one in it. */
export function all(shape: Shape): Shape[] {
  if (shape.t === "beside" || shape.t === "chain")
    return [shape, ...shape.shapes.flatMap(all)];
  if (shape.t === "wrapped") return [shape, ...all(shape.step)];
  if (shape.t === "step" && shape.inside) return [shape, ...all(shape.inside)];
  return [shape];
}

/** The names that a shape itself marks, without those of shapes in it. */
export function ownIds(shape: Shape): string[] {
  if (shape.t === "beside" || shape.t === "chain" || shape.t === "wrapped")
    return [];
  if (shape.t === "caught") return [shape.id, after(shape.id)];
  if (shape.t === "calls") return calledWith(shape.id, false);
  if (shape.t === "conversation") return turnsOf(shape.id);
  return [shape.id];
}

export function after(id: string): string {
  return `${id}x`;
}

export function turnsOf(id: string): string[] {
  return [`${id}p`, `${id}q`, `${id}r`];
}

/** The arguments of a graph that is called twice, in an order that can change between runs. */
export function calledWith(id: string, turned: boolean): string[] {
  return turned ? [`${id}b`, `${id}a`] : [`${id}a`, `${id}b`];
}

/** What a run that nothing cuts off gives. */
export function expected(shape: Shape, turned: boolean): string {
  switch (shape.t) {
    case "step":
      return show(valueOf(shape.value));
    case "caught":
      return `Error/no network for ${shape.id}`;
    case "wrapped":
      return expected(shape.step, turned);
    case "beside":
    case "chain":
      return `[${shape.shapes.map((each) => expected(each, turned)).join(" ; ")}]`;
    case "background":
      return "started";
    case "calls":
      return calledWith(shape.id, turned).join();
    case "conversation":
      return turnsOf(shape.id)
        .map((id) => `done ${id}`)
        .join();
    case "agent":
      return `done ${shape.id}`;
  }
}
