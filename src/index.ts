/// <reference types="bun" preserve="true" />
import { connect } from "./acp.ts";
import { chooseAgent, requireRole } from "./agents.ts";
import { withSkills } from "./agent-skills.ts";
import { ANSWER_SERVER, askForFields } from "./answer.ts";
import { streamAndCollect } from "./process.ts";
import {
  keepAnswer,
  keepFailureTail,
  showStep,
  stepOutput,
} from "./progress.ts";
import { GraphMistake, noteStep, runStep, type StepKind } from "./step.ts";
import { question, showStepFailure } from "./terminal.ts";

/**
 * An MCP server for an agent. One with `url` is reached over HTTP. One with `command` is started
 * by the agent, and speaks over its stdin and stdout.
 */
export type McpServer =
  | { url: string; headers?: Record<string, string> }
  | { command: string; args?: string[]; env?: Record<string, string> };

/** What a step gives its agent besides the request. */
export type Tools = { mcp: Record<string, McpServer> };

/**
 * Starts an agent. Takes a request and returns the answer. Throws on failure.
 * `tools` holds the MCP servers that the step names. A Launch you write may ignore them.
 */
export type Launch = (ask: string, tools?: Tools) => Promise<string>;

export { ref, type Ref } from "./ref.ts";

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
};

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
  return stepOf("step", name, run, cases);
}

function stepOf<T>(
  kind: StepKind,
  name: string,
  run: () => T | Promise<T>,
  cases?: T[],
): Promise<T> {
  return runStep(name, () => showStep(name, run), cases, "program", kind);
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
  options: Launch | (AgentOptions & { fields?: Record<string, string> }) = {},
): Promise<string | Record<string, string>> {
  const {
    role,
    launch,
    mcp = {},
    skills = [],
    fields,
  }: AgentOptions & { fields?: Record<string, string> } = typeof options ===
  "function"
    ? { launch: options }
    : options;
  if (role !== undefined) requireRole(role);
  const request = withSkills(ask, skills);
  const chooseLaunch = (): Launch => {
    const chosen = launch
      ? { command: launchCommands.get(launch), from: "launch" }
      : chooseAgent(role);
    noteStep("agent", {
      role: role ?? (launch ? null : "default"),
      agent: chosen.command ?? null,
      from: chosen.from,
    });
    return launch ?? acp(chosen.command as string);
  };
  if (fields) {
    if (ANSWER_SERVER in mcp)
      throw new GraphMistake(
        `"${ANSWER_SERVER}" is the MCP server that takes the fields. Give yours another name`,
      );
    const example = Object.fromEntries(
      Object.keys(fields).map((field) => [field, ""]),
    );
    return stepOf(
      "agent",
      name,
      async () => {
        const launcher = chooseLaunch();
        const answer = await askForFields(fields, request, (request, server) =>
          launcher(request, { mcp: { ...mcp, [ANSWER_SERVER]: server } }),
        );
        const text = Object.entries(answer)
          .map(([field, value]) => `${field}: ${value}`)
          .join("\n\n");
        const output = stepOutput();
        output.prose(text);
        output.endProse();
        keepAnswer(text);
        return answer;
      },
      [example],
    );
  }
  return stepOf(
    "agent",
    name,
    async () => {
      const answer = await chooseLaunch()(request, { mcp });
      keepAnswer(answer);
      return answer;
    },
    [""],
  );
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
    "person",
  );
}

/**
 * Sends the request to a command that speaks ACP, such as "agy acp", with the step's MCP servers.
 * Asks a person when the agent needs permission. The answer is the text after the last tool call.
 * `command` is split on spaces only. Write your own `Launch` when it needs quoting.
 */
export function acp(command: string): Launch {
  const launch: Launch = (request, tools) =>
    connect(command.trim().split(/\s+/), request, tools?.mcp ?? {});
  launchCommands.set(launch, command.trim());
  return launch;
}
