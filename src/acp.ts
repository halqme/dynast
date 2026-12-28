import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";
import { trackProcessTree } from "./process.ts";
import { markdownWriter } from "./style.ts";
import { question, showProgress, showToolCall } from "./terminal.ts";

export async function connect(
  command: string[],
  request: string,
): Promise<string> {
  const child = Bun.spawn(command, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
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

  let answer = "";
  const prose = markdownWriter(showProgress);
  const showTool = (title: string) => {
    prose.end();
    showToolCall(title);
  };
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
        prose.write(text);
      } else if (update.sessionUpdate === "tool_call") {
        answer = "";
        titles.set(update.toolCallId, update.title);
        showTool(update.title);
      } else if (update.sessionUpdate === "tool_call_update" && update.title) {
        if (titles.get(update.toolCallId) !== update.title)
          showTool(update.title);
        titles.set(update.toolCallId, update.title);
      }
    })
    .onRequest(
      methods.client.session.requestPermission,
      async ({ params, signal }) => {
        prose.end();
        const { toolCall, options } = params;
        const title =
          toolCall.title ??
          titles.get(toolCall.toolCallId) ??
          toolCall.toolCallId;
        const chosen = await question(
          `Allow? ${title}`,
          options.map((option) => option.name),
          "permission",
          signal,
        );
        const option = options.find((option) => option.name === chosen);
        return {
          outcome: option
            ? { outcome: "selected", optionId: option.optionId }
            : { outcome: "cancelled" },
        };
      },
    );

  const output = new WritableStream<Uint8Array>({
    async write(chunk) {
      child.stdin.write(chunk);
      await child.stdin.flush();
    },
  });
  try {
    const { stopReason } = await app.connectWith(
      ndJsonStream(output, child.stdout),
      async (agent) => {
        await agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "dynast", version: "0" },
        });
        const { sessionId } = await agent.request(methods.agent.session.new, {
          cwd: process.cwd(),
          mcpServers: [],
        });
        return agent.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text: request }],
        });
      },
    );
    if (stopReason !== "end_turn")
      throw new Error(`${name} stopped early: ${stopReason}`);
    return answer.trim();
  } catch (error) {
    killAgent();
    await stderrClosed;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      [reason.includes(name) ? reason : `${name}: ${reason}`, stderrTail.trim()]
        .filter(Boolean)
        .join("\n"),
      { cause: error },
    );
  } finally {
    prose.end();
    killAgent();
  }
}
