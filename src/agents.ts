const KNOWN: readonly [program: string, command: string][] = [
  ["agy", "agy acp"],
  ["claude-agent-acp", "claude-agent-acp"],
  ["codex-acp", "codex-acp"],
  ["opencode", "opencode acp"],
  ["pi-acp", "pi-acp"],
];

export function defaultAgent(): string {
  const command = process.env.DYNAST_AGENT?.trim();
  if (command?.startsWith("acp:"))
    throw new Error(
      `DYNAST_AGENT takes the command alone now. Write DYNAST_AGENT="${command.slice("acp:".length).trim()}"`,
    );
  if (command) return command;
  const installed = KNOWN.filter(([program]) => Bun.which(program));
  const examples = (installed.length > 0 ? installed : KNOWN).map(
    ([, command]) => `  export DYNAST_AGENT="${command}"`,
  );
  throw new Error(
    [
      "Name the agent in DYNAST_AGENT, as the command that starts it over ACP.",
      installed.length > 0
        ? "These are installed:"
        : "No agent that speaks ACP was found. For example:",
      ...examples,
      `A graph can also name one for a step: agent(name, request, acp("${installed[0]?.[1] ?? "agy acp"}"))`,
    ].join("\n"),
  );
}
