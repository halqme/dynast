import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = process.env.DYNAST_BIN;
const program = bin
  ? [bin]
  : [process.execPath, join(import.meta.dir, "../src/main.ts")];
const NO_REPLY = Symbol("no reply");
const stub = `${process.execPath} ${join(import.meta.dir, "acp-stub.ts")}`;

async function dynast(
  args: string[],
  answers: (string | typeof NO_REPLY)[] = [],
  launch = `acp:${stub}`,
  cwd?: string,
) {
  const child = Bun.spawn([...program, ...args], {
    cwd,
    env: { ...process.env, DYNAST_AGENT: launch },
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

test("最後に道具を使った後の文章だけを答えにし、経過は標準エラー出力に出す", async () => {
  const { out, err, code } = await dynast(["agent", "work"]);
  expect({ out, code }).toEqual({ out: "終わった\n", code: 0 });
  expect(err).toContain("これから使う。\n  ・道具\n終わった");
});

test.each([
  ["許す", "ok\n"],
  ["2", "no\n"],
])("許可を求められたら人間に聞き、%s を伝える", async (answer, out) => {
  const result = await dynast(["agent", "permit"], [answer]);
  expect(result.out).toBe(out);
  expect(result.err).toContain("許可する？ 道具");
});

test("ほかで許可が決まったら質問を引っ込め、次の質問には答えられる", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dynast-"));
  try {
    await Bun.write(
      join(dir, "dynast.ts"),
      `import { agent, ask } from "dynast";
export default async () => (await agent("a", "elsewhere")) + (await ask("次", ["x", "y"]));`,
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

test("同時に許可を求められても、1 つずつ聞いて正しい相手に答える", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dynast-"));
  try {
    await Bun.write(
      join(dir, "dynast.ts"),
      `import { agent } from "dynast";
export default async () =>
  JSON.stringify(await Promise.all(["A", "B"].map(async (n) => [n, await agent(n, "permit " + n)])));`,
    );
    const { out, err } = await dynast(["run", "x"], ["1", "2"], undefined, dir);
    const [first] = err.match(/許可する？ 道具[AB]/) ?? [];
    const got = Object.fromEntries(JSON.parse(out));
    expect(got).toEqual(
      first?.endsWith("A") ? { A: "ok", B: "no" } : { A: "no", B: "ok" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ["refuse", `acp:${stub}`, "refusal"],
  ["crash", `acp:${stub}`, "壊れた理由"],
  ["work", "acp:no-such-agent", "no-such-agent"],
])(
  "%s: 最後まで進まなければ、理由を出して 1 で終わる",
  async (request, launch, reason) => {
    const { out, err, code } = await dynast(["agent", request], [], launch);
    expect({ out, code }).toEqual({ out: "", code: 1 });
    expect(err).toContain(reason);
  },
);
