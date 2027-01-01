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
import type { McpServer } from "./launch.ts";
import { Family, trackProcessTree } from "../runtime/process.ts";
import {
  showConversation,
  type StepOutput,
  stepOutput,
} from "../runtime/progress.ts";
import { watchSilence } from "../runtime/silence.ts";
import { type StepConversation, stepConversation } from "../graph/step.ts";
import { question } from "../terminal/terminal.ts";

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

export type EarlierSession = { sessionId: string; agent?: string };

export type GoOn = {
  from?: EarlierSession;
  opened?(session: EarlierSession): void;
};

export type OpenedSession = Session & { wentOn: boolean; why?: string };

class CouldNotGoOn extends Error {}

/** How long an agent may take to end its turn when asked, before its processes are stopped. */
const CANCEL_MS = 2000;

export async function openSession(
  command: string[],
  events: SessionEvents,
  mcp: Record<string, McpServer> = {},
  cwd = process.cwd(),
  goOn: GoOn = {},
  /** Stops the agent and all it started. What waits for it then throws the reason of the signal. */
  signal?: AbortSignal,
): Promise<OpenedSession> {
  signal?.throwIfAborted();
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
  // session/load sends the earlier conversation again before it answers. It is neither new nor
  // the answer. The SDK hands on one message at a time, so what came before the answer is dropped.
  let replaying = false;
  const titles = new Map<string, string>();
  const app = client({ name: "dynast" })
    .onNotification(methods.client.session.update, ({ params: { update } }) => {
      if (replaying) return;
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
  let isClosed = false;
  const close = () => {
    if (isClosed) return;
    isClosed = true;
    signal?.removeEventListener("abort", stop);
    family?.forget();
    connection.close();
    killAgent();
  };

  const family = signal && new Family(child.pid);
  const stopped = Promise.withResolvers<never>();
  stopped.promise.catch(() => {});
  let turn: Promise<unknown> | undefined;
  const stop = async () => {
    if (turn) {
      cancel();
      await Promise.race([turn.catch(() => {}), Bun.sleep(CANCEL_MS)]);
    }
    await family?.stop();
    close();
    stopped.reject(signal?.reason);
  };
  signal?.addEventListener("abort", stop, { once: true });
  const cancel = () =>
    void agent
      .notify(methods.agent.session.cancel, { sessionId })
      .catch(() => {});
  let sessionId: string;
  let wentOn = false;
  let tried = false;
  let why: string | undefined;
  try {
    const { agentCapabilities, agentInfo } = await agent.request(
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
    const self = agentInfo?.name || undefined;
    const { from } = goOn;
    if (from) {
      const method = agentCapabilities?.sessionCapabilities?.resume
        ? methods.agent.session.resume
        : agentCapabilities?.loadSession === true
          ? methods.agent.session.load
          : undefined;
      if (method === undefined)
        why = "the agent cannot go on with a conversation";
      else if (from.agent !== undefined && self !== from.agent)
        why = `the agent is now ${self ?? "nameless"}, not ${from.agent}`;
      else {
        replaying = true;
        tried = true;
        try {
          await agent.request(method, {
            sessionId: from.sessionId,
            cwd,
            mcpServers,
          });
          wentOn = true;
        } catch (error) {
          why = `the agent could not go on with it: ${firstLine(reasonOf(error))}`;
        } finally {
          replaying = false;
        }
      }
    }
    if (wentOn && from) sessionId = from.sessionId;
    else {
      try {
        const session = await agent.request(methods.agent.session.new, {
          cwd,
          mcpServers,
        });
        sessionId = session.sessionId;
      } catch (error) {
        if (tried && why !== undefined)
          throw new CouldNotGoOn(why, { cause: error });
        throw error;
      }
    }
    goOn.opened?.({ sessionId, ...(self !== undefined && { agent: self }) });
  } catch (error) {
    if (signal?.aborted) return await stopped.promise;
    close();
    if (error instanceof CouldNotGoOn) throw error;
    throw await explain(error);
  }

  return {
    wentOn,
    ...(why !== undefined && { why }),
    async prompt(text) {
      if (signal?.aborted) return await stopped.promise;
      answer = "";
      try {
        const asked = agent.request(methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: "text", text }],
        });
        turn = asked;
        const { stopReason } = await Promise.race([ownFailure.promise, asked]);
        if (signal?.aborted) return await stopped.promise;
        return { stopReason, answer: answer.trim() };
      } catch (error) {
        if (signal?.aborted) return await stopped.promise;
        if (hasFailed) return await ownFailure.promise;
        close();
        throw await explain(error);
      }
    },
    cancel,
    close,
  };
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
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
  signal?: AbortSignal,
): Promise<string> {
  const output = stepOutput();
  const silence = watchSilence();
  try {
    return await talk(
      command,
      request,
      mcp,
      cwd,
      output,
      silence.alive,
      signal,
    );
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
  stop: AbortSignal | undefined,
): Promise<string> {
  const events: SessionEvents = {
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
        { signal, stop },
      );
      return options.find((option) => option.name === chosen)?.optionId;
    },
  };
  const step = stepConversation();
  const name = command.join(" ");
  const { earlier, left, turns = [] } = step ?? {};
  // After a cut, the conversation that the last step left holds the start of this one too.
  const before = earlier ?? left;
  let from: EarlierSession | undefined;
  let why: string | undefined;
  if (before === undefined)
    why = turns.length > 0 ? "its conversation was not recorded" : undefined;
  else if ("lost" in before) why = before.lost;
  else if (before.command !== name)
    why = `its agent is now “${name}”, not “${before.command}”`;
  else from = before;
  if (why !== undefined) step?.record(null);
  let sessionId = "";
  const opened = (session: EarlierSession) => {
    sessionId = session.sessionId;
    step?.record({ ...session, command: name });
  };
  let session: OpenedSession;
  try {
    session = await openSession(
      command,
      events,
      mcp,
      cwd,
      { from, opened },
      stop,
    );
  } catch (error) {
    if (!(error instanceof CouldNotGoOn)) throw error;
    why = error.message;
    step?.record(null);
    session = await openSession(command, events, mcp, cwd, { opened }, stop);
  }
  const { wentOn } = session;
  why = session.why ?? why;
  if (step && (earlier !== undefined || why !== undefined))
    showConversation(step.name, wentOn ? undefined : why);
  let text = request;
  if (wentOn && earlier !== undefined) text = goOnWith(request);
  else if (!wentOn && turns.length > 0) text = tellAgain(turns, request);
  else if (wentOn) {
    const untold = turns.slice(knownTo(turns, sessionId));
    if (untold.length > 0) text = tellStopped(untold, request);
  }
  try {
    if (!stop?.aborted) step?.send(sessionId);
    const { stopReason, answer } = await session.prompt(text);
    if (stopReason !== "end_turn")
      throw new Error(`${command.join(" ")} stopped early: ${stopReason}`);
    return answer;
  } finally {
    output.endProse();
    session.close();
  }
}

function goOnWith(request: string): string {
  return [
    "Your work on the request below stopped before you finished it, and this conversation goes on with it now. Some of it may be done, and some half done: look at what is really there before you go on, and do nothing twice.",
    "Any answer you gave before was lost, also one given through a tool. When the work is done, give your whole answer again, as the request asks.",
    "The request:",
    request,
  ].join("\n\n");
}

/**
 * How many of the turns the session knows the end of. A request that reached it came with all
 * that it had not been told, and the session knows what it answered, but not that it was stopped.
 */
function knownTo(turns: StepConversation["turns"], session: string): number {
  let known = 0;
  turns.forEach(({ sentTo, answer }, at) => {
    if (sentTo === session) known = at + (answer === undefined ? 0 : 1);
  });
  return known;
}

/** For the session that the stopped requests went to. */
function tellStopped(stopped: StepConversation["turns"], request: string) {
  return [
    "What was asked last in this conversation was stopped before it was done, and its answer is no longer wanted. Do not go on with it unless the request now asks for that. Some of its work may be done or half done: look at what is really there. It was:",
    ...stopped.map(tellTurn),
    "The request now:",
    request,
  ].join("\n\n");
}

function tellTurn({ request, answer }: StepConversation["turns"][number]) {
  const end =
    answer === undefined
      ? "<stopped>\nIt was stopped before it was done.\n</stopped>"
      : `<answered>\n${answer}\n</answered>`;
  return `<asked>\n${request}\n</asked>\n${end}`;
}

function tellAgain(turns: StepConversation["turns"], request: string): string {
  return [
    "You take over a conversation from an agent whose session is gone. What was asked and answered so far is below. The files may hold its work, also half-done work on the last request: look at what is really there, and do nothing twice.",
    ...turns.map(tellTurn),
    "The request now:",
    request,
  ].join("\n\n");
}
