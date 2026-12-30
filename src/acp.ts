import {
  client,
  methods,
  ndJsonStream,
  type McpServer as AcpMcpServer,
  PROTOCOL_VERSION,
  type PermissionOption,
  RequestError,
  type StopReason,
} from "@agentclientprotocol/sdk";
import { ANSWER_SERVER, isAnswerCall } from "./answer.ts";
import type { McpServer } from "./index.ts";
import { trackProcessTree } from "./process.ts";
import { type StepOutput, stepOutput } from "./progress.ts";
import { watchSilence } from "./silence.ts";
import { question } from "./terminal.ts";

export type SessionEvents = {
  prose(text: string): void;
  tool(id: string, title: string): void;
  permission(
    title: string,
    options: readonly PermissionOption[],
    signal: AbortSignal,
  ): Promise<string | undefined>;
  /** Called on everything the agent sends, also on what shows nothing. */
  alive?(): void;
};

export type Session = {
  prompt(text: string): Promise<{ stopReason: StopReason; answer: string }>;
  /** Asks the agent to stop the turn in progress, which then ends with "cancelled". */
  cancel(): void;
  close(): void;
};

function toAcp(mcp: Record<string, McpServer>): AcpMcpServer[] {
  const pairs = (record: Record<string, string> = {}) =>
    Object.entries(record).map(([name, value]) => ({ name, value }));
  return Object.entries(mcp).map(([name, server]) =>
    "url" in server
      ? { type: "http", name, url: server.url, headers: pairs(server.headers) }
      : {
          name,
          command: server.command,
          args: server.args ?? [],
          env: pairs(server.env),
        },
  );
}

export async function openSession(
  command: string[],
  events: SessionEvents,
  mcp: Record<string, McpServer> = {},
  cwd = process.cwd(),
): Promise<Session> {
  const child = Bun.spawn(command, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const killAgent = trackProcessTree(child.pid);
  const name = command.join(" ");
  let stderrTail = "";
  const stderrClosed = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) {
      stderrTail = (stderrTail + decoder.decode(chunk, { stream: true })).slice(
        -2000,
      );
    }
  })();
  const explain = async (error: unknown) => {
    killAgent();
    await stderrClosed;
    const reason = reasonOf(error);
    return new Error(
      [reason.includes(name) ? reason : `${name}: ${reason}`, stderrTail.trim()]
        .filter(Boolean)
        .join("\n"),
      { cause: error },
    );
  };

  // Some agents take an error in answer to their request for a tool that failed, and go on.
  // Dynast failing while it answers must fail the turn instead.
  const ownFailure = Promise.withResolvers<never>();
  ownFailure.promise.catch(() => {});
  let hasFailed = false;
  const fail = (error: unknown) => {
    hasFailed = true;
    ownFailure.reject(error);
    close();
  };

  let answer = "";
  const titles = new Map<string, string>();
  const app = client({ name: "dynast" })
    .onNotification(methods.client.session.update, ({ params: { update } }) => {
      if (
        update.sessionUpdate === "agent_message_chunk" &&
        update.content.type === "text"
      ) {
        const { text } = update.content;
        if (!text) return;
        answer += text;
        events.prose(text);
      } else if (update.sessionUpdate === "tool_call") {
        answer = "";
        titles.set(update.toolCallId, update.title);
        events.tool(update.toolCallId, update.title);
      } else if (update.sessionUpdate === "tool_call_update" && update.title) {
        if (titles.get(update.toolCallId) !== update.title)
          events.tool(update.toolCallId, update.title);
        titles.set(update.toolCallId, update.title);
      }
    })
    .onRequest(
      methods.client.session.requestPermission,
      async ({ params, signal }) => {
        const { toolCall, options } = params;
        const title =
          toolCall.title ??
          titles.get(toolCall.toolCallId) ??
          toolCall.toolCallId;
        let optionId: string | undefined;
        try {
          optionId = await events.permission(title, options, signal);
        } catch (error) {
          fail(error);
          throw error;
        }
        return {
          outcome:
            optionId === undefined
              ? { outcome: "cancelled" }
              : { outcome: "selected", optionId },
        };
      },
    );

  const toAgent = new WritableStream<Uint8Array>({
    async write(chunk) {
      child.stdin.write(chunk);
      await child.stdin.flush();
    },
  });
  const fromAgent = child.stdout.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        events.alive?.();
        controller.enqueue(chunk);
      },
    }),
  );
  const connection = app.connect(ndJsonStream(toAgent, fromAgent));
  const { agent } = connection;
  const close = () => {
    connection.close();
    killAgent();
  };
  let sessionId: string;
  try {
    const { agentCapabilities } = await agent.request(
      methods.agent.initialize,
      {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "dynast", version: "0" },
      },
    );
    const mcpServers = toAcp(mcp);
    const overHttp = mcpServers.find((server) => "url" in server);
    if (overHttp && !agentCapabilities?.mcpCapabilities?.http)
      throw new Error(
        `It does not take MCP servers over HTTP, such as "${overHttp.name}". Give it one with a command instead`,
      );
    const session = await agent.request(methods.agent.session.new, {
      cwd,
      mcpServers,
    });
    sessionId = session.sessionId;
  } catch (error) {
    close();
    throw await explain(error);
  }

  return {
    async prompt(text) {
      answer = "";
      try {
        const { stopReason } = await Promise.race([
          ownFailure.promise,
          agent.request(methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text }],
          }),
        ]);
        return { stopReason, answer: answer.trim() };
      } catch (error) {
        if (hasFailed) return await ownFailure.promise;
        close();
        throw await explain(error);
      }
    },
    cancel() {
      void agent
        .notify(methods.agent.session.cancel, { sessionId })
        .catch(() => {});
    },
    close,
  };
}

/** The message of an error, with the reason that an agent may put in the data of its error. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (!(error instanceof RequestError) || error.data == null)
    return error.message;
  const { data } = error;
  const details =
    typeof data === "string"
      ? data
      : typeof data === "object" &&
          "details" in data &&
          typeof data.details === "string"
        ? data.details
        : Object.keys(data).length > 0
          ? JSON.stringify(data)
          : "";
  return details && !error.message.includes(details)
    ? `${error.message}: ${details}`
    : error.message;
}

export async function connect(
  command: string[],
  request: string,
  mcp: Record<string, McpServer>,
  cwd: string,
): Promise<string> {
  const output = stepOutput();
  const silence = watchSilence();
  try {
    return await talk(command, request, mcp, cwd, output, silence.alive);
  } finally {
    silence.stop();
  }
}

async function talk(
  command: string[],
  request: string,
  mcp: Record<string, McpServer>,
  cwd: string,
  output: StepOutput,
  alive: () => void,
): Promise<string> {
  const session = await openSession(
    command,
    {
      alive,
      prose: (text) => output.prose(text),
      tool: (id, title) => output.tool(id, title),
      async permission(title, options, signal) {
        if (ANSWER_SERVER in mcp && isAnswerCall(title)) {
          const once = options.find(({ kind }) => kind === "allow_once");
          if (once) return once.optionId;
        }
        output.endProse();
        const chosen = await question(
          `Allow? ${title}`,
          options.map((option) => option.name),
          "permission",
          signal,
        );
        return options.find((option) => option.name === chosen)?.optionId;
      },
    },
    mcp,
    cwd,
  );
  try {
    const { stopReason, answer } = await session.prompt(request);
    if (stopReason !== "end_turn")
      throw new Error(`${command.join(" ")} stopped early: ${stopReason}`);
    return answer;
  } finally {
    output.endProse();
    session.close();
  }
}
