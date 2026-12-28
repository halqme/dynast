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
      console.error("壊れた理由");
      process.exit(7);
    }
    await say("これから使う。");
    await client.notify(methods.client.session.update, {
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "t",
        title: `道具${name}`,
      },
    });
    if (word === "permit" || word === "elsewhere") {
      const { outcome } = await client.request(
        methods.client.session.requestPermission,
        {
          sessionId: "s",
          toolCall: { toolCallId: "t" },
          options: [
            { optionId: "ok", name: "許す", kind: "allow_once" },
            { optionId: "no", name: "断る", kind: "reject_once" },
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
      await say("終わ");
      await say("った");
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
