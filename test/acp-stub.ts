import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";

agent({ name: "stub" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
  }))
  .onRequest(methods.agent.session.new, () => ({ sessionId: "s" }))
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const [first] = params.prompt;
    const [word, name = ""] =
      first?.type === "text" ? first.text.split(" ") : [];
    const say = (text: string) =>
      client.notify(methods.client.session.update, {
        sessionId: "s",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      });
    if (word === "refuse") return { stopReason: "refusal" };
    if (word === "crash") {
      console.error("why it broke");
      process.exit(7);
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
    if (word === "permit" || word === "elsewhere") {
      const { outcome } = await client.request(
        methods.client.session.requestPermission,
        {
          sessionId: "s",
          toolCall: { toolCallId: "t" },
          options: [
            { optionId: "ok", name: "Allow", kind: "allow_once" },
            { optionId: "no", name: "Deny", kind: "reject_once" },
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
