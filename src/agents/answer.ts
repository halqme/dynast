import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { McpServer } from "./launch.ts";

export const ANSWER_SERVER = "dynast";
const localTools = new WeakMap<McpServer, { fields: Fields; file: string }>();
export function localAnswer(server: McpServer | undefined) {
  const entry = server && localTools.get(server);
  if (!entry) return;
  return {
    ...describeTool(entry.fields),
    submit: (args: unknown) => submit(entry.file, entry.fields, args),
  };
}
export const ANSWER_TOOL = "submit_answer";
/** The hidden command that agents start as an MCP server. */
export const ANSWER_COMMAND = "answer-server";

export type Fields = Record<
  string,
  | string
  | { description: string; choices: readonly string[] }
  | { description: string; mayBeEmpty: false }
>;

/**
 * Asks for an answer in named fields. The agent gives it by calling a tool of an MCP server,
 * which is this same program. The server leaves the answer in a file, because the agent starts it
 * and Dynast has no other line to it.
 */
export async function askForFields<F extends string>(
  fields: Record<F, Fields[string]>,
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
    : [join(import.meta.dir, "../main.ts")];
  try {
    const server = {
      command: process.execPath,
      args: [...program, ANSWER_COMMAND, file, JSON.stringify(fields)],
    };
    localTools.set(server, { fields, file });
    await launch(
      `${request}\n\nGive your answer by calling the tool "${ANSWER_TOOL}" of the MCP server "${ANSWER_SERVER}". Text outside that call is not read.`,
      server,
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
      return submit(file, fields, params.arguments);
    }
    default:
      return { error: { code: -32601, message: `Unknown method ${method}` } };
  }
}

async function submit(file: string, fields: Fields, args: unknown) {
  const given = (args ?? {}) as Record<string, unknown>;
  const names = Object.keys(fields);
  const wrong = names.filter((name) => typeof given[name] !== "string");
  if (wrong.length > 0)
    return toolResult(`Give text for: ${wrong.join(", ")}`, true);
  const answer: Record<string, string> = {};
  for (const [name, field] of Object.entries(fields)) {
    const text = given[name] as string;
    if (typeof field === "string" || !("choices" in field)) {
      answer[name] = text.trim();
      if (typeof field !== "string" && !answer[name])
        return toolResult(`${name} must not be empty`, true);
      continue;
    }
    const choice = field.choices.includes(text)
      ? text
      : field.choices.find((choice) => choice.trim() === text.trim());
    if (choice === undefined)
      return toolResult(
        `${name} must be exactly one of: ${field.choices.map((choice) => JSON.stringify(choice)).join(", ")}`,
        true,
      );
    answer[name] = choice;
  }
  await Bun.write(file, JSON.stringify(answer));
  return toolResult("Received");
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
        Object.entries(fields).map(([name, field]) => [
          name,
          typeof field === "string"
            ? { type: "string", description: field }
            : {
                type: "string",
                description: field.description,
                ...("choices" in field
                  ? { enum: field.choices }
                  : { minLength: 1 }),
              },
        ]),
      ),
      required: Object.keys(fields),
      additionalProperties: false,
    },
  };
}
