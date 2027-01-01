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
import { STOPPED_EXAMPLE } from "./stop.ts";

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
  /** Whether the checker may make it throw. `sh` reports a failing command in its result. */
  canFail: boolean;
  /** Whether it has a signal, and so may throw the reason of that. */
  canStop: boolean;
  failed?: true;
  stopped?: true;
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
  | { kind: "escaped" }
  | { kind: "endless"; frame: FrameName };
type Exit = {
  frame: FrameName;
  last: Source[];
  stopped?: string;
  failed?: MadeUp;
};
type Trace = {
  visits: (Visit & { from: Source[] })[];
  exits: Exit[];
  ending: Ending;
  /** The failure that the checker made, which nothing caught. */
  escaped?: MadeUp;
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

/** The reasons of `AbortSignal.timeout` and of `abort()`, which a graph may tell apart by name. */
const STOPS = ["TimeoutError", "AbortError"];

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
  const seenChoices = new Set<string>();
  const prefixes = new Map<string, Prefix>([["", { choices: [], tried: 0 }]]);
  const endedByFailure = new Set<string>();
  let finished = false;

  const addEdge = (frame: FrameName, source: Source, to: FlowNode) => {
    const from: FlowNode =
      source === "entry"
        ? { kind: "entry", label: frame || name }
        : boxFor(source);
    let answer = "";
    let returned: string | undefined;
    const failed = source !== "entry" && source.failed;
    const labeled = source === "entry" || failed ? undefined : source;
    if (labeled?.returned) {
      returned = Bun.inspect(labeled.returned.value);
      const key = nodeKey(frame, from);
      const seen = returns.get(key) ?? new Map<string, unknown>();
      returns.set(key, seen);
      seen.set(returned, labeled.returned.value);
    } else if (labeled) {
      answer = describeCase(labeled.cases, labeled.choice);
    }
    const nth = source === "entry" ? 1 : source.nth;
    const stopped = source !== "entry" && source.stopped;
    const key = JSON.stringify([frame, from, answer, returned, to, failed]);
    const known = edges.get(key);
    if (known) {
      known.nth = Math.min(known.nth, nth);
      if (!stopped) delete known.stopped;
      return false;
    }
    edges.set(key, {
      frame,
      from,
      answer,
      to,
      nth,
      returned,
      ...(failed && { failed }),
      ...(stopped && { stopped }),
    });
    return true;
  };

  const learn = (trace: Trace) => {
    const taken = trace.visits.map((visit) => visit.choice);
    // A failure that leaves the graph is drawn only from the steps that ran after it, such as in
    // a `finally`, and not from those it passed straight through.
    const { escaped } = trace;
    const order = new Map<Visit, number>(
      trace.visits.map((visit, i) => [visit, i]),
    );
    const afterEscape = (sources: Source[]) =>
      sources.filter(
        (source) =>
          source !== "entry" &&
          (order.get(source) ?? -1) >= (escaped?.visitsBefore ?? 0),
      );
    const exits = trace.exits.map((exit) =>
      exit.failed && exit.failed === escaped
        ? { ...exit, last: afterEscape(exit.last) }
        : exit,
    );
    const last =
      trace.ending.kind === "escaped" ? afterEscape(trace.last) : trace.last;
    const caught = new Set<Source>([
      ...trace.visits.flatMap((visit) => visit.from),
      ...exits.flatMap((exit) => exit.last),
      ...last,
    ]);
    trace.visits.forEach((visit, i) => {
      let isNew = false;
      for (const from of visit.from) {
        isNew = addEdge(visit.frame, from, boxFor(visit)) || isNew;
      }
      const count = failChoice(visit) + waysToFail(visit);
      for (let index = 0; index < count; index++) {
        const key = JSON.stringify([visit.frame, visit.name, index]);
        const isNewChoice = !seenChoices.has(key);
        seenChoices.add(key);
        // Failing at every visit is how a retry loop is followed, but it only cuts short the
        // paths of a step whose failure nothing catches.
        if (
          index < failChoice(visit) ||
          (visit.failed && index === visit.choice && caught.has(visit))
        )
          choices.set(key, { frame: visit.frame, name: visit.name, index });
        const prefix = [...taken.slice(0, i), index];
        const known = prefix.join();
        if (
          (isNew || isNewChoice) &&
          !endedByFailure.has(known) &&
          !prefixes.has(known)
        )
          prefixes.set(known, { choices: prefix, tried: 0 });
      }
    });
    for (const exit of exits) {
      const to: FlowNode = {
        kind: "end",
        label: exit.failed
          ? "Fails"
          : exit.stopped === undefined
            ? "Return"
            : `Stops: ${exit.stopped}`,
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
    } else if (ending.kind === "escaped") {
      for (const from of last)
        addEdge(EXPORTED_FRAME, from, { kind: "end", label: "Fails" });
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
    const next = nextPlan(prefixes, [...choices.values()]);
    if (!next) break;
    const [trace, other] = [
      await rehearse(graph, next, WORLDS[0]),
      await rehearse(graph, next, WORLDS[1]),
    ];
    learn(trace);
    if (!next.repeated)
      next.from.reached = new Set(
        trace.visits.slice(next.prefix.length).map(stepKey),
      );
    if (trace.ending.kind === "escaped" && !next.repeated) {
      endedByFailure.add(next.prefix.join());
      prefixes.delete(next.prefix.join());
    }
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

type Prefix = {
  choices: number[];
  /** The steps that its path without a repeated choice visits after it. */
  reached?: Set<string>;
  /** How many of the choices it was tried with, in their order. */
  tried: number;
};

function nextPlan(
  prefixes: Map<string, Prefix>,
  choices: Choice[],
): (Plan & { from: Prefix }) | undefined {
  for (const from of prefixes.values()) {
    if (!from.reached) return { prefix: from.choices, from };
    while (from.tried < choices.length) {
      const repeated = choices[from.tried++]!;
      // A choice of a step that the path does not reach would only run the same path again.
      if (from.reached.has(stepKey(repeated)))
        return { prefix: from.choices, repeated, from };
    }
  }
  return undefined;
}

function stepKey({ frame, name }: { frame: FrameName; name: string }): string {
  return JSON.stringify([frame, name]);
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
  let escaped: MadeUp | undefined;
  /** By the error, or by whatever else the graph gave `abort` as the reason. */
  const madeUp = new Map<unknown, MadeUp>();
  const never = () => new Promise<never>(() => {});

  const visitUnlessEnded = (
    kind: VisitKind,
    name: string,
    cases: readonly unknown[],
    { canFail, canStop }: Pick<Visit, "canFail" | "canStop">,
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
    const way = choice - failChoice({ cases });
    const failed = way >= 0 && way < waysToFail({ canFail, canStop });
    const made: Trace["visits"][number] = {
      kind,
      name,
      frame: frame.name,
      cases,
      choice: failed || choice < cases.length ? choice : 0,
      canFail,
      canStop,
      ...(failed && { failed }),
      ...(failed && way > 0 && { stopped: true }),
      nth,
      within: frame.box,
      from: frame.sources,
    };
    visits.push(made);
    return { frame, made };
  };

  const rehearsal = {
    step(
      name: string,
      cases: readonly unknown[],
      stepKind: StepKind,
      signal: AbortSignal | undefined,
    ) {
      const index = visits.length;
      const frameName = frames.getStore()?.name ?? EXPORTED_FRAME;
      const kind =
        stepKind === "ask"
          ? "question"
          : stepKind === "decide"
            ? "decision"
            : "step";
      const canFail = stepKind !== "sh";
      const may = { canFail, canStop: canFail && signal !== undefined };
      const at = visitUnlessEnded(kind, name, cases, may, () => {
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
      const { promise, resolve, reject } = Promise.withResolvers<unknown>();
      pending.push({
        visit: made,
        finish: () => {
          frame.completed.push(made);
          if (made.failed) {
            const stop = STOPS[made.choice - failChoice(made) - 1];
            const error =
              stop === undefined
                ? new Error(`"${name}" failed`)
                : stop === "AbortError" && signal?.aborted
                  ? signal.reason
                  : new DOMException(`"${name}" was stopped`, stop);
            if (!madeUp.has(error))
              madeUp.set(error, { visitsBefore: visits.length });
            reject(error);
          } else resolve(structuredClone(cases[made.choice]));
        },
      });
      return promise;
    },
    async graph<T>(name: string, run: () => T | Promise<T>): Promise<T> {
      const at = visitUnlessEnded("graph", name, [], NEVER_FAILS, () => 0);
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
        const failed = madeUp.get(error);
        if (failed) {
          exits.push({ frame: name, last: lastOf(), failed });
          made.failed = true;
        } else if (ended.kind === "stopped")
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
      (error) => {
        const failed = madeUp.get(error);
        if (!failed) ending ??= failure(error);
        else if (!ending) {
          ending = { kind: "escaped" };
          escaped = failed;
        }
      },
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
    escaped,
    last: top.completed.length > 0 ? top.completed : top.sources,
  };
}

/** A failure that the checker made a step throw, so that what catches it is followed. */
type MadeUp = {
  /** How many steps had started when it was thrown. */
  visitsBefore: number;
};

const NEVER_FAILS = { canFail: false, canStop: false };

/** Each has a choice of its own, after the cases. */
function waysToFail({
  canFail,
  canStop,
}: Pick<Visit, "canFail" | "canStop">): number {
  return (canFail ? 1 : 0) + (canStop ? STOPS.length : 0);
}

/** The first choice that makes a step fail, after its cases. */
function failChoice({ cases }: { cases: readonly unknown[] }): number {
  return Math.max(cases.length, 1);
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
  if (value === STOPPED_EXAMPLE) return "stopped";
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

function describeVisit({ name, cases, choice, failed }: Visit): string {
  const answer = failed ? "fails" : describeCase(cases, choice);
  return answer ? `${name} (${answer})` : name;
}
