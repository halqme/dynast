import {
  agent,
  methods,
  ndJsonStream,
  type PermissionOption,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";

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

const [script] = process.argv.slice(2);
const told: string[] = [];
let servers: unknown;
let sessionCwd: string;
let cancelled = Promise.withResolvers<void>();

agent({ name: "stub" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {
      mcpCapabilities: { http: !process.env.STUB_WITHOUT_HTTP },
    },
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    servers = params.mcpServers;
    sessionCwd = params.cwd;
    return { sessionId: "s" };
  })
  .onNotification(methods.agent.session.cancel, () => cancelled.resolve())
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const [first] = params.prompt;
    const text = first?.type === "text" ? first.text : "";
    const [word, name = ""] = (text.split("\n").at(-1) ?? "").split(" ");
    told.push(text);
    const say = (text: string) =>
      client.notify(methods.client.session.update, {
        sessionId: "s",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      });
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
    if (text.startsWith("submit ")) {
      const { inputs, title }: { inputs: unknown[]; title?: string } =
        JSON.parse(text.split("\n")[0]!.slice("submit ".length));
      if (title) {
        const { outcome } = await client.request(
          methods.client.session.requestPermission,
          {
            sessionId: "s",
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
          sessionId: "s",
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
      sessionId: "s",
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
          sessionId: "s",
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
