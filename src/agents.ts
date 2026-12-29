export function defaultAgent(): { protocol: "acp" | "cli"; command: string } {
  const command = process.env.DYNAST_AGENT?.trim();
  if (command?.startsWith("acp:"))
    return { protocol: "acp", command: command.slice("acp:".length) };
  if (command) return { protocol: "cli", command };
  if (Bun.which("claude-agent-acp"))
    return { protocol: "acp", command: "claude-agent-acp" };
  throw new Error(
    "claude-agent-acp is missing. Install it with `npm install -g @agentclientprotocol/claude-agent-acp`, or name another agent in DYNAST_AGENT",
  );
}
