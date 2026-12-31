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
  type StepOptions,
  type Thread,
} from "./step.ts";
import {
  howItEnded,
  leaveWhenStopped,
  STOPPED_EXAMPLE,
  unlessStopped,
} from "./stop.ts";
import { question, showStepFailure, showStepStop } from "./terminal.ts";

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
export type Tools = {
  mcp: Record<string, McpServer>;
  cwd: string;
  /** The signal of the step, when it has one. */
  signal?: AbortSignal;
};

/**
 * Starts an agent. Takes a request and returns the answer. Throws on failure.
 * `tools` holds the MCP servers that the step names, and the folder to work in. A Launch you
 * write may ignore them. When `tools.signal` is aborted, the step ends at once, and what a Launch
 * of your own has started goes on unless it stops that itself.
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
  /**
   * Stops the step when it is aborted, such as `AbortSignal.timeout(ms)` or the `signal` of an
   * `AbortController`. The step throws the reason of the signal, once no process of it is left.
   * A signal that is aborted before the step begins starts nothing.
   */
  signal?: AbortSignal;
};

/** The options of `sh` and `ask`. */
export type SignalOptions = Pick<AgentOptions, "signal">;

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
 * It takes no `signal`, as only `run` can stop what it does.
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
  options: Omit<StepOptions, "given"> = {},
): Promise<T> {
  const { signal } = options;
  return runStep(name, () => showStep(name, run, signal), cases, kind, {
    ...options,
    given,
  });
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
type TurnOptions = SignalOptions & { fields?: Record<string, string> };
type AskOptions = AgentOptions & TurnOptions;

export type Conversation = {
  /**
   * Asks the agent of this conversation, which remembers what was said in it before. One box in
   * the chart, as a step of `agent` is. Await each one before the next. After one that `signal`
   * stopped, the next goes on in the same conversation, and tells the agent of the stop once.
   */
  agent<const F extends string>(
    name: string,
    ask: string,
    options: SignalOptions & { fields: Record<F, string> },
  ): Promise<Record<F, string>>;
  agent(name: string, ask: string, options?: SignalOptions): Promise<string>;
};

/**
 * Opens a conversation for several steps with one agent, such as to look into a request and then do
 * it, so that the agent need not read everything again. Takes the options of `agent`, without `fields`
 * and `signal`, which each request takes.
 * Call it inside a graph. It needs an ACP agent, and starts none until the first request.
 *
 * Give a step that judges the work an agent of its own, as this one would judge itself.
 */
export function conversation(
  options: Launch | Omit<AgentOptions, "signal"> = {},
): Conversation {
  const shared: AgentOptions =
    typeof options === "function" ? { launch: options } : options;
  if (shared.signal)
    throw new GraphMistake(
      "conversation takes no signal. Give it to each request in it, such as talk.agent(name, request, { signal })",
    );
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
        { ...shared, fields: turn.fields, signal: turn.signal },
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
  const { role, launch, mcp = {}, skills = [], cwd, fields, signal } = options;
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
    // Another answer earlier in the conversation makes this another request. The session it went
    // to does not, and a record from before sessions were noted still knows the step.
    ...(thread && {
      turns: turns.map(({ request, answer }) =>
        answer === undefined ? { request } : { request, answer },
      ),
    }),
  };
  let sentTo: string | undefined;
  const stepOptions: Omit<StepOptions, "given"> = {
    thread,
    signal,
    onEnded(end) {
      sentTo = end.sentTo;
      // A request stopped before it reached an agent was never part of the conversation.
      if (end.stopped && sentTo !== undefined)
        thread?.turns.push({ request, sentTo });
    },
  };
  const stoppable =
    <T>(run: () => Promise<T>) =>
    () =>
      unlessStopped(signal, run);
  const chooseLaunch = () => {
    const chosen = launch
      ? { command: launchCommands.get(launch), from: "launch" as const }
      : chooseAcpAgent(role);
    if (thread) noteStep("turn", { turn: turns.length + 1 });
    return useLaunch(role, launch, chosen, cwd, signal);
  };
  if (fields) {
    requireFreeAnswerServer(mcp, "fields");
    const example = Object.fromEntries(
      Object.keys(fields).map((field) => [field, ""]),
    );
    const answer = await stepOf(
      "agent",
      name,
      stoppable(async () => {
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
      }),
      [example],
      given,
      stepOptions,
    );
    thread?.turns.push({ request, answer: fieldsAsText(answer), sentTo });
    return answer;
  }
  const answer = await stepOf(
    "agent",
    name,
    stoppable(async () => {
      const launcher = chooseLaunch();
      const answer = await launcher(request, mcp);
      keepAnswer(answer);
      return answer;
    }),
    [""],
    given,
    stepOptions,
  );
  thread?.turns.push({ request, answer, sentTo });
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
  signal: AbortSignal | undefined,
): (request: string, mcp: Record<string, McpServer>) => Promise<string> {
  const folder = folderFor(cwd, "the agent");
  noteStep("agent", {
    role: role ?? (launch ? null : "default"),
    agent: chosen.command ?? null,
    from: chosen.from,
    cwd: folder,
  });
  const start = launch ?? acp(chosen.command as string);
  // One made with acp ends only when its processes have.
  const isAcp = launchCommands.has(start);
  return (request, mcp) => {
    const answer = start(request, {
      mcp,
      cwd: folder,
      ...(signal && { signal }),
    });
    return isAcp ? answer : leaveWhenStopped(signal, answer);
  };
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
    signal,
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
    () =>
      unlessStopped(signal, async () => {
        const chosen =
          launch === undefined
            ? chooseAgentOrModel(role)
            : isDecisionModel(launch)
              ? { model: launch, from: "launch" as const }
              : {
                  command: launchCommands.get(launch),
                  from: "launch" as const,
                };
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
            signal,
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
          signal,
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
      }),
    [...choices],
    { request, choices, role, skills, mcp, cwd },
    { signal },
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
 *
 * When `signal` stops it, it does not throw either. The result is then `ok: false` with
 * `stopped: true`, and what the command printed until then, once no process of it is left.
 */
export function sh(
  command: string,
  { signal }: SignalOptions = {},
): Promise<{ ok: boolean; out: string; stopped?: true }> {
  return stepOf<{ ok: boolean; out: string; stopped?: true }>(
    "sh",
    command,
    async () => {
      if (signal?.aborted) return { ...STOPPED_EXAMPLE };
      const { ok, stdout, stopped } = await streamAndCollect(
        ["sh", "-c", `exec 2>&1\n${command}`],
        "dim",
        {},
        signal,
      );
      if (!ok) keepFailureTail(stdout);
      return { ok, out: stdout, ...(stopped && { stopped }) };
    },
    [
      { ok: true, out: "" },
      { ok: false, out: "" },
      ...(signal ? [STOPPED_EXAMPLE] : []),
    ],
    { command },
    { signal },
  );
}

/**
 * Asks a person and returns the chosen answer.
 * In a terminal they pick it with the arrow keys or its number. Otherwise a line is read,
 * holding an answer or its number, and the question is asked again until one matches.
 *
 * @param field Adds a last row where the person can write another answer, and says what to write.
 * The result is then a choice or their text, never empty. `dynast check` uses `field` as an example of it.
 *
 * With `signal`, which comes last, the question is taken back when the signal is aborted, also
 * while it waits behind another one, and `ask` throws the reason of the signal.
 */
export function ask<const T extends string>(
  text: string,
  choices: T[],
  options?: SignalOptions,
): Promise<T>;
export function ask(
  text: string,
  choices: string[],
  field: string,
  options?: SignalOptions,
): Promise<string>;
export function ask(
  text: string,
  choices: string[],
  fieldOrOptions?: string | SignalOptions,
  options: SignalOptions = {},
): Promise<string> {
  const field = typeof fieldOrOptions === "string" ? fieldOrOptions : undefined;
  const { signal } =
    typeof fieldOrOptions === "object" ? fieldOrOptions : options;
  return runStep(
    text,
    async () => {
      const start = performance.now();
      try {
        const answer = await unlessStopped(signal, () =>
          question(text, choices, "question", { stop: signal }, field),
        );
        if (answer === undefined) throw signal?.reason;
        return answer;
      } catch (error) {
        const ended = howItEnded({ error }, signal);
        if (ended.how === "stopped")
          showStepStop(text, performance.now() - start, ended.reason);
        else showStepFailure(text);
        throw error;
      }
    },
    field === undefined ? choices : [...choices, field],
    "ask",
    { given: { choices, field }, signal },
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
      tools?.signal,
    );
  launchCommands.set(launch, command.trim());
  return launch;
}
