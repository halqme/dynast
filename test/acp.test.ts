import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = process.env.DYNAST_BIN;
const program = bin
  ? [bin]
  : [process.execPath, join(import.meta.dir, "../src/main.ts")];
const NO_REPLY = Symbol("no reply");
const stub = `${process.execPath} ${join(import.meta.dir, "acp-stub.ts")}`;

let state: string;
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "dynast-state-"));
});
afterEach(() => rmSync(state, { recursive: true, force: true }));

async function dynast(
  args: string[],
  answers: (string | typeof NO_REPLY)[] = [],
  launch = stub,
  cwd?: string,
) {
  const child = Bun.spawn([...program, ...args], {
    cwd,
    env: { ...process.env, DYNAST_AGENT: launch, XDG_STATE_HOME: state },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let err = "";
  const decoder = new TextDecoder();
  const watch = (async () => {
    for await (const chunk of child.stderr) {
      const text = decoder.decode(chunk, { stream: true });
      err += text;
      for (const _ of text.matchAll(/^> /gm)) {
        const answer = answers.shift();
        if (answer !== undefined && answer !== NO_REPLY)
          child.stdin.write(`${answer}\n`);
        await child.stdin.flush();
      }
    }
  })();
  const [out, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
    watch,
  ]);
  return { out, err, code };
}

test("the answer is the text after the last tool call, and progress goes to stderr", async () => {
  const { out, err, code } = await dynast(["once", "work"]);
  expect({ out, code }).toEqual({ out: "finished\n", code: 0 });
  expect(err).toContain("About to use it.\n  ・tool\nfinished");
});

test.each([
  ["Allow", "ok\n"],
  ["2", "no\n"],
])(
  "a permission request goes to a person, who answers %s",
  async (answer, out) => {
    const result = await dynast(["once", "permit"], [answer]);
    expect(result.out).toBe(out);
    expect(result.err).toContain("Allow? tool");
  },
);

test("a permission settled elsewhere withdraws the question, and the next one still works", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dynast-"));
  try {
    await Bun.write(
      join(dir, "dynast.config.ts"),
      `import { agent, ask } from "dynast";
export default async () => (await agent("a", "elsewhere")) + (await ask("next", ["x", "y"]));`,
    );
    const { out, code } = await dynast(
      ["run", "x"],
      [NO_REPLY, "y"],
      undefined,
      dir,
    );
    expect({ out, code }).toEqual({ out: "cancelledy\n", code: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parallel permission requests are asked one at a time and answered to the right agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dynast-"));
  try {
    await Bun.write(
      join(dir, "dynast.config.ts"),
      `import { agent } from "dynast";
export default async () =>
  JSON.stringify(await Promise.all(["A", "B"].map(async (n) => [n, await agent(n, "permit " + n)])));`,
    );
    const { out, err } = await dynast(["run", "x"], ["1", "2"], undefined, dir);
    const [first] = err.match(/Allow\? tool[AB]/) ?? [];
    const got = Object.fromEntries(JSON.parse(out));
    expect(got).toEqual(
      first?.endsWith("A") ? { A: "ok", B: "no" } : { A: "no", B: "ok" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ["refuse", stub, "refusal"],
  ["crash", stub, "why it broke"],
  ["fail", stub, "the model is overloaded"],
  ["work", "no-such-agent", "no-such-agent"],
])(
  "%s: an unfinished turn exits 1 with the reason",
  async (request, launch, reason) => {
    const { out, err, code } = await dynast(["once", request], [], launch);
    expect({ out, code }).toEqual({ out: "", code: 1 });
    expect(err).toContain(reason);
  },
);

test.each(["permit", "carryon"])(
  "%s: a permission request that nobody can answer fails the step with that reason",
  async (request) => {
    const child = Bun.spawn([...program, "once", request], {
      env: { ...process.env, DYNAST_AGENT: stub, XDG_STATE_HOME: state },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const reason = "Cannot read an answer because stdin is closed: Allow? tool";
    expect({ out, code }).toEqual({ out: "", code: 1 });
    expect(err).toContain(reason);
    const [log = ""] = new Bun.Glob("**/events.jsonl").scanSync(state);
    const events = (await Bun.file(join(state, log)).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.find((each) => each.event === "step end")).toMatchObject({
      ok: false,
      error: reason,
    });
  },
);
