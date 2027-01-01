import { runAgentLoop, type AgentTool } from "@earendil-works/pi-agent-core";
import {
  createModels,
  createProvider,
  type Message,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { ANSWER_SERVER, localAnswer } from "./answer.ts";
import type { ModelOptions, Tools } from "./launch.ts";
import { streamAndCollect } from "../runtime/process.ts";
import { stepOutput } from "../runtime/progress.ts";
import { stepConversation } from "../graph/step.ts";

function resolveModel(name: string, baseUrl?: string) {
  if (!baseUrl) {
    const models = builtinModels();
    const slash = name.indexOf("/");
    const model = models.getModel(name.slice(0, slash), name.slice(slash + 1));
    if (!model)
      throw new Error(
        `Unknown model "${name}". Check the provider and model ID`,
      );
    return { models, model };
  }
  const models = createModels();
  const model = {
    id: name,
    name,
    api: "openai-completions" as const,
    provider: "dynast-local",
    baseUrl,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 32000,
  };
  models.setProvider(
    createProvider({
      id: model.provider,
      name: "Local",
      baseUrl,
      auth: {
        apiKey: {
          name: "Local",
          resolve: async () => ({ auth: { apiKey: "local" } }),
        },
      },
      models: [model],
      api: openAICompletionsApi(),
    }),
  );
  return { models, model };
}

function shell(cwd: string): AgentTool {
  return {
    name: "shell",
    label: "Shell",
    description: "Run a Bash command in the working directory.",
    parameters: {
      type: "object",
      properties: { command: { type: "string", minLength: 1 } },
      required: ["command"],
      additionalProperties: false,
    },
    async execute(_, args, signal) {
      if (
        !args ||
        typeof args !== "object" ||
        !("command" in args) ||
        typeof args.command !== "string"
      )
        throw new Error("Expected a command");
      const result = await streamAndCollect(
        ["bash", "-c", args.command],
        "plain",
        { cwd },
        signal,
      );
      signal?.throwIfAborted();
      if (!result.ok) throw new Error(result.all || "Command failed");
      return {
        content: [{ type: "text", text: result.stdout }],
        details: null,
      };
    },
  };
}

export async function runModel(
  name: string,
  options: ModelOptions,
  request: string,
  { mcp, cwd, signal }: Tools,
) {
  signal?.throwIfAborted();
  const answer = localAnswer(mcp[ANSWER_SERVER]);
  const external = Object.keys(mcp).filter(
    (key) => key !== ANSWER_SERVER || !answer,
  );
  if (external.length)
    throw new Error(
      `model cannot use MCP servers yet (${external.join(", ")}). Use an ACP agent for this step`,
    );
  const { models, model } = resolveModel(name, options.baseUrl);
  const tools: AgentTool[] = options.shell ? [shell(cwd)] : [];
  let submitted = false;
  if (answer)
    tools.push({
      name: answer.name,
      label: "Answer",
      description: answer.description,
      parameters: answer.inputSchema,
      async execute(_, args) {
        const { result } = await answer.submit(args);
        if (result.isError) throw new Error(result.content[0]?.text);
        submitted = true;
        return {
          content: [{ type: "text", text: "Received" }],
          details: null,
          terminate: true,
        };
      },
    });
  const step = stepConversation();
  const messages: Message[] = [];
  for (const turn of step?.turns ?? []) {
    if (turn.answer === undefined) continue;
    messages.push(
      { role: "user", content: turn.request, timestamp: Date.now() },
      {
        role: "assistant",
        content: [{ type: "text", text: turn.answer }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      },
    );
  }
  const output = stepOutput();
  try {
    step?.send("");
    const results = await runAgentLoop(
      [{ role: "user", content: request, timestamp: Date.now() }],
      { messages, tools },
      {
        model,
        convertToLlm: (items) => items,
        toolExecution: "sequential",
        beforeToolCall: async () =>
          submitted
            ? {
                block: true,
                reason: "Answer already received",
                terminate: true,
              }
            : undefined,
      },
      (event) => {
        if (
          event.type === "message_update" &&
          event.assistantMessageEvent.type === "text_delta"
        )
          output.prose(event.assistantMessageEvent.delta);
        if (event.type === "tool_execution_start")
          output.tool(event.toolCallId, event.toolName);
      },
      signal,
      models.streamSimple.bind(models),
    );
    signal?.throwIfAborted();
    if (submitted) return "";
    const last = results.at(-1);
    if (last?.role !== "assistant")
      throw new Error("The model gave no final answer");
    if (last.stopReason !== "stop")
      throw new Error(
        last.errorMessage || `Model stopped with ${last.stopReason}`,
      );
    return last.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
  } finally {
    output.endProse();
  }
}
