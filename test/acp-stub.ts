import {
  agent,
  methods,
  ndJsonStream,
  type PermissionOption,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";

const [script] = process.argv.slice(2);
const told: string[] = [];
let servers: unknown;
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
    if (word === "refuse") return { stopReason: "refusal" };
    if (word === "crash") {
      console.error("why it broke");
      process.exit(7);
    }
    if (word === "servers") {
      await say(JSON.stringify(servers));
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
    if (word === "permit" || word === "elsewhere" || word === "alwaysonly") {
      const once: PermissionOption = {
        optionId: "ok",
        name: "Allow",
        kind: "allow_once",
      };
      const { outcome } = await client.request(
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
