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

export type ModelOptions = {
  /** Use a keyless OpenAI Chat Completions endpoint with a bare model ID. */
  baseUrl?: string;
  /** Allow arbitrary shell commands in the working folder without confirmation. */
  shell?: boolean;
};
