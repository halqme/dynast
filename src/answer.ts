import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { McpServer } from "./index.ts";

export const ANSWER_SERVER = "dynast";
export const ANSWER_TOOL = "submit_answer";
/** The hidden command that agents start as an MCP server. */
export const ANSWER_COMMAND = "answer-server";

type Fields = Record<string, string>;

/**
 * Asks for an answer in named fields. The agent gives it by calling a tool of an MCP server,
 * which is this same program. The server leaves the answer in a file, because the agent starts it
 * and Dynast has no other line to it.
 */
export async function askForFields<F extends string>(
  fields: Record<F, string>,
  request: string,
  launch: (request: string, server: McpServer) => Promise<unknown>,
): Promise<Record<F, string>> {
  const folder = mkdtempSync(join(tmpdir(), "dynast-answer-"));
  const clean = () => rmSync(folder, { recursive: true, force: true });
  // Ctrl+C exits without reaching the finally below.
  process.once("exit", clean);
  const file = join(folder, "answer.json");
  const program = Bun.isStandaloneExecutable
    ? []
    : [join(import.meta.dir, "main.ts")];
  try {
    await launch(
      `${request}\n\nGive your answer by calling the tool "${ANSWER_TOOL}" of the MCP server "${ANSWER_SERVER}". Text outside that call is not read.`,
      {
        command: process.execPath,
        args: [...program, ANSWER_COMMAND, file, JSON.stringify(fields)],
      },
    );
    if (!existsSync(file))
      throw new Error(
        `The agent ended without giving its answer in the fields ${Object.keys(fields).join(", ")}`,
      );
    return await Bun.file(file).json();
  } finally {
    process.off("exit", clean);
    clean();
  }
}

/** How agents title the call that gives the answer. A title that is not here goes to a person. */
const CALL_TITLES = [
  `mcp__${ANSWER_SERVER}__${ANSWER_TOOL}`,
  `${ANSWER_SERVER}: ${ANSWER_TOOL}`,
  `MCP Tool ${ANSWER_TOOL}`,
];

/** Whether an agent's permission request is for giving its answer, which needs no person. */
export function isAnswerCall(title: string): boolean {
  return CALL_TITLES.includes(title);
}

type Message = {
  id?: string | number;
  method?: string;
  params?: { protocolVersion?: string; name?: string; arguments?: unknown };
};

/** Speaks MCP over stdin and stdout, one JSON message on each line, until stdin closes. */
export async function serveAnswer(file: string, fields: Fields): Promise<void> {
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    const message = JSON.parse(line) as Message;
    if (message.id === undefined) continue;
    const reply = await respond(message, file, fields);
    await Bun.write(
      Bun.stdout,
      `${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply })}\n`,
    );
  }
}

async function respond(
  { method, params }: Message,
  file: string,
  fields: Fields,
): Promise<{ result: unknown } | { error: { code: number; message: string } }> {
  switch (method) {
    case "initialize":
      return {
        result: {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: ANSWER_SERVER, version: "0" },
        },
      };
    case "ping":
      return { result: {} };
    case "tools/list":
      return { result: { tools: [describeTool(fields)] } };
    case "tools/call": {
      if (params?.name !== ANSWER_TOOL)
        return {
          error: { code: -32602, message: `There is no tool ${params?.name}` },
        };
      const given = (params.arguments ?? {}) as Record<string, unknown>;
      const names = Object.keys(fields);
      const wrong = names.filter((name) => typeof given[name] !== "string");
      if (wrong.length > 0)
        return toolResult(`Give text for: ${wrong.join(", ")}`, true);
      const answer = Object.fromEntries(
        names.map((name) => [name, (given[name] as string).trim()]),
      );
      await Bun.write(file, JSON.stringify(answer));
      return toolResult("Received");
    }
    default:
      return { error: { code: -32601, message: `Unknown method ${method}` } };
  }
}

function toolResult(text: string, isError = false) {
  return { result: { content: [{ type: "text", text }], isError } };
}

function describeTool(fields: Fields) {
  return {
    name: ANSWER_TOOL,
    description:
      "Gives your answer to the program that asked you. Call it when the work is done. A later call replaces an earlier one.",
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(fields).map(([name, description]) => [
          name,
          { type: "string", description },
        ]),
      ),
      required: Object.keys(fields),
      additionalProperties: false,
    },
  };
}
