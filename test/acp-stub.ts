import {
  agent,
  methods,
  ndJsonStream,
  type PermissionOption,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";

import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

type StdioServer = { name: string; command: string; args: string[] };

/** Calls submit_answer with each input in turn, as an MCP client does, and returns the replies. */
async function submit(inputs: unknown[]) {
  const server = (servers as StdioServer[]).find((s) => s.name === "dynast")!;
  const child = Bun.spawn([server.command, ...server.args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const send = (message: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  send({
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {} },
  });
  send({ method: "notifications/initialized" });
  send({ id: 1, method: "tools/list" });
  inputs.forEach((input, i) =>
    send({
      id: i + 2,
      method: "tools/call",
      params: { name: "submit_answer", arguments: input },
    }),
  );
  await child.stdin.end();
  return new Response(child.stdout).text();
}

const folder = process.env.STUB_SESSIONS;
const can = (process.env.STUB_CAN ?? "resume,load").split(",");
type Kept = { told: string[]; said: string[]; done: string[]; answered?: true };

const [script] = process.argv.slice(2);
let sessionId = "s";
let kept: Kept = { told: [], said: [], done: [] };
const told = kept.told;
let servers: unknown;
let sessionCwd: string;
let cancelled = Promise.withResolvers<void>();

const keptFile = (id: string) => join(folder!, `${id}.json`);
const keep = () =>
  folder && writeFileSync(keptFile(sessionId), JSON.stringify(kept));
function goOnWith(params: {
  sessionId: string;
  cwd: string;
  mcpServers?: unknown;
}) {
  if (!existsSync(keptFile(params.sessionId)))
    throw new RequestError(-32002, "Resource not found", {
      sessionId: params.sessionId,
    });
  sessionId = params.sessionId;
  kept = JSON.parse(readFileSync(keptFile(sessionId), "utf8"));
  servers = params.mcpServers;
  sessionCwd = params.cwd;
}

function firstTime(place: string): boolean {
  const mark = join(folder!, `reached-${place}`);
  if (existsSync(mark)) return false;
  writeFileSync(mark, "");
  return true;
}

const connection = agent({ name: "stub" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: process.env.STUB_NAME ?? "stub", version: "0" },
    agentCapabilities: {
      mcpCapabilities: { http: !process.env.STUB_WITHOUT_HTTP },
      ...(folder && {
        loadSession: can.includes("load"),
        ...(can.includes("resume") && { sessionCapabilities: { resume: {} } }),
      }),
    },
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    servers = params.mcpServers;
    sessionCwd = params.cwd;
    if (folder) {
      sessionId = `s-${crypto.randomUUID().slice(0, 8)}`;
      kept = { told: [], said: [], done: [] };
      keep();
    }
    return { sessionId };
  })
  .onRequest(methods.agent.session.resume, ({ params }) => {
    goOnWith(params);
    return {};
  })
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    goOnWith(params);
    const update = (
      sessionUpdate: "user_message_chunk" | "agent_message_chunk",
      text: string,
    ) =>
      client.notify(methods.client.session.update, {
        sessionId,
        update: { sessionUpdate, content: { type: "text", text } },
      });
    for (const text of kept.told) await update("user_message_chunk", text);
    for (const text of kept.said) await update("agent_message_chunk", text);
    return {};
  })
  .onNotification(methods.agent.session.cancel, () => cancelled.resolve())
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const [first] = params.prompt;
    const text = first?.type === "text" ? first.text : "";
    const [word, name = ""] = (text.split("\n").at(-1) ?? "").split(" ");
    (folder ? kept.told : told).push(text);
    keep();
    const say = (text: string) => {
      if (folder) kept.said.push(text);
      keep();
      return client.notify(methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      });
    };
    if (script) {
      const run = Bun.spawn([script, text], { stderr: "inherit" });
      const [out, code] = await Promise.all([
        new Response(run.stdout).text(),
        run.exited,
      ]);
      if (code !== 0) {
        console.error(out);
        process.exit(code);
      }
      await say(out);
      return { stopReason: "end_turn" };
    }
    if (word === "units")
      return await work(text, say, (unit) =>
        client.notify(methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: "tool_call", toolCallId: unit, title: unit },
        }),
      );
    const submitLine = text
      .split("\n")
      .find((line) => line.startsWith("submit "));
    if (submitLine) {
      const {
        inputs,
        title,
        die,
      }: { inputs: unknown[]; title?: string; die?: boolean } = JSON.parse(
        submitLine.slice("submit ".length),
      );
      if (kept.answered && !/give your whole answer again/i.test(text)) {
        await say("I gave my answer already.");
        return { stopReason: "end_turn" };
      }
      if (title) {
        const { outcome } = await client.request(
          methods.client.session.requestPermission,
          {
            sessionId,
            toolCall: { toolCallId: "t", title },
            options: [
              { optionId: "no", name: "Deny", kind: "reject_once" },
              { optionId: "ok", name: "Allow", kind: "allow_once" },
            ],
          },
        );
        if (outcome.outcome !== "selected" || outcome.optionId !== "ok")
          return { stopReason: "end_turn" };
      }
      await say(await submit(inputs));
      if (folder) kept.answered = true;
      keep();
      if (die && firstTime("submit")) dieWithDynast();
      return { stopReason: "end_turn" };
    }
    if (word === "refuse") return { stopReason: "refusal" };
    if (word === "fail")
      throw new RequestError(-32603, "Internal error", {
        details: "the model is overloaded",
      });
    if (word === "crash") {
      console.error("why it broke");
      process.exit(7);
    }
    if (word === "servers") {
      await say(JSON.stringify(servers));
      return { stopReason: "end_turn" };
    }
    if (word === "cwd") {
      await say(sessionCwd);
      return { stopReason: "end_turn" };
    }
    if (word === "told") {
      await say(JSON.stringify(told));
      return { stopReason: "end_turn" };
    }
    if (text.startsWith("Write what this conversation settled")) {
      const said = told
        .slice(0, -1)
        .filter((each) => !each.startsWith("Write"))
        .map((each) => each.split("\n").at(-1));
      const kept = text.includes("rewrote")
        ? `, keeping ${text.split("\n").at(-1)}`
        : "";
      await say(`Request from: ${said.join(", ")}${kept}`);
      return { stopReason: "end_turn" };
    }
    if (word === "beat") {
      for (let i = 0; i < 12; i++) {
        await Bun.sleep(250);
        await client.notify(methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: "tool_call_update", toolCallId: "t" },
        });
      }
      await say("done");
      return { stopReason: "end_turn" };
    }
    if (word === "slow") {
      await say("Thinking slowly");
      cancelled = Promise.withResolvers<void>();
      await cancelled.promise;
      return { stopReason: "cancelled" };
    }
    await say("About to use it.");
    await client.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t",
        title: `tool${name}`,
      },
    });
    if (["permit", "elsewhere", "alwaysonly", "carryon"].includes(word!)) {
      const once: PermissionOption = {
        optionId: "ok",
        name: "Allow",
        kind: "allow_once",
      };
      const asked = client.request(
        methods.client.session.requestPermission,
        {
          sessionId,
          toolCall: { toolCallId: "t" },
          options: [
            ...(word === "alwaysonly" ? [] : [once]),
            { optionId: "no", name: "Deny", kind: "reject_once" },
            { optionId: "always", name: "Always allow", kind: "allow_always" },
          ],
        },
        word === "elsewhere"
          ? { cancellationSignal: AbortSignal.timeout(300) }
          : {},
      );
      // Claude Code takes a failed request for a tool that failed, and goes on.
      const { outcome } =
        word === "carryon"
          ? await asked.catch(() => ({
              outcome: { outcome: "selected", optionId: "gave up" } as const,
            }))
          : await asked;
      await say(
        outcome.outcome === "selected" ? outcome.optionId : outcome.outcome,
      );
    } else {
      await say("fini");
      await say("shed");
    }
    return { stopReason: "end_turn" };
  })
  .connect(
    ndJsonStream(
      new WritableStream({
        write: (chunk) => void process.stdout.write(chunk),
      }),
      Bun.stdin.stream(),
    ),
  );

void connection.closed.then(() => process.exit(0));

function dieWithDynast(): never {
  process.kill(process.ppid, "SIGKILL");
  process.exit(0);
}

async function work(
  text: string,
  say: (text: string) => Promise<void>,
  tool: (unit: string) => Promise<void>,
) {
  const [, name, count, stops = "-", how = "die"] = text
    .split("\n")
    .at(-1)!
    .split(" ");
  await say(`turn ${kept.told.length} said: working`);
  for (let i = 1; i <= Number(count); i++) {
    const unit = `${name}${i}`;
    if (kept.done.includes(unit)) continue;
    await tool(unit);
    await Bun.sleep(150);
    appendFileSync(join(folder!, "done"), `${unit}\n`);
    appendFileSync(join(sessionCwd, `work-${name}.txt`), `${unit}\n`);
    kept.done.push(unit);
    keep();
    if (stops.split(",").includes(String(i)) && firstTime(unit)) {
      if (how === "die") dieWithDynast();
      throw new RequestError(-32603, "Internal error", {
        details: "the usage limit was reached",
      });
    }
  }
  await say(`${name} done in ${sessionId}`);
  return { stopReason: "end_turn" as const };
}
