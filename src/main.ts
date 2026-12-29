#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultAgent } from "./agents.ts";
import { check, type Graph, route } from "./check.ts";
import { commandHelp, overview } from "./help.ts";
import * as dynast from "./index.ts";
import { logText } from "./log.ts";
import { killAllTrees } from "./process.ts";
import { abandonSteps, setDetail } from "./progress.ts";
import { skillList, skills } from "./skills.ts";
import { showOutcome } from "./terminal.ts";

const GRAPH_FILE = "dynast.config.ts";
const MODE_THAT_ASKS_FIRST = "default";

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

async function loadGraphs(file: string) {
  process.chdir(dirname(file));
  const graphs = new Map<string, Graph>();
  for (const [name, value] of Object.entries(await import(file))) {
    if (typeof value === "function") graphs.set(name, value as Graph);
  }
  return graphs;
}

function choose(
  graphs: Map<string, Graph>,
  words: string[],
): [Graph, string[]] {
  const usual = graphs.get("default");
  const [first, ...rest] = words;
  if (first !== undefined) {
    const named =
      graphs.get(first) ?? (usual?.name === first ? usual : undefined);
    if (named) return [named, rest];
    if (usual && rest.length === 0) return [usual, words];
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
  const { compose } = await import("./composer.ts");
  const composed = await compose([{ label: "an agent" }]);
  if (composed === undefined) return quit();
  return askAgent(composed.request);
}

function listGraphs(graphs: Map<string, Graph>) {
  return [...graphs]
    .sort(([a], [b]) => (a === "default" ? -1 : b === "default" ? 1 : 0))
    .map(([name, graph]) => ({
      graph,
      isDefault: name === "default",
      label: name === "default" ? `${graph.name || "default"} (default)` : name,
    }));
}

async function composeForGraph(graphs: Map<string, Graph>): Promise<unknown> {
  const { compose } = await import("./composer.ts");
  const listed = listGraphs(graphs);
  const targets = await Promise.all(
    listed.map(async ({ label, graph }) => ({
      label,
      steps: await route(graph),
    })),
  );
  const composed = await compose(targets);
  if (composed === undefined) return quit();
  return (listed[composed.target] as (typeof listed)[number]).graph(
    composed.request,
  );
}

async function printResult(result: unknown) {
  if (typeof result === "string") await Bun.write(Bun.stdout, `${result}\n`);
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
  const agent = defaultAgent();
  if (agent.protocol !== "acp")
    throw new UserFacingError(
      `dynast chat needs an agent that speaks ACP, because it keeps a conversation. DYNAST_AGENT names "${agent.command}", which answers once. Name an ACP agent as "acp:<command>"`,
    );
  const file = findGraphFile();
  const listed = file ? listGraphs(await loadGraphs(file)) : [];
  const targets = listed.map(({ label, graph, isDefault }) => ({
    label,
    isDefault,
    graph,
    steps: () => route(graph),
  }));
  const [{ chat }, { openSession }] = await Promise.all([
    import("./chat.ts"),
    import("./acp.ts"),
  ]);
  const handover = await chat({
    agentName: agent.command,
    async open(events) {
      const session = await openSession(
        agent.command.trim().split(/\s+/),
        events,
      );
      await session.chooseMode([MODE_THAT_ASKS_FIRST]);
      return session;
    },
    usual: targets.find((target) => target.isDefault),
    others: targets.filter((target) => !target.isDefault),
    hasGraphs: file !== undefined,
  });
  if (handover === undefined) return quit();
  const chosen = targets.find((target) => target === handover.target);
  if (chosen === undefined) return askAgent(handover.request);
  await printResult(await chosen.graph(handover.request));
}

async function run(words: string[]) {
  const file = findGraphFile();
  const composing = words.length === 0 && canCompose();
  if (file === undefined) {
    const [request] = words;
    if (!composing && (request === undefined || words.length > 1)) {
      throw new UserFacingError(
        `Without ${GRAPH_FILE} there are no graphs to name. Put quotes around a request`,
      );
    }
    console.error(`No ${GRAPH_FILE} found, so asking an agent once`);
    return request === undefined ? composeForAgent() : askAgent(request);
  }
  const graphs = await loadGraphs(file);
  let result: unknown;
  if (composing) result = await composeForGraph(graphs);
  else {
    const [graph, args] = choose(graphs, words);
    result = await graph(...args);
  }
  await printResult(result);
}

type Draw = (diagram: string) => string | Promise<string>;

async function checkFiles(files: string[], draw: Draw): Promise<number> {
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
    const { diagram, errors, notes } = await check(await loadGraphs(file));
    if (targets.length > 1) console.log(await draw(`%% ${file}`));
    console.log(await draw(diagram));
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
    command === "run" || command === "once" || command === "agent";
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
  if (command === "run") {
    await run(words);
    return 0;
  }
  if (command === "chat") {
    await startChat(words);
    return 0;
  }
  if (command === "agent")
    console.error(
      "dynast agent is now dynast once. The old name goes away in a later version",
    );
  const isOnce = command === "once" || command === "agent";
  if (isOnce && words.length === 0 && canCompose()) {
    await composeForAgent();
    return 0;
  }
  if (isOnce && first !== undefined && rest.length === 0) {
    await askAgent(first);
    return 0;
  }
  if (command === "ask" && first !== undefined) {
    const choices = rest.length > 0 ? rest : ["Yes", "No"];
    return (await dynast.ask(first, choices)) === choices[0] ? 0 : 1;
  }
  if (command === "check") return checkFiles(words, (diagram) => diagram);
  if (command === "view") {
    const { drawText } = await import("./view.ts");
    const width = process.stdout.isTTY ? process.stdout.columns : undefined;
    return checkFiles(words, (diagram) =>
      diagram.startsWith("%%") ? diagram.slice(3) : drawText(diagram, width),
    );
  }
  if (command === "skill") {
    await printSkill(words);
    return 0;
  }
  throw new UserFacingError(help ?? overview);
}

function isDeliberate(error: unknown): error is Error {
  return (
    error instanceof UserFacingError ||
    (error instanceof Error && error.name === "Error")
  );
}

function finish(code: number): never {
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
  const reason = isDeliberate(error) ? error.message : Bun.inspect(error);
  logText(reason);
  console.error(reason);
  showOutcome("error");
  finish(1);
}
