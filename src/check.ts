import { drawFlowchart, type Edge, type FlowNode } from "./flowchart.ts";
import { GraphMistake, rehearseWith, type AnsweredBy } from "./rehearsal.ts";

export type Graph = (...args: string[]) => unknown;

type Choice = { name: string; index: number };
type Visit = {
  name: string;
  cases: readonly unknown[];
  choice: number;
  nth: number;
  answeredBy: AnsweredBy;
};
type Source = Visit | "entry";
type Ending =
  | { kind: "done"; unawaited: string[] }
  | { kind: "stopped"; reason: string }
  | { kind: "broken"; error: string }
  | { kind: "waiting" }
  | { kind: "endless" };
type Trace = {
  visits: (Visit & { from: Source[] })[];
  ending: Ending;
  last: Source[];
};
type World = { now: number; random: number };

const MAX_STEPS = 60;
const WORLDS: [World, World] = [
  { now: Date.UTC(2001, 0, 1), random: 0.01 },
  { now: Date.UTC(2040, 6, 15, 13, 45), random: 0.99 },
];

export async function check(graphs: Map<string, Graph>) {
  const usual = graphs.get("default");
  const edges: Edge[] = [];
  const errors = new Set<string>();
  const notes = new Set<string>();
  if (graphs.size === 0) errors.add("No graphs are exported");
  for (const [exported, graph] of graphs) {
    if (exported !== "default" && graph === usual) continue;
    const name =
      graph === usual ? `${graph.name || "default"} (default)` : exported;
    const explored = await explore(graph, name);
    edges.push(...explored.edges);
    for (const error of explored.errors) errors.add(`${name}: ${error}`);
    for (const note of explored.notes) notes.add(`${name}: ${note}`);
  }
  return {
    diagram: drawFlowchart(edges),
    errors: [...errors],
    notes: [...notes],
  };
}

/**
 * The steps a graph takes, each named once, in order. Every step gives its first case, except
 * that a person asked the same thing again gives the next one, so that the route leaves loops
 * such as revise-until-approved.
 */
export async function route(graph: Graph): Promise<string[]> {
  const { visits } = await rehearse(
    graph,
    { prefix: [], moveOn: true },
    WORLDS[0],
  );
  return [...new Set(visits.map((visit) => visit.name))];
}

async function explore(graph: Graph, name: string) {
  const edges = new Map<string, Edge>();
  const errors = new Set<string>();
  const notes = new Set<string>();
  const choices = new Map<string, Choice>();
  const prefixes = new Map<string, number[]>([["", []]]);
  const tried = new Set<string>();
  let finished = false;

  const learn = (trace: Trace) => {
    const taken = trace.visits.map((visit) => visit.choice);
    trace.visits.forEach((visit, i) => {
      let isNew = false;
      for (const from of visit.from) {
        isNew = addEdge(edges, name, from, boxFor(visit)) || isNew;
      }
      for (let index = 0; index < Math.max(visit.cases.length, 1); index++) {
        const key = JSON.stringify([visit.name, index]);
        const isNewChoice = !choices.has(key);
        choices.set(key, { name: visit.name, index });
        if (isNew || isNewChoice) {
          const prefix = [...taken.slice(0, i), index];
          prefixes.set(prefix.join(), prefix);
        }
      }
    });
    const { ending } = trace;
    if (ending.kind === "done") {
      finished = true;
      for (const from of trace.last)
        addEdge(edges, name, from, { kind: "end", label: "End" });
      for (const step of ending.unawaited)
        notes.add(`Ends without waiting for "${step}"`);
    } else if (ending.kind === "stopped") {
      const to: FlowNode = { kind: "end", label: `Stops: ${ending.reason}` };
      for (const from of trace.last) addEdge(edges, name, from, to);
    } else if (ending.kind === "broken") {
      errors.add(ending.error);
    } else if (ending.kind === "endless") {
      const loop = findLoop(trace.visits);
      if (!loop.some((visit) => visit.answeredBy === "person"))
        notes.add(`A path may never end: ${describeLoop(loop)}`);
    }
  };

  while (true) {
    const next = nextPlan(prefixes, choices, tried);
    if (!next) break;
    const [trace, other] = [
      await rehearse(graph, next, WORLDS[0]),
      await rehearse(graph, next, WORLDS[1]),
    ];
    learn(trace);
    if (trace.ending.kind === "waiting") {
      const before = trace.visits.at(-1);
      errors.add(
        `Waits for something outside step ${before ? `after "${before.name}"` : "at the start"}`,
      );
      break;
    }
    if (outline(trace) !== outline(other)) {
      errors.add(
        "The steps change with the time or random numbers. Use those inside step",
      );
      break;
    }
  }
  if (!finished && errors.size === 0) errors.add("No path reaches the end");
  return { edges: edges.values(), errors, notes };
}

type Plan = { prefix: number[]; repeated?: Choice; moveOn?: boolean };

function nextPlan(
  prefixes: Map<string, number[]>,
  choices: Map<string, Choice>,
  tried: Set<string>,
): Plan | undefined {
  for (const prefix of prefixes.values()) {
    for (const repeated of [undefined, ...choices.values()]) {
      const key = JSON.stringify([prefix, repeated]);
      if (tried.has(key)) continue;
      tried.add(key);
      return { prefix, repeated };
    }
  }
  return undefined;
}

let rehearsing: Promise<unknown> = Promise.resolve();

/** Rehearsals take turns, because each one replaces the global clock, random numbers, and console. */
function rehearse(graph: Graph, plan: Plan, world: World): Promise<Trace> {
  const trace = rehearsing.then(() => rehearseAlone(graph, plan, world));
  rehearsing = trace.catch(() => {});
  return trace;
}

async function rehearseAlone(
  graph: Graph,
  plan: Plan,
  world: World,
): Promise<Trace> {
  const visits: Trace["visits"] = [];
  const pending: { visit: Visit; finish: () => void }[] = [];
  let sources: Source[] = ["entry"];
  let completed: Source[] = ["entry"];
  let ending: Ending | undefined;

  const perform = (
    name: string,
    cases: readonly unknown[],
    answeredBy: AnsweredBy,
  ) => {
    if (ending) return new Promise<never>(() => {});
    if (visits.length === MAX_STEPS) {
      ending = { kind: "endless" };
      return new Promise<never>(() => {});
    }
    if (completed.length > 0) {
      sources = completed;
      completed = [];
    }
    const nth = visits.filter((visit) => visit.name === name).length + 1;
    const usual = plan.moveOn && answeredBy === "person" ? nth - 1 : 0;
    const wanted =
      plan.prefix[visits.length] ??
      (plan.repeated?.name === name ? plan.repeated.index : usual);
    const choice = wanted < cases.length ? wanted : 0;
    const visit = { name, cases, choice, nth, answeredBy, from: sources };
    visits.push(visit);
    const { promise, resolve } = Promise.withResolvers<unknown>();
    pending.push({
      visit,
      finish: () => resolve(structuredClone(cases[choice])),
    });
    return promise;
  };

  const restore = enter(world);
  try {
    rehearseWith(perform, async () =>
      graph(...Array(graph.length).fill("argument")),
    ).then(
      () =>
        (ending ??= {
          kind: "done",
          unawaited: pending.map(({ visit }) => visit.name),
        }),
      (error) => (ending ??= failure(error)),
    );
    while (true) {
      await new Promise((resolve) => setImmediate(resolve));
      if (ending) break;
      const step = pending.shift();
      if (!step) {
        ending = { kind: "waiting" };
        break;
      }
      completed.push(step.visit);
      step.finish();
    }
  } finally {
    restore();
  }
  return { visits, ending, last: completed.length > 0 ? completed : sources };
}

function failure(error: unknown): Ending {
  if (error instanceof GraphMistake)
    return { kind: "broken", error: error.message };
  if (
    error instanceof TypeError ||
    error instanceof ReferenceError ||
    error instanceof RangeError
  ) {
    return { kind: "broken", error: Bun.inspect(error).trim() };
  }
  return {
    kind: "stopped",
    reason: error instanceof Error ? error.message : String(error),
  };
}

function enter({ now, random }: World): () => void {
  const RealDate = Date;
  const realRandom = Math.random;
  const realConsole = { ...console };
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length > 0 ? args : [now], newTarget),
    apply: () => new RealDate(now).toString(),
    get: (target, key, receiver) =>
      key === "now" ? () => now : Reflect.get(target, key, receiver),
  });
  Math.random = () => random;
  for (const key of ["log", "info", "debug", "warn", "error"] as const)
    console[key] = () => {};
  return () => {
    globalThis.Date = RealDate;
    Math.random = realRandom;
    Object.assign(console, realConsole);
  };
}

function boxFor({ name, answeredBy }: Visit): FlowNode {
  return { kind: answeredBy === "person" ? "question" : "step", label: name };
}

function addEdge(
  edges: Map<string, Edge>,
  graph: string,
  source: Source,
  to: FlowNode,
): boolean {
  const from: FlowNode =
    source === "entry" ? { kind: "entry", label: graph } : boxFor(source);
  const answer =
    source === "entry" ? "" : describeCase(source.cases, source.choice);
  const nth = source === "entry" ? 1 : source.nth;
  const key = JSON.stringify([from, answer, to]);
  const known = edges.get(key);
  if (known) {
    known.nth = Math.min(known.nth, nth);
    return false;
  }
  edges.set(key, { from, answer, to, nth });
  return true;
}

function describeCase(cases: readonly unknown[], choice: number): string {
  const value = cases[choice];
  if (cases.length < 2) return "";
  if (typeof value !== "object" || value === null) return String(value);
  const differing = Object.entries(value).filter(([field, one]) =>
    cases.some(
      (other) =>
        !Bun.deepEquals(
          (other as Record<string, unknown> | null)?.[field],
          one,
        ),
    ),
  );
  return differing
    .map(
      ([field, one]) =>
        `${field}: ${typeof one === "string" ? one : JSON.stringify(one)}`,
    )
    .join(", ");
}

function outline(trace: Trace): string {
  return JSON.stringify([
    trace.visits.map((visit) => visit.name),
    trace.ending.kind,
  ]);
}

function findLoop(visits: Visit[]): Visit[] {
  const tail = visits.slice(-MAX_STEPS / 2);
  const words = tail.map(describeVisit);
  const period = words.findIndex(
    (_, p) => p > 0 && words.every((word, i) => i < p || word === words[i - p]),
  );
  return period < 0 ? tail : tail.slice(0, period);
}

function describeLoop(loop: Visit[]): string {
  const words = loop.map(describeVisit);
  const rotations = words.map((_, i) =>
    [...words.slice(i), ...words.slice(0, i)].join(" → "),
  );
  return `${rotations.sort()[0]} → …`;
}

function describeVisit({ name, cases, choice }: Visit): string {
  const answer = describeCase(cases, choice);
  return answer ? `${name} (${answer})` : name;
}
