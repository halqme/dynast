/// <reference types="bun" preserve="true" />
import { connect } from "./acp.ts";
import { streamAndCollect } from "./process.ts";
import { runStep } from "./step.ts";
import { question, showStepEnd, showStepStart } from "./terminal.ts";

/** Starts an agent. Takes a request and returns the answer. Throws on failure. */
export type Launch = (ask: string) => Promise<string>;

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
  const announced = async () => {
    const start = performance.now();
    showStepStart(name);
    const result = await run();
    showStepEnd(name, performance.now() - start, !isNotOk(result));
    return result;
  };
  return runStep(name, announced, cases);
}

/** Asks an agent and returns its answer. Throws on failure. */
export function agent(
  name: string,
  ask: string,
  launch?: Launch,
): Promise<string> {
  return step(name, () => (launch ?? defaultLaunch())(ask), [""]);
}

/**
 * Runs a command with `sh -c`. Reports failure in `ok` instead of throwing.
 * `out` holds stdout and stderr together, without trailing newlines.
 */
export function sh(command: string): Promise<{ ok: boolean; out: string }> {
  return step(command, async () => {
    const { ok, stdout } = await streamAndCollect(
      ["sh", "-c", `exec 2>&1\n${command}`],
      "dim",
    );
    return { ok, out: stdout };
  }, [
    { ok: true, out: "" },
    { ok: false, out: "" },
  ]);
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
    () => question(text, choices, "question", undefined, field),
    field === undefined ? choices : [...choices, field],
    "person",
  );
}

/**
 * Runs a command with the request as its last argument. Its stdout is the answer.
 * `command` is split on spaces only. Write your own `Launch` when it needs quoting.
 */
export function cli(command: string): Launch {
  return async (request) => {
    const { ok, code, stdout, all } = await streamAndCollect([
      ...command.trim().split(/\s+/),
      request,
    ]);
    if (!ok) {
      throw new Error(
        `${command} exited with ${code}\n${all.trimEnd().slice(-2000)}`,
      );
    }
    return stdout;
  };
}

/**
 * Sends the request to a command that speaks ACP. Asks a person when the agent needs permission.
 * The answer is the text after the last tool call. `command` is split on spaces only.
 */
export function acp(command: string): Launch {
  return (request) => connect(command.trim().split(/\s+/), request);
}

function defaultLaunch(): Launch {
  const command = process.env.DYNAST_AGENT?.trim();
  if (command?.startsWith("acp:")) return acp(command.slice("acp:".length));
  if (command) return cli(command);
  if (Bun.which("claude-agent-acp")) return acp("claude-agent-acp");
  throw new Error(
    "claude-agent-acp is missing. Install it with `npm install -g @agentclientprotocol/claude-agent-acp`, or name another agent in DYNAST_AGENT",
  );
}

function isNotOk(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "ok" in result &&
    result.ok === false
  );
}
