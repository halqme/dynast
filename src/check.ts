import { AsyncLocalStorage } from "node:async_hooks";
import {
  drawFramedChart,
  drawSplitCharts,
  EXPORTED_FRAME,
  type Edge,
  type FlowNode,
} from "./flowchart.ts";
import { GraphMistake, rehearseWith, type StepKind } from "./rehearsal.ts";
import { subgraphName } from "./step.ts";

export type Graph = (...args: string[]) => unknown;

type FrameName = string;
type Choice = { frame: FrameName; name: string; index: number };
type VisitKind = Exclude<FlowNode["kind"], "entry" | "end">;
type Visit = {
  kind: VisitKind;
  name: string;
  frame: FrameName;
  cases: readonly unknown[];
  choice: number;
  nth: number;
  /** The box of the graph whose run holds this visit. */
  within?: Visit;
  returned?: { value: unknown };
};
type Source = Visit | "entry";
type Ending =
  | { kind: "done"; unawaited: string[] }
  | { kind: "stopped"; reason: string }
  | { kind: "broken"; error: string }
  | { kind: "waiting" }
  | { kind: "endless"; frame: FrameName };
type Exit = { frame: FrameName; last: Source[]; stopped?: string };
type Trace = {
  visits: (Visit & { from: Source[] })[];
  exits: Exit[];
  ending: Ending;
  last: Source[];
};
type World = { now: number; random: number };
type Frame = {
  name: FrameName;
  sources: Source[];
  completed: Source[];
  /** Shared by the runs of a graph that calls itself, so that a recursion ends as a loop does. */
  steps: { count: number };
  box?: Visit;
  parent?: Frame;
  seen: Map<string, number>;
};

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
    framedChart: drawFramedChart(edges),
    splitCharts: drawSplitCharts(edges),
    errors: [...errors],
    notes: [...notes],
  };
}

export async function route(graph: Graph): Promise<string[]> {
  const { visits } = await rehearse(
    graph,
    { prefix: [], advanceRepeatedQuestions: true },
    WORLDS[0],
  );
  const frame = subgraphName(graph) ?? EXPORTED_FRAME;
  return [
    ...new Set(
      visits
        .filter((visit) => visit.frame === frame)
        .map((visit) => visit.name),
    ),
  ];
}

function nodeKey(frame: FrameName, node: FlowNode): string {
  return JSON.stringify([frame, node]);
}

async function explore(graph: Graph, name: string) {
  const edges = new Map<string, Edge & { returned?: string }>();
  const returns = new Map<string, Map<string, unknown>>();
  const errors = new Set<string>();
  const notes = new Set<string>();
  const choices = new Map<string, Choice>();
  const prefixes = new Map<string, number[]>([["", []]]);
  const tried = new Set<string>();
  let finished = false;

  const addEdge = (frame: FrameName, source: Source, to: FlowNode) => {
    const from: FlowNode =
      source === "entry"
        ? { kind: "entry", label: frame || name }
        : boxFor(source);
    let answer = "";
    let returned: string | undefined;
    if (source !== "entry" && source.returned) {
      returned = Bun.inspect(source.returned.value);
      const key = nodeKey(frame, from);
      const seen = returns.get(key) ?? new Map<string, unknown>();
      returns.set(key, seen);
      seen.set(returned, source.returned.value);
    } else if (source !== "entry") {
      answer = describeCase(source.cases, source.choice);
    }
    const nth = source === "entry" ? 1 : source.nth;
    const key = JSON.stringify([frame, from, answer, returned, to]);
    const known = edges.get(key);
    if (known) {
      known.nth = Math.min(known.nth, nth);
      return false;
    }
    edges.set(key, { frame, from, answer, to, nth, returned });
    return true;
  };

  const learn = (trace: Trace) => {
    const taken = trace.visits.map((visit) => visit.choice);
    trace.visits.forEach((visit, i) => {
      let isNew = false;
      for (const from of visit.from) {
        isNew = addEdge(visit.frame, from, boxFor(visit)) || isNew;
      }
      for (let index = 0; index < Math.max(visit.cases.length, 1); index++) {
        const key = JSON.stringify([visit.frame, visit.name, index]);
        const isNewChoice = !choices.has(key);
        choices.set(key, { frame: visit.frame, name: visit.name, index });
        if (isNew || isNewChoice) {
          const prefix = [...taken.slice(0, i), index];
          prefixes.set(prefix.join(), prefix);
        }
      }
    });
    for (const exit of trace.exits) {
      const to: FlowNode = {
        kind: "end",
        label: exit.stopped === undefined ? "Return" : `Stops: ${exit.stopped}`,
      };
      for (const from of exit.last) addEdge(exit.frame, from, to);
    }
    const { ending } = trace;
    if (ending.kind === "done") {
      finished = true;
      for (const from of trace.last)
        addEdge(EXPORTED_FRAME, from, { kind: "end", label: "End" });
      for (const step of ending.unawaited)
        notes.add(`Ends without waiting for "${step}"`);
    } else if (ending.kind === "stopped") {
      const to: FlowNode = { kind: "end", label: `Stops: ${ending.reason}` };
      for (const from of trace.last) addEdge(EXPORTED_FRAME, from, to);
    } else if (ending.kind === "broken") {
      errors.add(ending.error);
    } else if (ending.kind === "endless") {
      const loop = findLoop(
        trace.visits.filter((visit) => visit.frame === ending.frame),
      );
      if (!asksPerson(loop, trace.visits))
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
  return { edges: labelReturns(edges.values(), returns), errors, notes };
}

function labelReturns(
  edges: Iterable<Edge & { returned?: string }>,
  returns: Map<string, Map<string, unknown>>,
): Edge[] {
  return [...edges].map(({ returned, ...edge }) => {
    if (returned === undefined) return edge;
    const seen = returns.get(nodeKey(edge.frame, edge.from)) ?? new Map();
    const keys = [...seen.keys()];
    return {
      ...edge,
      answer: describeCase([...seen.values()], keys.indexOf(returned)),
    };
  });
}

type Plan = {
  prefix: number[];
  repeated?: Choice;
  advanceRepeatedQuestions?: boolean;
};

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

const frames = new AsyncLocalStorage<Frame>();

function newFrame(name: FrameName, box?: Visit, parent?: Frame): Frame {
  let caller = parent;
  while (caller && caller.name !== name) caller = caller.parent;
  return {
    name,
    sources: ["entry"],
    completed: ["entry"],
    steps: caller?.steps ?? { count: 0 },
    seen: new Map(),
    box,
    parent,
  };
}

async function rehearseAlone(
  graph: Graph,
  plan: Plan,
  world: World,
): Promise<Trace> {
  const visits: Trace["visits"] = [];
  const exits: Exit[] = [];
  const pending: { visit: Visit; finish: () => void }[] = [];
  const top = newFrame(EXPORTED_FRAME);
  const timesAsked = new Map<string, number>();
  let ending: Ending | undefined;
  const never = () => new Promise<never>(() => {});

  const visitUnlessEnded = (
    kind: VisitKind,
    name: string,
    cases: readonly unknown[],
    choose: () => number,
  ) => {
    const frame = frames.getStore() ?? top;
    if (ending) return undefined;
    if (frame.steps.count === MAX_STEPS) {
      ending = { kind: "endless", frame: frame.name };
      return undefined;
    }
    frame.steps.count++;
    if (frame.completed.length > 0) {
      frame.sources = frame.completed;
      frame.completed = [];
    }
    const seenKey = JSON.stringify([kind === "graph", name]);
    const nth = (frame.seen.get(seenKey) ?? 0) + 1;
    frame.seen.set(seenKey, nth);
    const choice = choose();
    const made: Trace["visits"][number] = {
      kind,
      name,
      frame: frame.name,
      cases,
      choice: choice < cases.length ? choice : 0,
      nth,
      within: frame.box,
      from: frame.sources,
    };
    visits.push(made);
    return { frame, made };
  };

  const rehearsal = {
    step(name: string, cases: readonly unknown[], stepKind: StepKind) {
      const index = visits.length;
      const frameName = frames.getStore()?.name ?? EXPORTED_FRAME;
      const kind =
        stepKind === "ask"
          ? "question"
          : stepKind === "decide"
            ? "decision"
            : "step";
      const at = visitUnlessEnded(kind, name, cases, () => {
        let usual = 0;
        if (plan.advanceRepeatedQuestions && kind === "question") {
          // Counted across the runs of a graph, because a loop outside it starts it afresh.
          const key = JSON.stringify([frameName, name]);
          const asked = timesAsked.get(key) ?? 0;
          timesAsked.set(key, asked + 1);
          usual = asked % Math.max(cases.length, 1);
        }
        return (
          plan.prefix[index] ??
          (plan.repeated?.name === name && plan.repeated.frame === frameName
            ? plan.repeated.index
            : usual)
        );
      });
      if (!at) return never();
      const { frame, made } = at;
      const { promise, resolve } = Promise.withResolvers<unknown>();
      pending.push({
        visit: made,
        finish: () => {
          frame.completed.push(made);
          resolve(structuredClone(cases[made.choice]));
        },
      });
      return promise;
    },
    async graph<T>(name: string, run: () => T | Promise<T>): Promise<T> {
      const at = visitUnlessEnded("graph", name, [], () => 0);
      if (!at) return never();
      const { frame, made } = at;
      const inner = newFrame(name, made, frame);
      const lastOf = () =>
        inner.completed.length > 0 ? inner.completed : inner.sources;
      try {
        const result = await frames.run(inner, run);
        exits.push({ frame: name, last: lastOf() });
        made.returned = { value: result };
        frame.completed.push(made);
        return result;
      } catch (error) {
        const ended = failure(error);
        if (ended.kind === "stopped")
          exits.push({ frame: name, last: lastOf(), stopped: ended.reason });
        frame.completed.push(made);
        throw error;
      }
    },
  };

  const restore = enter(world);
  try {
    rehearseWith(rehearsal, async () =>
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
      step.finish();
    }
  } finally {
    restore();
  }
  return {
    visits,
    exits,
    ending,
    last: top.completed.length > 0 ? top.completed : top.sources,
  };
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

function boxFor({ kind, name }: Visit): FlowNode {
  return { kind, label: name };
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
    trace.visits.map((visit) => [visit.frame, visit.name]),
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

/** Whether a person is asked in the loop, or in a graph that the loop runs. */
function asksPerson(loop: Visit[], visits: Visit[]): boolean {
  const boxes = new Set(loop);
  return visits.some((visit) => {
    if (visit.kind !== "question") return false;
    for (let at: Visit | undefined = visit; at; at = at.within)
      if (boxes.has(at)) return true;
    return false;
  });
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
