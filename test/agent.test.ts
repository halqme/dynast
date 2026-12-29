import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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

async function dynast(args: string[], agent = stub) {
  const child = Bun.spawn([...program, ...args], {
    cwd: dir,
    env: { ...process.env, DYNAST_AGENT: agent, HOME: home },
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
