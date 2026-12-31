/** An ACP agent without a model, which keeps its sessions and can end Dynast in the middle of its work. */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";

const { MARKS = "", RUN = "", DIE = "" } = process.env;
const dynast = process.ppid;
let how = "new";
let cwd = "";

agent({ name: "stand-in" })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: "stand-in", version: "1" },
    agentCapabilities: { sessionCapabilities: { resume: {} } },
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    cwd = params.cwd;
    const sessionId = `session-${process.pid}`;
    writeFileSync(`${MARKS}/${sessionId}`, "");
    return { sessionId };
  })
  .onRequest(methods.agent.session.resume, ({ params }) => {
    if (!existsSync(`${MARKS}/${params.sessionId}`))
      throw new Error("There is no such session");
    cwd = params.cwd;
    how = "resumed";
    return {};
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const { sessionId, prompt } = params;
    const text = prompt[0]?.type === "text" ? prompt[0].text : "";
    const id =
      text
        .match(/<(n\w+)>/g)
        ?.at(-1)
        ?.slice(1, -1) ?? "nameless";
    const session = `${MARKS}/${sessionId}`;
    appendFileSync(session, text);
    const known = readFileSync(session, "utf8");
    const needs = /.*\{([\w,]+)\}/s.exec(text)?.[1]?.split(",") ?? [];
    const forgot = needs.filter((each) => !known.includes(`<${each}>`));
    appendFileSync(
      `${MARKS}/marks`,
      `${RUN} start ${id} ${how} ${sessionId}\n`,
    );
    writeFileSync(`${cwd}/${id}.txt`, "half");
    if (DIE === `${id}:half`) {
      process.kill(dynast, "SIGKILL");
      process.exit(0);
    }
    writeFileSync(`${cwd}/${id}.txt`, `full ${id}`);
    await client.notify(methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: forgot.length > 0 ? `forgot ${forgot.join()}` : `done ${id}`,
        },
      },
    });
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
