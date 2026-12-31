/// <reference types="bun" preserve="true" />
import { connect } from "./acp.ts";
import {
  type AgentSource,
  chooseAcpAgent,
  chooseAgentOrModel,
  requireAcpRole,
  requireRole,
} from "./agents.ts";
import { withSkills } from "./agent-skills.ts";
import { ANSWER_SERVER, askForFields } from "./answer.ts";
import {
  type DecisionModel,
  decideWith,
  type DecisionModelOptions,
  isDecisionModel,
  makeDecisionModel,
} from "./decision.ts";
import { folderFor } from "./folder.ts";
import { streamAndCollect } from "./process.ts";
import {
  keepAnswer,
  keepFailureTail,
  showStep,
  stepOutput,
} from "./progress.ts";
import {
  GraphMistake,
  makeGraph,
  makeThread,
  noteStep,
  requireSameStep,
  runStep,
  type StepKind,
  type Thread,
} from "./step.ts";
import { question, showStepFailure } from "./terminal.ts";

/**
 * An MCP server for an agent. One with `url` is reached over HTTP. One with `command` is started
 * by the agent, and speaks over its stdin and stdout.
 */
export type McpServer =
  | { url: string; headers?: Record<string, string> }
  | { command: string; args?: string[]; env?: Record<string, string> };

/**
 * What a step gives its agent besides the request: its MCP servers, and the absolute path of the
 * folder it works in.
 */
export type Tools = { mcp: Record<string, McpServer>; cwd: string };

/**
 * Starts an agent. Takes a request and returns the answer. Throws on failure.
 * `tools` holds the MCP servers that the step names, and the folder to work in. A Launch you
 * write may ignore them.
 */
export type Launch = (ask: string, tools?: Tools) => Promise<string>;

export { ref, type Ref } from "./ref.ts";
export {
  git,
  type GitChanges,
  type GitCommitOptions,
  type GitFile,
  type GitStepOptions,
} from "./git.ts";
export type { DecisionModel, DecisionModelOptions } from "./decision.ts";

const launchCommands = new WeakMap<Launch, string>();

export type AgentOptions = {
  /**
   * A role from `agents` in dynast.config.ts, such as "strong". Without it, "default".
   * dynast.local.ts can give a role another agent, and DYNAST_AGENT can give "default" one.
   */
  role?: string;
  /** The agent to start. It wins over `role`, and nothing outside the graph changes it. */
  launch?: Launch;
  /** MCP servers the agent can use, by name. Read secrets from process.env, not from the file. */
  mcp?: Record<string, McpServer>;
  /**
   * Skills to follow, by name or by the path of their folder. A name is looked up in
   * .agents/skills, .claude/skills, and .gemini/skills, of the project and then of the home folder.
   * Dynast reads each SKILL.md into the request, so the agent need not have the skill installed.
   */
  skills?: string[];
  /**
   * The folder the agent works in, such as a git worktree that the graph made. A relative path is
   * relative to the folder the graph runs in, which is the folder of dynast.config.ts.
   * Without it, that folder.
   */
  cwd?: string;
};

/**
 * Makes a graph that a larger graph can hold, and that runs alone when it is exported.
 * Call it as you would call `run`: it takes the same arguments, and returns what `run` returns.
 *
 * In the chart it is one box, and its steps are drawn apart, so their names do not mix with
 * those outside. Keep `name` constant. Graphs with the same name share a box, like steps.
 * `dynast check` counts its 60 steps apart from the graph that holds it.
 */
export function graph<A extends unknown[], R>(
  name: string,
  run: (...args: A) => R,
): (...args: A) => Promise<Awaited<R>> {
  return makeGraph(name, run);
}

/**
 * Runs a function and returns its result. Becomes one box in the chart.
 *
 * Put outside effects and changing values, such as the time, inside `run`.
 * Keep `name` constant. Steps with the same name share a box.
 *
 * @param cases Example results. `dynast check` uses them to follow each branch.
 */
export function step<T>(
  name: string,
  run: () => T | Promise<T>,
  cases?: NoInfer<T>[],
): Promise<T> {
  return stepOf("step", name, run, cases, { run });
}

function stepOf<T>(
  kind: StepKind,
  name: string,
  run: () => T | Promise<T>,
  cases: T[] | undefined,
  given: Record<string, unknown>,
  thread?: Thread,
): Promise<T> {
  return runStep(name, () => showStep(name, run), cases, kind, given, thread);
}

/**
 * Asks an agent and returns its answer. Throws on failure.
 * The third argument is a Launch, or options that may hold one.
 *
 * With `fields`, the agent fills in each one through a tool call, and the result is an object with
 * their texts. The key names a field, and the value tells the agent what to write there.
 */
export function agent<const F extends string>(
  name: string,
  ask: string,
  options: AgentOptions & { fields: Record<F, string> },
): Promise<Record<F, string>>;
export function agent(
  name: string,
  ask: string,
  options?: Launch | AgentOptions,
): Promise<string>;
export async function agent(
  name: string,
  ask: string,
  options: Launch | AgentOptions | AskOptions = {},
): Promise<string | Record<string, string>> {
  return askAgent(
    name,
    ask,
    typeof options === "function" ? { launch: options } : options,
  );
}

/** The options of one request in a conversation. The rest belong to the conversation. */
type TurnOptions = { fields?: Record<string, string> };
type AskOptions = AgentOptions & TurnOptions;

export type Conversation = {
  /**
   * Asks the agent of this conversation, which remembers what was said in it before. One box in
   * the chart, as a step of `agent` is. Await each one before the next.
   */
  agent<const F extends string>(
    name: string,
    ask: string,
    options: { fields: Record<F, string> },
  ): Promise<Record<F, string>>;
  agent(name: string, ask: string): Promise<string>;
};

/**
 * Opens a conversation for several steps with one agent, such as to look into a request and then do
 * it, so that the agent need not read everything again. Takes the options of `agent`, without `fields`.
 * Call it inside a graph. It needs an ACP agent, and starts none until the first request.
 *
 * Give a step that judges the work an agent of its own, as this one would judge itself.
 */
export function conversation(
  options: Launch | AgentOptions = {},
): Conversation {
  const shared: AgentOptions =
    typeof options === "function" ? { launch: options } : options;
  if (shared.launch && !launchCommands.has(shared.launch))
    throw new GraphMistake(
      "A conversation needs a launch made with acp, as only such an agent can go on with one",
    );
  const thread = makeThread();
  let asking: string | undefined;
  const ask = async (name: string, ask: string, turn: TurnOptions = {}) => {
    requireSameStep(thread);
    if (asking !== undefined)
      throw new GraphMistake(
        `"${name}" began before "${asking}" ended, in the same conversation. Await each one before the next, or give each its own conversation`,
      );
    asking = name;
    try {
      return await askAgent(
        name,
        ask,
        { ...shared, fields: turn.fields },
        thread,
      );
    } finally {
      asking = undefined;
    }
  };
  return { agent: ask as Conversation["agent"] };
}

async function askAgent(
  name: string,
  ask: string,
  options: AskOptions,
  thread?: Thread,
): Promise<string | Record<string, string>> {
  const { role, launch, mcp = {}, skills = [], cwd, fields } = options;
  if (launch) {
    if (role !== undefined) requireRole(role);
  } else requireAcpRole(role);
  const turns = thread?.turns ?? [];
  // The agent has read the skills once it had the first request.
  const request = turns.length > 0 ? ask : withSkills(ask, skills);
  const given = {
    request,
    role,
    skills,
    mcp,
    cwd,
    fields,
    // Another answer earlier in the conversation makes this another request.
    ...(thread && { turns: [...turns] }),
  };
  const chooseLaunch = () => {
    const chosen = launch
      ? { command: launchCommands.get(launch), from: "launch" as const }
      : chooseAcpAgent(role);
    if (thread) noteStep("turn", { turn: turns.length + 1 });
    return useLaunch(role, launch, chosen, cwd);
  };
  if (fields) {
    requireFreeAnswerServer(mcp, "fields");
    const example = Object.fromEntries(
      Object.keys(fields).map((field) => [field, ""]),
    );
    const answer = await stepOf(
      "agent",
      name,
      async () => {
        const launcher = chooseLaunch();
        const answer = await askForFields(fields, request, (request, server) =>
          launcher(request, { ...mcp, [ANSWER_SERVER]: server }),
        );
        const text = fieldsAsText(answer);
        const output = stepOutput();
        output.prose(text);
        output.endProse();
        keepAnswer(text);
        return answer;
      },
      [example],
      given,
      thread,
    );
    thread?.turns.push({ request, answer: fieldsAsText(answer) });
    return answer;
  }
  const answer = await stepOf(
    "agent",
    name,
    async () => {
      const launcher = chooseLaunch();
      const answer = await launcher(request, mcp);
      keepAnswer(answer);
      return answer;
    },
    [""],
    given,
    thread,
  );
  thread?.turns.push({ request, answer });
  return answer;
}

function fieldsAsText(answer: Record<string, string>): string {
  return Object.entries(answer)
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n\n");
}

function useLaunch(
  role: string | undefined,
  launch: Launch | undefined,
  chosen: { command?: string; from: AgentSource },
  cwd: string | undefined,
): (request: string, mcp: Record<string, McpServer>) => Promise<string> {
  const folder = folderFor(cwd, "the agent");
  noteStep("agent", {
    role: role ?? (launch ? null : "default"),
    agent: chosen.command ?? null,
    from: chosen.from,
    cwd: folder,
  });
  const start = launch ?? acp(chosen.command as string);
  return (request, mcp) => start(request, { mcp, cwd: folder });
}

function requireFreeAnswerServer(
  mcp: Record<string, McpServer>,
  what: string,
): void {
  if (ANSWER_SERVER in mcp)
    throw new GraphMistake(
      `"${ANSWER_SERVER}" is the MCP server that takes the ${what}. Give yours another name`,
    );
}

/** The options of `decide`. `launch` may also be a decision model. */
export type DecideOptions = Omit<AgentOptions, "launch"> & {
  launch?: Launch | DecisionModel;
};

/**
 * Has an agent choose where the graph goes next, and returns the choice.
 * The agent gives it through a tool call that takes nothing but one of `choices`, with a short
 * reason. The reason is shown and logged, and is not returned. Throws on failure.
 *
 * The role's agent, or `launch`, may be a decision model made with `decisionModel`. It gets the request
 * alone, without `mcp`, `skills`, or `cwd`, and gives no reason.
 *
 * Nothing is added to the choices. When the agent may be unable to choose, give it a way out,
 * such as "Ask a person".
 *
 * @param name The question, such as "Where next?". It names the box, like the name of a step.
 */
export async function decide<const T extends string>(
  name: string,
  ask: string,
  choices: readonly T[],
  options: Launch | DecisionModel | DecideOptions = {},
): Promise<T> {
  const {
    role,
    launch,
    mcp = {},
    skills = [],
    cwd,
  }: DecideOptions = typeof options === "function" || isDecisionModel(options)
    ? { launch: options }
    : options;
  if (choices.length === 0)
    throw new GraphMistake(`decide "${name}" has no choices`);
  const twice = choices.find((choice, i) => choices.indexOf(choice) !== i);
  if (twice !== undefined)
    throw new GraphMistake(`decide "${name}" has the choice "${twice}" twice`);
  if (role !== undefined) requireRole(role);
  requireFreeAnswerServer(mcp, "choice");
  const request = withSkills(ask, skills);
  return stepOf(
    "decide",
    name,
    async () => {
      const chosen =
        launch === undefined
          ? chooseAgentOrModel(role)
          : isDecisionModel(launch)
            ? { model: launch, from: "launch" as const }
            : { command: launchCommands.get(launch), from: "launch" as const };
      const output = stepOutput();
      if ("model" in chosen) {
        noteStep("agent", {
          role: role ?? (launch ? null : "default"),
          agent: null,
          model: chosen.model.model,
          from: chosen.from,
        });
        const { choice, confidence, probabilities } = await decideWith(
          chosen.model,
          name,
          ask,
          choices,
        );
        noteStep("decision", {
          choice,
          reason: null,
          confidence,
          probabilities,
        });
        const text =
          confidence === undefined
            ? choice
            : `${choice} (confidence ${confidence.toFixed(2)})`;
        output.prose(text);
        output.endProse();
        keepAnswer(text);
        return choice as T;
      }
      const launcher = useLaunch(
        role,
        launch as Launch | undefined,
        chosen,
        cwd,
      );
      const { choice, reason } = await askForFields(
        {
          choice: {
            description: "Exactly one of the choices, as written",
            choices,
          },
          reason: {
            description: "Why, in one or two short sentences",
            mayBeEmpty: false,
          },
        },
        `${request}\n\nDecide: ${name}\nChoose exactly one of these, and say briefly why:\n${choices.map((choice) => `- ${choice}`).join("\n")}`,
        (request, server) =>
          launcher(request, { ...mcp, [ANSWER_SERVER]: server }),
      );
      noteStep("decision", { choice, reason });
      const text = `${choice}: ${reason}`;
      output.prose(text);
      output.endProse();
      keepAnswer(text);
      return choice as T;
    },
    [...choices],
    { request, choices, role, skills, mcp, cwd },
  );
}

/**
 * Makes a decision model for `decide`, or for a role in `agents`. The server at `url` may be any
 * that speaks a Jev-compatible API, whether a service, a gateway, or one of your own.
 */
export function decisionModel(options: DecisionModelOptions): DecisionModel {
  return makeDecisionModel(options);
}

/**
 * Runs a command with `sh -c`. Reports failure in `ok` instead of throwing.
 * `out` holds stdout and stderr together, without trailing newlines.
 */
export function sh(command: string): Promise<{ ok: boolean; out: string }> {
  return stepOf(
    "sh",
    command,
    async () => {
      const { ok, stdout } = await streamAndCollect(
        ["sh", "-c", `exec 2>&1\n${command}`],
        "dim",
      );
      if (!ok) keepFailureTail(stdout);
      return { ok, out: stdout };
    },
    [
      { ok: true, out: "" },
      { ok: false, out: "" },
    ],
    { command },
  );
}

/**
 * Asks a person and returns the chosen answer.
 * In a terminal they pick it with the arrow keys or its number. Otherwise a line is read,
 * holding an answer or its number, and the question is asked again until one matches.
 *
 * @param field Adds a last row where the person can write another answer, and says what to write.
 * The result is then a choice or their text, never empty. `dynast check` uses `field` as an example of it.
 */
export function ask<const T extends string>(
  text: string,
  choices: T[],
): Promise<T>;
export function ask(
  text: string,
  choices: string[],
  field: string,
): Promise<string>;
export function ask(
  text: string,
  choices: string[],
  field?: string,
): Promise<string> {
  return runStep(
    text,
    async () => {
      try {
        return await question(text, choices, "question", undefined, field);
      } catch (error) {
        showStepFailure(text);
        throw error;
      }
    },
    field === undefined ? choices : [...choices, field],
    "ask",
    { choices, field },
  );
}

/**
 * Sends the request to a command that speaks ACP, such as "agy acp", with the step's MCP servers.
 * Asks a person when the agent needs permission. The answer is the text after the last tool call.
 * `command` is split on spaces only. Write your own `Launch` when it needs quoting.
 */
export function acp(command: string): Launch {
  const launch: Launch = (request, tools) =>
    connect(
      command.trim().split(/\s+/),
      request,
      tools?.mcp ?? {},
      tools?.cwd ?? process.cwd(),
    );
  launchCommands.set(launch, command.trim());
  return launch;
}
