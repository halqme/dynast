import type { Launch } from "./launch.ts";
import { modelName } from "./model.ts";
import { type DecisionModel, isDecisionModel } from "../graph/decision.ts";
import { GraphMistake } from "../graph/rehearsal.ts";

export const GRAPH_FILE = "dynast.config.ts";
export const LOCAL_FILE = "dynast.local.ts";

const KNOWN: readonly [program: string, command: string][] = [
  ["agy", "agy acp"],
  ["claude-agent-acp", "claude-agent-acp"],
  ["codex-acp", "codex-acp"],
  ["opencode", "opencode acp"],
  ["pi-acp", "pi-acp"],
];

type RoleAgent = string | DecisionModel | Launch;
export type Agents = Readonly<Record<string, RoleAgent>>;

export type AgentSource =
  "launch" | typeof LOCAL_FILE | "DYNAST_AGENT" | typeof GRAPH_FILE;

export type ChosenAgent = { command: string; from: AgentSource };

export type ChosenDecider =
  | ChosenAgent
  | { launch: Launch; from: AgentSource }
  | { model: DecisionModel; from: AgentSource };

let shared: Agents = {};
let local: Agents = {};

export function useAgents(sharedValue: unknown, localValue?: unknown): void {
  const nextShared = readAgents(sharedValue, GRAPH_FILE);
  const nextLocal = readAgents(localValue, LOCAL_FILE);
  const unknown = Object.keys(nextLocal).filter(
    (role) => !knowsRole(role, nextShared),
  );
  if (unknown.length > 0)
    throw new Error(
      `${LOCAL_FILE} names ${unknown.length > 1 ? "roles" : "a role"} that ${GRAPH_FILE} does not have: ${unknown.join(", ")}\n${rolesLine(nextShared)}`,
    );
  shared = nextShared;
  local = nextLocal;
}

function readAgents(value: unknown, file: string): Agents {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(
      `agents in ${file} maps each role to the command that starts its agent, such as { default: "agy acp" }`,
    );
  const agents: Record<string, RoleAgent> = {};
  for (const [role, command] of Object.entries(value)) {
    if (
      isDecisionModel(command) ||
      (typeof command === "function" && modelName(command) !== undefined)
    ) {
      agents[role] = command as DecisionModel | Launch;
      continue;
    }
    if (typeof command !== "string" || !command.trim())
      throw new Error(
        `agents.${role} in ${file} is not a command. Write the command that starts the agent over ACP, such as "agy acp", model("provider/id"), or a decision model made with decisionModel`,
      );
    agents[role] = command.trim();
  }
  return agents;
}

function knowsRole(role: string, agents: Agents = shared): boolean {
  return role === "default" || Object.hasOwn(agents, role);
}

function rolesLine(agents: Agents): string {
  const roles = Object.keys(agents);
  return roles.length > 0
    ? `Roles in ${GRAPH_FILE}: ${roles.join(", ")}`
    : `${GRAPH_FILE} has no agents, so the only role is "default"`;
}

export function requireRole(role: string): void {
  if (!knowsRole(role))
    throw new GraphMistake(
      `There is no agent role "${role}". Add it to agents in ${GRAPH_FILE}\n${rolesLine(shared)}`,
    );
}

export function chooseAcpAgent(role = "default"): ChosenAgent {
  const chosen = chooseAgent(role);
  if ("launch" in chosen)
    throw new Error("dynast chat needs an ACP command for the default role");
  return chosen;
}

export function chooseAgent(role = "default") {
  const chosen = chooseAgentOrModel(role);
  if ("model" in chosen) throw new Error(onlyForDecide(role, chosen.from));
  return chosen;
}

export function chooseAgentOrModel(role = "default"): ChosenDecider {
  const chosen = findAgent(role);
  if (!chosen) throw new Error(noAgentMessage());
  if (typeof chosen.value === "string") {
    if (chosen.from === "DYNAST_AGENT") refuseOldPrefix(chosen.value);
    return { command: chosen.value, from: chosen.from };
  }
  if (typeof chosen.value === "function")
    return { launch: chosen.value, from: chosen.from };
  return { model: chosen.value, from: chosen.from };
}

export function requireAgentRole(role = "default"): void {
  const chosen = findAgent(role);
  if (chosen && isDecisionModel(chosen.value))
    throw new GraphMistake(onlyForDecide(role, chosen.from));
}

function findAgent(
  role: string,
): { value: RoleAgent; from: AgentSource } | undefined {
  requireRole(role);
  const own = local[role];
  if (own) return { value: own, from: LOCAL_FILE };
  if (role === "default") {
    const fromEnv = process.env.DYNAST_AGENT?.trim();
    if (fromEnv) return { value: fromEnv, from: "DYNAST_AGENT" };
  }
  const project = shared[role];
  if (project) return { value: project, from: GRAPH_FILE };
  return undefined;
}

function onlyForDecide(role: string, from: AgentSource): string {
  return `The role "${role}" has a decision model in ${from}, which only decide can use. Give this step another role`;
}

function refuseOldPrefix(command: string): void {
  if (command.startsWith("acp:"))
    throw new Error(
      `DYNAST_AGENT takes the command alone now. Write DYNAST_AGENT="${command.slice("acp:".length).trim()}"`,
    );
}

function noAgentMessage(): string {
  const installed = KNOWN.filter(([program]) => Bun.which(program));
  const examples = (installed.length > 0 ? installed : KNOWN).map(
    ([, command]) => `  export DYNAST_AGENT="${command}"`,
  );
  const first = installed[0]?.[1] ?? "agy acp";
  return [
    "Name the agent in DYNAST_AGENT, as the command that starts it over ACP.",
    installed.length > 0
      ? "These are installed:"
      : "No agent that speaks ACP was found. For example:",
    ...examples,
    `A project can name it in ${GRAPH_FILE}: export const agents = { default: "${first}" }`,
  ].join("\n");
}
