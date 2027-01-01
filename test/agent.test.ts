import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = process.env.DYNAST_BIN;
const program = bin
  ? [bin]
  : [process.execPath, join(import.meta.dir, "../src/main.ts")];
const stub = `${process.execPath} ${join(import.meta.dir, "acp-stub.ts")}`;

let dir: string;
let home: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "dynast-")));
  home = realpathSync(mkdtempSync(join(tmpdir(), "dynast-home-")));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

/** Without XDG_STATE_HOME, the session logs go under the temporary home. */
const env = (agent = stub) => ({
  ...process.env,
  DYNAST_AGENT: agent,
  HOME: home,
  XDG_STATE_HOME: undefined,
});

async function dynast(args: string[], agent = stub) {
  const child = Bun.spawn([...program, ...args], {
    cwd: dir,
    env: env(agent),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}

function graph(request: string, options: string) {
  return Bun.write(
    join(dir, "dynast.config.ts"),
    `import { agent } from "dynast";
export default () => agent("a", ${JSON.stringify(request)}, ${options});`,
  );
}

const skill = (text: string) => `---\nname: design\n---\n${text}\n`;

test("MCP servers go to the agent as ACP describes them", async () => {
  await graph(
    "servers",
    `{ mcp: {
  figma: { url: "https://figma.example/mcp", headers: { Authorization: "Bearer " + process.env.HOME } },
  files: { command: "files-mcp", args: ["--root", "."], env: { LEVEL: "2" } },
  bare: { command: "bare-mcp" },
} }`,
  );
  const { out, code } = await dynast(["run", "x"]);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual([
    {
      type: "http",
      name: "figma",
      url: "https://figma.example/mcp",
      headers: [{ name: "Authorization", value: `Bearer ${home}` }],
    },
    {
      name: "files",
      command: "files-mcp",
      args: ["--root", "."],
      env: [{ name: "LEVEL", value: "2" }],
    },
    { name: "bare", command: "bare-mcp", args: [], env: [] },
  ]);
});

test("without MCP servers, the agent gets none, and a Launch still works as the third argument", async () => {
  await Bun.write(
    join(dir, "dynast.config.ts"),
    `import { acp, agent } from "dynast";
export default () => agent("a", "servers", acp(${JSON.stringify(stub)}));`,
  );
  expect((await dynast(["run", "x"], "")).out).toBe("[]\n");
});

test("an agent that does not take MCP over HTTP stops the step with the reason", async () => {
  await graph(
    "servers",
    `{ mcp: { figma: { url: "https://figma.example" } } }`,
  );
  const { err, code } = await dynast(
    ["run", "x"],
    `env STUB_WITHOUT_HTTP=1 ${stub}`,
  );
  expect(code).toBe(1);
  expect(err).toContain('does not take MCP servers over HTTP, such as "figma"');
});

test("a skill found by name goes before the request, with its folder", async () => {
  const folder = join(dir, ".claude/skills/design");
  await Bun.write(
    join(folder, "SKILL.md"),
    skill("Use the palette in colors.md."),
  );
  await Bun.write(
    join(home, ".agents/skills/design/SKILL.md"),
    skill("from home"),
  );
  await graph("told", `{ skills: ["design"] }`);
  const { out, code } = await dynast(["run", "x"]);
  expect(code).toBe(0);
  const [told] = JSON.parse(out) as string[];
  expect(told).toContain(`Its folder is ${folder}`);
  expect(told).toContain("Use the palette in colors.md.");
  expect(told).not.toContain("from home");
  expect(told).toEndWith("\n\ntold");
});

test.each([[".agents/skills/design"], [".gemini/skills/design"]])(
  "a skill is also found by name in the home folder's %s",
  async (place) => {
    await Bun.write(join(home, place, "SKILL.md"), skill("from home"));
    await graph("told", `{ skills: ["design"] }`);
    const { out } = await dynast(["run", "x"]);
    expect(out).toContain("from home");
    expect(out).toContain(join(home, place));
  },
);

test.each([["./kit/design"], ["./kit/design/SKILL.md"], ["~/kit/design"]])(
  "a skill can be given by its path, as %p",
  async (path) => {
    const root = path.startsWith("~") ? home : dir;
    await Bun.write(join(root, "kit/design/SKILL.md"), skill("from a path"));
    await graph("told", `{ skills: [${JSON.stringify(path)}] }`);
    const { out, code } = await dynast(["run", "x"]);
    expect(code).toBe(0);
    expect(out).toContain("from a path");
    expect(out).toContain(`Its folder is ${join(root, "kit/design")}`);
  },
);

test.each([["check"], ["view"]])(
  "%s reports a skill that is not there, without running the agent",
  async (command) => {
    await graph("told", `{ skills: ["nowhere"] }`);
    const { err, code } = await dynast([command]);
    expect(code).toBe(1);
    expect(err).toContain(
      'error: default (default): There is no skill named "nowhere"',
    );
    expect(err).toContain(join(home, ".gemini/skills"));
  },
);

test("a plugin's skill is not looked up by name", async () => {
  await graph("told", `{ skills: ["pstack:no-comments"] }`);
  const { err, code } = await dynast(["check"]);
  expect(code).toBe(1);
  expect(err).toContain("write /pstack:no-comments in the request");
});

test("run stops on a skill that is not there, before the agent starts", async () => {
  await graph("told", `{ skills: ["./missing"] }`);
  const { err, code } = await dynast(["run", "x"]);
  expect(code).toBe(1);
  expect(err).toContain("There is no skill at ./missing");
});

function graphWithFields(submission: { inputs: unknown[]; title?: string }) {
  return Bun.write(
    join(dir, "dynast.config.ts"),
    `import { agent } from "dynast";
export default async () => JSON.stringify(await agent("a", ${JSON.stringify(`submit ${JSON.stringify(submission)}`)}, {
  fields: { title: "The subject line", details: "The body" },
}));`,
  );
}

const message = {
  title: "fix: keep `code` as it is",
  details: "```ts\nrun();\n```\n\nWhy it matters.",
};

test("an answer in fields arrives as the agent gave it, and a person can read it", async () => {
  await graphWithFields({ inputs: [message] });
  const { out, err, code } = await dynast(["run", "x"]);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual(message);
  expect(err).toContain("title: fix: keep");
  expect(err).toContain('"description":"The subject line"');
});

test("an answer without every field is turned down, and the agent can give it again", async () => {
  await graphWithFields({ inputs: [{ title: "only" }, message] });
  const { out, err } = await dynast(["run", "x"]);
  expect(JSON.parse(out)).toEqual(message);
  expect(err).toContain("Give text for: details");
});

test("an agent that never fills in the fields stops the step", async () => {
  await graphWithFields({ inputs: [] });
  const { err, code } = await dynast(["run", "x"]);
  expect(code).toBe(1);
  expect(err).toContain(
    "without giving its answer in the fields title, details",
  );
});

test.each([["MCP Tool submit_answer"], ["dynast: submit_answer"]])(
  "giving the answer, titled %p, needs no permission from a person",
  async (title) => {
    await graphWithFields({ inputs: [message], title });
    const { out, err } = await dynast(["run", "x"]);
    expect(JSON.parse(out)).toEqual(message);
    expect(err).not.toContain("Allow?");
  },
);

test("another tool call still needs permission while an answer is awaited", async () => {
  await graphWithFields({ inputs: [message], title: "rm submit_answer" });
  const { err, code } = await dynast(["run", "x"]);
  expect(code).toBe(1);
  expect(err).toContain("Allow? rm submit_answer");
});

function graphWithDecision(submission: { inputs: unknown[] }) {
  return Bun.write(
    join(dir, "dynast.config.ts"),
    `import { decide } from "dynast";
export default () => decide("Where next?", ${JSON.stringify(`submit ${JSON.stringify(submission)}`)}, ["Fix", "Stop"]);`,
  );
}

function readEvents(): Record<string, unknown>[] {
  const root = join(home, ".local/state/dynast", dir);
  const [session = ""] = readdirSync(root);
  return readFileSync(join(root, session, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("decide returns the agent's choice, and shows and logs its reason without returning it", async () => {
  await graphWithDecision({
    inputs: [{ choice: "Fix", reason: "A test fails." }],
  });
  const { out, err, code } = await dynast(["run", "x"]);
  expect({ out, code }).toEqual({ out: "Fix\n", code: 0 });
  expect(err).toContain("Fix: A test fails.");
  expect(err).toContain('"enum":["Fix","Stop"]');
  expect(readEvents()).toContainEqual(
    expect.objectContaining({
      event: "step end",
      name: "Where next?",
      choice: "Fix",
      reason: "A test fails.",
    }),
  );
});

test("decide turns down an answer that is not one of the choices, and the agent can choose again", async () => {
  await graphWithDecision({
    inputs: [
      { choice: "Ask a person", reason: "Unsure." },
      { choice: "Stop", reason: "Done." },
    ],
  });
  const { out, err } = await dynast(["run", "x"]);
  expect(out).toBe("Stop\n");
  expect(err).toContain(
    String.raw`choice must be exactly one of: \"Fix\", \"Stop\"`,
  );
});

async function serveDecisions(answer: unknown, status = 200) {
  const seen: { body: unknown; auth: string | null }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      seen.push({
        body: await request.json(),
        auth: request.headers.get("authorization"),
      });
      return Response.json(answer, { status });
    },
  });
  return { url: `http://localhost:${server.port}/v1/decisions`, seen, server };
}

const decisionAnswer = (choice: string) => ({
  model: "small-judge-20261014",
  answers: {
    decision: {
      type: "choice",
      choice,
      confidence: 0.875,
      probabilities: { Fix: 0.875, Stop: 0.125 },
    },
  },
  usage: { input_tokens: 10, output_tokens: 1 },
});

test("a role can be a decision model that speaks a Jev-compatible API, which gets the request as its state", async () => {
  const { url, seen, server } = await serveDecisions(decisionAnswer("Fix"));
  try {
    await Bun.write(
      join(dir, "dynast.config.ts"),
      `import { decide, decisionModel } from "dynast";
export const agents = { judge: decisionModel({ url: ${JSON.stringify(url)}, model: "small-judge", key: "secret" }) };
export default () => decide("Where next?", "The tests fail", ["Fix", "Stop"], { role: "judge" });`,
    );
    const { out, err, code } = await dynast(["run", "x"]);
    expect({ out, code }).toEqual({ out: "Fix\n", code: 0 });
    expect(err).toContain("Fix (confidence 0.88)");
    expect(seen).toEqual([
      {
        auth: "Bearer secret",
        body: {
          model: "small-judge",
          state: "The tests fail",
          questions: {
            decision: {
              type: "choice",
              instructions: "Where next?",
              criteria: { Fix: null, Stop: null },
            },
          },
        },
      },
    ]);
    expect(readEvents()).toContainEqual(
      expect.objectContaining({
        event: "step end",
        role: "judge",
        model: "small-judge",
        choice: "Fix",
        reason: null,
        confidence: 0.875,
      }),
    );
  } finally {
    server.stop(true);
  }
});

test("a decision model that names no choice, or fails, stops the step", async () => {
  for (const [answer, status, reason] of [
    [decisionAnswer("Maybe"), 200, "did not choose one of the choices"],
    [{ detail: "bad key" }, 401, "answered 401"],
  ] as const) {
    const { url, server } = await serveDecisions(answer, status);
    try {
      await Bun.write(
        join(dir, "dynast.config.ts"),
        `import { decide, decisionModel } from "dynast";
export default () => decide("Where next?", "", ["Fix", "Stop"], decisionModel({ url: ${JSON.stringify(url)}, model: "m", key: "k" }));`,
      );
      const { err, code } = await dynast(["run", "x"]);
      expect(code).toBe(1);
      expect(err).toContain(reason);
    } finally {
      server.stop(true);
    }
  }
});

test("a decision model needs no key, and its server need not give a confidence", async () => {
  const { url, seen, server } = await serveDecisions({
    answers: { decision: { choice: "Fix" } },
  });
  try {
    await Bun.write(
      join(dir, "dynast.config.ts"),
      `import { decide, decisionModel } from "dynast";
export default () => decide("Where next?", "", ["Fix", "Stop"], decisionModel({ url: ${JSON.stringify(url)}, model: "m" }));`,
    );
    const { out, err, code } = await dynast(["run", "x"]);
    expect({ out, code }).toEqual({ out: "Fix\n", code: 0 });
    expect(err).not.toContain("confidence");
    expect(seen).toMatchObject([{ auth: null }]);
  } finally {
    server.stop(true);
  }
});

test("a decision model has no default server or model", async () => {
  await Bun.write(
    join(dir, "dynast.config.ts"),
    `import { decide, decisionModel } from "dynast";
export default () => decide("Where next?", "", ["Fix", "Stop"], decisionModel({ key: "k" } as never));`,
  );
  const { err, code } = await dynast(["check"]);
  expect(code).toBe(1);
  expect(err).toContain("Give decisionModel the url of a server");
});

test("check does not look at DYNAST_AGENT", async () => {
  await graph("x", "{}");
  const { err, code } = await dynast(["check"], "acp:foo");
  expect({ err, code }).toEqual({ err: "No mistakes found.\n", code: 0 });
});

test("decide keeps the spaces of a choice, and turns down an empty reason", async () => {
  const submission = {
    inputs: [
      { choice: "Fix ", reason: " " },
      { choice: "Fix ", reason: "A test fails." },
    ],
  };
  await Bun.write(
    join(dir, "dynast.config.ts"),
    `import { decide } from "dynast";
export default async () => JSON.stringify(await decide("Where next?", ${JSON.stringify(`submit ${JSON.stringify(submission)}`)}, ["Fix ", "Stop"]));`,
  );
  const { out, err } = await dynast(["run", "x"]);
  expect(out).toBe('"Fix "\n');
  expect(err).toContain("reason must not be empty");
});

test("a step other than decide cannot use a role whose agent is a decision model", async () => {
  await Bun.write(
    join(dir, "dynast.config.ts"),
    `import { agent, decisionModel } from "dynast";
export const agents = { judge: decisionModel({ url: "http://localhost/", model: "m" }) };
export default () => agent("Work", "", { role: "judge" });`,
  );
  const { err, code } = await dynast(["check"]);
  expect(code).toBe(1);
  expect(err).toContain('The role "judge" has a decision model');
});

test("the agent works in the folder of dynast.config.ts, or in cwd, which is relative to it", async () => {
  mkdirSync(join(dir, "trees/left"), { recursive: true });
  mkdirSync(join(dir, "sub"));
  await Bun.write(
    join(dir, "dynast.config.ts"),
    `import { agent } from "dynast";
export default async () => [await agent("here", "cwd"), await agent("there", "cwd", { cwd: "trees/left" })].join(" ");`,
  );
  const child = Bun.spawn([...program, "run", "x"], {
    cwd: join(dir, "sub"),
    env: env(),
    stdout: "pipe",
    stderr: "ignore",
  });
  expect(await new Response(child.stdout).text()).toBe(
    `${dir} ${join(dir, "trees/left")}\n`,
  );
  expect(readEvents()).toContainEqual(
    expect.objectContaining({
      event: "agent",
      cwd: join(dir, "trees/left"),
    }),
  );
});

test("a launch you write gets the step's folder as an absolute path", async () => {
  mkdirSync(join(home, "tree"));
  await Bun.write(
    join(dir, "dynast.config.ts"),
    `import { agent } from "dynast";
export default () => agent("a", "", { cwd: "~/tree", launch: async (_, tools) => tools?.cwd ?? "none" });`,
  );
  expect((await dynast(["run", "x"])).out).toBe(`${join(home, "tree")}\n`);
});

test("a cwd that is not a folder stops the step before the agent starts", async () => {
  await graph("cwd", `{ cwd: "nowhere" }`);
  const { err, code } = await dynast(["run", "x"]);
  expect(code).toBe(1);
  expect(err).toContain("There is no folder nowhere for the agent to work in");
});

test.each([false, true])(
  "a model role runs a local model without ACP (shell enabled: %s)",
  async (shell) => {
    mkdirSync(join(dir, "work"));
    const requests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        requests.push(await req.text());
        const chunk = (delta: object, finish: string | null) =>
          "data: " +
          JSON.stringify({
            id: "completion",
            object: "chat.completion.chunk",
            created: 1,
            model: "local",
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          "\n\n";
        if (shell && requests.length === 1) {
          return new Response(
            chunk(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "shell",
                      arguments: JSON.stringify({
                        command: "printf done > marker",
                      }),
                    },
                  },
                ],
              },
              null,
            ) +
              chunk({}, "tool_calls") +
              "data: [DONE]\n\n",
            { headers: { "Content-Type": "text/event-stream" } },
          );
        }
        return new Response(
          chunk({ role: "assistant", content: "Local answer" }, null) +
            chunk({}, "stop") +
            "data: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });
    try {
      await Bun.write(
        join(dir, "dynast.config.ts"),
        `
import { agent, model } from "dynast";
export const agents = { default: model("local", { shell: ${shell}, baseUrl: "http://127.0.0.1:${server.port}/v1" }) };
export default async () => console.log(await agent("Ask", "Hello from Dynast", { cwd: "work" }));`,
      );
      const check = await dynast(["check"], "");
      expect(check.code).toBe(0);
      expect(requests).toHaveLength(0);
      const run = await dynast(["run", "test"], "");
      expect(run.err).not.toContain("Error");
      expect(run.code).toBe(0);
      expect(run.out).toContain("Local answer");
      expect(requests[0]).toContain("Hello from Dynast");
      if (shell) {
        expect(readFileSync(join(dir, "work/marker"), "utf8")).toBe("done");
        expect(requests).toHaveLength(2);
      } else expect(requests[0]).not.toContain('"name":"shell"');
    } finally {
      server.stop(true);
    }
  },
);

test("an explicit model launch refuses unsupported MCP servers before contacting a model", async () => {
  await Bun.write(
    join(dir, "dynast.config.ts"),
    `
import { agent, model } from "dynast";
export default () => agent("Ask", "Hello", {
  launch: model("anthropic/claude-sonnet-4-6"), mcp: { search: {command:"unused"} }
});`,
  );
  const run = await dynast(["run", "test"], "");
  expect(run.code).not.toBe(0);
  expect(run.err).toContain("model cannot use MCP servers yet (search)");
});

test("model replays conversation answers and validates fields and decisions locally", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push(await req.text());
      const turn = requests.length;
      const args =
        turn === 2
          ? { name: "  Iris  " }
          : { choice: "Yes", reason: "Matches" };
      const delta =
        turn === 1
          ? { role: "assistant", content: "Earlier reply" }
          : {
              role: "assistant",
              tool_calls: [
                {
                  id: "call_" + turn,
                  index: 0,
                  type: "function",
                  function: {
                    name: "submit_answer",
                    arguments: JSON.stringify(args),
                  },
                },
              ],
            };
      const data = JSON.stringify({
        id: "msg",
        object: "chat.completion.chunk",
        created: 1,
        model: "local",
        choices: [
          {
            index: 0,
            delta,
            finish_reason: turn === 1 ? "stop" : "tool_calls",
          },
        ],
      });
      return new Response("data: " + data + "\n\ndata: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  try {
    await Bun.write(
      join(dir, "dynast.config.ts"),
      `
import {model,conversation,decide} from "dynast";
const launch=model("local",{baseUrl:"http://127.0.0.1:${server.port}/v1"});
export default async function run(){
  const talk=conversation(launch);
  await talk.agent("Start","First question");
  const answer=await talk.agent("Name","Which name?",{fields:{name:"The name"}});
  const choice=await decide("Accept?","Check",["Yes","No"],launch);
  console.log("Result="+answer.name+"/"+choice);
}`,
    );
    const run = await dynast(["run", "test"], "");
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Result=Iris/Yes");
    expect(requests).toHaveLength(3);
    expect(requests[1]).toContain("First question");
    expect(requests[1]).toContain("Earlier reply");
    expect(requests[2]).not.toContain("Earlier reply");
  } finally {
    server.stop(true);
  }
});

test("a built-in model stops an in-flight request when the step is aborted", async () => {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      calls++;
      await Bun.write(join(dir, "started"), "ready");
      return new Promise<Response>(() => {});
    },
  });
  try {
    await Bun.write(
      join(dir, "dynast.config.ts"),
      `
import {agent,model} from "dynast";
export default async function run(){
  const control=new AbortController();
  const timer=setInterval(async()=>{
    if(await Bun.file("started").exists()) control.abort(new Error("Stopped by graph"));
  },20);
  try {
    await agent("Ask","Wait",{launch:model("local",{baseUrl:"http://127.0.0.1:${server.port}/v1"}),signal:control.signal});
  }finally{clearInterval(timer)}
}`,
    );
    const run = await dynast(["run", "test"], "");
    expect(run.code).not.toBe(0);
    expect(run.err).toContain("Stopped by graph");
    expect(calls).toBe(1);
  } finally {
    server.stop(true);
  }
});
