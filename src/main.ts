#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  chooseAgent,
  chooseAcpAgent,
  GRAPH_FILE,
  LOCAL_FILE,
  useAgents,
} from "./agents/agents.ts";
import { ANSWER_COMMAND, serveAnswer } from "./agents/answer.ts";
import { check, type Graph, route } from "./graph/check.ts";
import { commandHelp, overview } from "./cli/help.ts";
import * as dynast from "./index.ts";
import { logEvent, logFailure, openSession } from "./runtime/log.ts";
import { killAllTrees } from "./runtime/process.ts";
import { abandonSteps, setDetail } from "./runtime/progress.ts";
import { resume } from "./runtime/resume.ts";
import { silentAfter } from "./runtime/silence.ts";
import { endSilences } from "./runtime/silence-control.ts";
import { runAndLogGraph, subgraphName } from "./graph/step.ts";
import { skillList, skills } from "./cli/skills.ts";
import { cancelWait, showOutcome } from "./terminal/terminal.ts";

class UserFacingError extends Error {}

function findGraphFile(): string | undefined {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const file = join(dir, GRAPH_FILE);
    if (existsSync(file)) return file;
    if (dir === dirname(dir)) return undefined;
  }
}

Bun.plugin({
  name: "dynast",
  setup(build) {
    build.module("dynast", () => ({
      exports: { ...dynast },
      loader: "object",
    }));
  },
});

async function loadGraphs(file: string, { moveThere = true } = {}) {
  if (moveThere) process.chdir(dirname(file));
  const shared: Record<string, unknown> = await import(file);
  const localFile = join(dirname(file), LOCAL_FILE);
  const local: Record<string, unknown> = existsSync(localFile)
    ? await import(localFile)
    : {};
  useAgents(shared.agents, local.agents);
  const graphs = new Map<string, Graph>();
  for (const [name, value] of Object.entries(shared)) {
    if (typeof value === "function") graphs.set(name, value as Graph);
  }
  return graphs;
}

function runGraph(name: string, graph: Graph, args: string[]) {
  const logsItself = subgraphName(graph) !== undefined;
  if (logsItself) return graph(...args);
  return runAndLogGraph(name, args, () => graph(...args));
}

function graphName(exported: string, graph: Graph): string {
  return exported === "default" ? graph.name || "default" : exported;
}

function choose(
  graphs: Map<string, Graph>,
  words: string[],
): [Graph, string[], string] {
  const usual = graphs.get("default");
  const [first, ...rest] = words;
  if (first !== undefined) {
    const named =
      graphs.get(first) ?? (usual?.name === first ? usual : undefined);
    if (named) return [named, rest, first];
    if (usual && rest.length === 0)
      return [usual, words, graphName("default", usual)];
  }
  const names = [...graphs].map(([name, graph]) =>
    name === "default" ? `  ${graph.name || "default"} (default)` : `  ${name}`,
  );
  const problem =
    first === undefined
      ? "Give a request or the name of a graph"
      : usual
        ? `There is no graph named "${first}". Put quotes around a whole request`
        : `There is no graph named "${first}", and no default graph`;
  throw new UserFacingError(
    `${problem}\nGraphs:\n${names.join("\n") || "  none"}`,
  );
}

async function askAgent(request: string) {
  const answer = await dynast.agent("Ask the agent", request);
  const alreadyOnScreen = process.stdout.isTTY && process.stderr.isTTY;
  if (!alreadyOnScreen) await Bun.write(Bun.stdout, `${answer}\n`);
}

/** The composer draws on stdout and reads keys from stdin. It loads only when it is used. */
function canCompose(): boolean {
  return Boolean(
    process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY,
  );
}

async function composeForAgent() {
  chooseAgent();
  const { compose } = await import("./terminal/composer.ts");
  const composed = await compose([{ label: "an agent" }]);
  if (composed?.kind !== "send") return quit();
  return askAgent(composed.request);
}

type Destination = {
  label: string;
  name?: string;
  isDefault: boolean;
  steps: () => Promise<readonly string[]>;
  start: (request: string) => Promise<unknown>;
};

function listGraphs(graphs: Map<string, Graph>): Destination[] {
  return [...graphs]
    .sort(([a], [b]) => (a === "default" ? -1 : b === "default" ? 1 : 0))
    .map(([name, graph]) => {
      const isDefault = name === "default";
      let steps: Promise<readonly string[]> | undefined;
      return {
        label: isDefault ? `${graphName(name, graph)} (default)` : name,
        name: graphName(name, graph),
        isDefault,
        steps: () => (steps ??= route(graph)),
        start: async (request) =>
          runGraph(graphName(name, graph), graph, [request]),
      };
    });
}

async function printResult(result: unknown) {
  if (typeof result === "string") await Bun.write(Bun.stdout, `${result}\n`);
}

function reasonFor(error: unknown): string {
  return isDeliberate(error) ? error.message : Bun.inspect(error);
}

async function runAndStay(destination: Destination, request: string) {
  try {
    await printResult(await destination.start(request));
    showOutcome("done");
  } catch (error) {
    abandonSteps();
    const reason = reasonFor(error);
    logFailure(reason);
    console.error(reason);
    showOutcome("error");
  }
}

type Next =
  | { mode: "write"; draft: string; target: number }
  | { mode: "chat"; draft: string; send: boolean };

async function writeAndRun(first: Next["mode"]): Promise<never> {
  const file = findGraphFile();
  const destinations: Destination[] = file
    ? listGraphs(await loadGraphs(file))
    : [
        {
          label: "an agent",
          isDefault: true,
          steps: async () => [],
          start: (request) => askAgent(request),
        },
      ];
  let chatAgent = first === "chat" || !file ? chooseAcpAgent() : undefined;
  if (!file && first === "write")
    console.error(`No ${GRAPH_FILE} found, so asking an agent once`);
  const [{ compose }, { chat }, { openSession }] = await Promise.all([
    import("./terminal/composer.ts"),
    import("./terminal/chat.ts"),
    import("./agents/acp.ts"),
  ]);
  let next: Next =
    first === "chat"
      ? { mode: "chat", draft: "", send: false }
      : { mode: "write", draft: "", target: 0 };
  while (true) {
    if (next.mode === "chat") {
      try {
        chatAgent ??= chooseAcpAgent();
      } catch (error) {
        console.error(reasonFor(error));
        next = { mode: "write", draft: next.draft, target: 0 };
        continue;
      }
      const agentCommand = chatAgent.command;
      logEvent({ event: "chat", agent: agentCommand, from: chatAgent.from });
      const ended = await chat({
        agentName: agentCommand,
        open: (events) => openSession(agentCommand.trim().split(/\s+/), events),
        usual: file ? destinations.find((each) => each.isDefault) : undefined,
        others: file ? destinations.filter((each) => !each.isDefault) : [],
        hasGraphs: file !== undefined,
        draft: next.draft,
        send: next.send,
      });
      if (ended === undefined) return quit();
      const target = Math.max(
        0,
        destinations.findIndex((each) => each === ended.target),
      );
      if (ended.kind === "write") {
        next = { mode: "write", draft: ended.text, target };
        continue;
      }
      await runAndStay(destinations[target] as Destination, ended.request);
      next = { mode: "write", draft: "", target };
      continue;
    }
    const routes = await Promise.all(destinations.map((each) => each.steps()));
    const composed = await compose(
      destinations.map(({ label, name }, i) => ({
        label,
        name,
        steps: routes[i],
      })),
      { draft: next.draft, target: next.target, chat: true },
    );
    if (composed === undefined) return quit();
    if (composed.kind === "chat") {
      next = { mode: "chat", draft: composed.draft, send: composed.send };
      continue;
    }
    const destination = destinations[composed.target] as Destination;
    await runAndStay(destination, composed.request);
    next = { mode: "write", draft: "", target: composed.target };
  }
}

async function startChat(words: string[]) {
  if (words.length > 0)
    throw new UserFacingError(
      "dynast chat takes no request. Write it in the chat",
    );
  if (!canCompose())
    throw new UserFacingError(
      "dynast chat needs a terminal for stdin, stdout, and stderr",
    );
  await writeAndRun("chat");
}

async function run(words: string[]) {
  if (words.length === 0 && canCompose()) await writeAndRun("write");
  const file = findGraphFile();
  if (file === undefined) {
    const [request] = words;
    if (request === undefined || words.length > 1) {
      throw new UserFacingError(
        `Without ${GRAPH_FILE} there are no graphs to name. Put quotes around a request`,
      );
    }
    console.error(`No ${GRAPH_FILE} found, so asking an agent once`);
    return askAgent(request);
  }
  const [graph, args, name] = choose(await loadGraphs(file), words);
  await printResult(await runGraph(name, graph, args));
}

async function goOn(words: string[]) {
  const [session, ...rest] = words;
  if (rest.length > 0)
    throw new UserFacingError(
      "dynast resume takes the name of one session folder, or nothing",
    );
  const file = findGraphFile();
  if (file === undefined)
    throw new UserFacingError(
      `No ${GRAPH_FILE} found, so there is no run to resume`,
    );
  const stop = (reason: string): never => {
    console.error(reason);
    return interrupt(1);
  };
  const { graph: name, args } = resume(dirname(file), session, stop);
  const graphs = await loadGraphs(file);
  const usual = graphs.get("default");
  const graph =
    graphs.get(name) ??
    (usual && graphName("default", usual) === name ? usual : undefined) ??
    [...graphs.values()].find((each) => subgraphName(each) === name);
  if (graph === undefined)
    throw new UserFacingError(
      `${GRAPH_FILE} no longer has the graph "${name}" that the run ran`,
    );
  await printResult(await runGraph(name, graph, args as string[]));
}

async function loadAgents() {
  const file = findGraphFile();
  if (file) await loadGraphs(file, { moveThere: false });
}

type Draw = (
  checked: Awaited<ReturnType<typeof check>>,
) => string | Promise<string>;

async function checkFiles(
  files: string[],
  draw: Draw,
  header = (file: string) => `%% ${file}`,
): Promise<number> {
  const found = findGraphFile();
  const targets =
    files.length > 0
      ? files.map((file) => resolve(file))
      : found
        ? [found]
        : [];
  if (targets.length === 0) throw new UserFacingError(`No ${GRAPH_FILE} found`);
  let failed = false;
  for (const file of targets) {
    if (!existsSync(file)) throw new UserFacingError(`${file} does not exist`);
    const checked = await check(await loadGraphs(file));
    const { errors, notes } = checked;
    if (targets.length > 1) console.log(header(file));
    console.log(await draw(checked));
    for (const note of notes) console.error(`note: ${note}`);
    for (const error of errors) console.error(`error: ${error}`);
    failed ||= errors.length > 0;
    if (errors.length === 0) console.error("No mistakes found.");
  }
  return failed ? 1 : 0;
}

async function printSkill([name = "dynast", ...rest]: string[]) {
  const skill = skills.get(name);
  if (!skill || rest.length > 0)
    throw new UserFacingError(
      `Give the name of one skill\nSkills:\n${skillList}`,
    );
  await Bun.write(Bun.stdout, skill.text);
}

function isHelpFlag(word: string | undefined): boolean {
  return word === "--help" || word === "-h";
}

function takeLeadingOptions(words: string[]): string[] {
  const [first, ...rest] = words;
  if (first === undefined || isHelpFlag(first) || !/^--\S+$/.test(first))
    return words;
  if (first !== "--verbose" && first !== "--quiet")
    throw new UserFacingError(`There is no option ${first}`);
  setDetail(first === "--verbose" ? "verbose" : "quiet");
  return takeLeadingOptions(rest);
}

async function main([command, ...given]: string[]): Promise<number> {
  const takesOptions =
    command === "run" ||
    command === "resume" ||
    command === "once" ||
    command === "agent";
  const words = takesOptions ? takeLeadingOptions(given) : given;
  const [first, ...rest] = words;
  if (command === undefined) {
    console.log(overview);
    return 0;
  }
  if (command === "help" || isHelpFlag(command)) {
    const text = first === undefined ? overview : commandHelp.get(first);
    if (text === undefined || rest.length > 0)
      throw new UserFacingError(`There is no such command\n\n${overview}`);
    console.log(text);
    return 0;
  }
  const help = commandHelp.get(command);
  if (help !== undefined && isHelpFlag(first) && rest.length === 0) {
    console.log(help);
    return 0;
  }
  if (LOGGED.has(command)) {
    silentAfter();
    startSession();
  }
  if (command === "run") {
    await run(words);
    return 0;
  }
  if (command === "chat") {
    await startChat(words);
    return 0;
  }
  if (command === "resume") {
    await goOn(words);
    return 0;
  }
  if (command === "agent")
    console.error(
      "dynast agent is now dynast once. The old name goes away in a later version",
    );
  const isOnce = command === "once" || command === "agent";
  if (isOnce && words.length === 0 && canCompose()) {
    await loadAgents();
    await composeForAgent();
    return 0;
  }
  if (isOnce && first !== undefined && rest.length === 0) {
    await loadAgents();
    await askAgent(first);
    return 0;
  }
  if (command === "ask" && first !== undefined) {
    const choices = rest.length > 0 ? rest : ["Yes", "No"];
    return (await dynast.ask(first, choices)) === choices[0] ? 0 : 1;
  }
  if (command === "check")
    return checkFiles(words, ({ framedChart }) => framedChart);
  if (command === "view") {
    const { drawText } = await import("./terminal/view.ts");
    const width = process.stdout.isTTY ? process.stdout.columns : undefined;
    return checkFiles(
      words,
      async ({ splitCharts }) => {
        const drawn: string[] = [];
        for (const diagram of splitCharts)
          drawn.push(await drawText(diagram, width));
        return drawn.join("\n\n");
      },
      (file) => file,
    );
  }
  if (command === ANSWER_COMMAND && first !== undefined && rest[0]) {
    await serveAnswer(first, JSON.parse(rest[0]));
    return 0;
  }
  if (command === "skill") {
    await printSkill(words);
    return 0;
  }
  throw new UserFacingError(help ?? overview);
}

const LOGGED = new Set(["run", "resume", "chat", "once", "agent"]);

function startSession() {
  const config = findGraphFile();
  openSession({
    words: process.argv.slice(2),
    cwd: process.cwd(),
    project: config ? dirname(config) : process.cwd(),
    config,
  });
}

function isDeliberate(error: unknown): error is Error {
  return (
    error instanceof UserFacingError ||
    error instanceof DOMException ||
    (error instanceof Error && error.name === "Error")
  );
}

function finish(code: number): never {
  cancelWait();
  endSilences();
  logEvent({ event: "end", code });
  killAllTrees();
  process.exit(code);
}

function interrupt(code: number): never {
  abandonSteps();
  showOutcome("idle");
  finish(code);
}

/** The person chose to leave, so nothing failed. */
function quit(): never {
  return interrupt(0);
}

process.on("SIGINT", () => interrupt(130));
process.on("SIGTERM", () => interrupt(143));
process.on("SIGHUP", () => finish(129));

try {
  const code = await main(process.argv.slice(2));
  showOutcome("done");
  finish(code);
} catch (error) {
  abandonSteps();
  const reason = reasonFor(error);
  logFailure(reason);
  console.error(reason);
  showOutcome("error");
  finish(1);
}
