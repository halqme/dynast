import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "dynast-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function put(name: string, text: string) {
  await Bun.write(join(dir, name), text);
  chmodSync(join(dir, name), 0o755);
}

function start(
  args: string[],
  options: { cwd?: string; stdin?: string; agent?: string } = {},
) {
  return Bun.spawn([...program, ...args], {
    cwd: options.cwd ?? dir,
    env: { ...process.env, DYNAST_AGENT: options.agent ?? join(dir, "agent") },
    stdin: new Blob([options.stdin ?? ""]),
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function dynast(args: string[], options?: Parameters<typeof start>[1]) {
  const child = start(args, options);
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}

const graphs = `
import { ask, sh } from "dynast";
export default async function fix(request: string) { return "fix:" + request; }
export async function review(pr: string, mode = "normal") { return "review:" + pr + ":" + mode; }
export async function where() { return process.cwd(); }
export const notGraph = 1;
`;

test.each([
  [["ログインを直して"], "fix:ログインを直して\n"],
  [["fix", "a"], "fix:a\n"],
  [["default", "review"], "fix:review\n"],
  [["review", "12"], "review:12:normal\n"],
  [["review", "12", "deep"], "review:12:deep\n"],
])("run %p はグラフを選ぶ", async (words, out) => {
  await put("dynast.ts", graphs);
  expect(await dynast(["run", ...words])).toEqual({ out, err: "", code: 0 });
});

test("名前の打ち間違いには、グラフの一覧を出して止まる", async () => {
  await put("dynast.ts", graphs);
  const { out, err, code } = await dynast(["run", "reveiw", "12"]);
  expect({ out, code }).toEqual({ out: "", code: 1 });
  expect(err).toContain("fix (既定)");
  expect(err).toContain("review");
  expect(err).not.toContain("notGraph");
});

test("既定のグラフがなければ、依頼を受けずに一覧を出す", async () => {
  await put("dynast.ts", `export function review() {}`);
  const { err, code } = await dynast(["run", "直して"]);
  expect(code).toBe(1);
  expect(err).toContain("review");
});

test("dynast.ts を上へ探し、その場所で動かす", async () => {
  await put("dynast.ts", graphs);
  mkdirSync(join(dir, "a/b"), { recursive: true });
  expect((await dynast(["run", "where"], { cwd: join(dir, "a/b") })).out).toBe(
    `${dir}\n`,
  );
});

test("同じ名前のパッケージが入っていても、自分の部品を使う", async () => {
  await put(
    "node_modules/dynast/index.js",
    `export const sh = () => { throw new Error("別物") }`,
  );
  await put(
    "node_modules/dynast/package.json",
    `{"name":"dynast","main":"index.js"}`,
  );
  await put(
    "dynast.ts",
    `import { sh } from "dynast"; export default async () => (await sh("echo 本物")).out`,
  );
  expect((await dynast(["run", "x"])).out).toBe("本物\n");
});

test("dynast.ts がなければ、知らせてからエージェントに頼む", async () => {
  await put("agent", `#!/bin/sh\necho "答え:$1"`);
  const { out, err, code } = await dynast(["run", "直して"]);
  expect({ out, code }).toEqual({ out: "答え:直して\n", code: 0 });
  expect(err).toContain("dynast.ts がない");
});

test("agent は、答えを標準出力に、経過を標準エラー出力に出す", async () => {
  await put("agent", `#!/bin/sh\necho 経過 >&2\necho "$1"\necho "$2"`);
  const { out, err, code } = await dynast(["agent", "空白 と\n改行"], {
    agent: `${join(dir, "agent")}  --flag`,
  });
  expect({ out, code }).toEqual({ out: "--flag\n空白 と\n改行\n", code: 0 });
  expect(err).toContain("経過");
});

test("エージェントが失敗したら、出力の終わりを理由にして 1 で終わる", async () => {
  await put("agent", `#!/bin/sh\necho サインインが要る\nexit 3`);
  const { out, err, code } = await dynast(["agent", "x"]);
  expect({ out, code }).toEqual({ out: "", code: 1 });
  expect(err).toMatch(/3 で終わった\nサインインが要る/);
});

test("エージェントのコマンドがなければ 1 で終わる", async () => {
  const { err, code } = await dynast(["agent", "x"]);
  expect(code).toBe(1);
  expect(err).toContain(join(dir, "agent"));
});

test("sh は失敗しても投げず、両方の出力を順に集める", async () => {
  await put(
    "dynast.ts",
    `import { sh } from "dynast"; export default async () => JSON.stringify(await sh("echo a; echo b >&2; echo c; exit 2"))`,
  );
  const { out, code } = await dynast(["run", "x"]);
  expect(JSON.parse(out)).toEqual({ ok: false, out: "a\nb\nc" });
  expect(code).toBe(0);
});

const loop = `
import { agent, sh } from "dynast";
export default async function fix(request: string) {
  await agent("頼まれたことをやる", request);
  for (let i = 0; ; i++) {
    const test = await sh("test $(wc -l < log) -ge 3");
    if (test.ok) return;
    if (i === LIMIT) throw new Error("直してもテストが通らない");
    await agent("テストを直す", "直して");
  }
}`;

test("テストが通るまでエージェントに直させる", async () => {
  await put("agent", `#!/bin/sh\necho "$1" >> log`);
  await put("dynast.ts", loop.replace("LIMIT", "3"));
  expect((await dynast(["run", "作って"])).code).toBe(0);
  expect(readFileSync(join(dir, "log"), "utf8")).toBe(
    "作って\n直して\n直して\n",
  );
});

test("グラフが投げたら、理由だけを出して 1 で終わる", async () => {
  await put("agent", `#!/bin/sh\necho "$1" >> log`);
  await put("dynast.ts", loop.replace("LIMIT", "1"));
  const { err, code } = await dynast(["run", "作って"]);
  expect(code).toBe(1);
  expect(err).toEndWith("\n直してもテストが通らない\n");
});

test.each([
  [["q"], "はい\n", 0],
  [["q"], "2\n", 1],
  [["q", "a", "b"], "a\n", 0],
  [["q", "a", "b"], "\n0\n3\nxxx\nb\n", 1],
])("ask %p に %p と答える", async (args, stdin, code) => {
  expect((await dynast(["ask", ...args], { stdin })).code).toBe(code);
});

test("標準入力が閉じていたら、聞き直さずに失敗する", async () => {
  const { err, code } = await dynast(["ask", "q"]);
  expect(code).toBe(1);
  expect(err).toContain("標準入力が閉じている");
});

test("同時に聞いても 1 つずつ答えられ、ほかの経過は質問の後に出る", async () => {
  await put(
    "dynast.ts",
    `import { ask, step } from "dynast";
export default async () => {
  const answers = Promise.all([ask("q1", ["a", "b"]), ask("q2", ["a", "b"])]);
  await step("ほかの手順", () => {});
  return (await answers).join();
}`,
  );
  const { out, err } = await dynast(["run", "x"], { stdin: "b\na\n" });
  expect(out).toBe("b,a\n");
  expect(err.match(/q1\n {2}1\) a\n {2}2\) b\n> /g)).toHaveLength(1);
});

test.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
  "%s で止めると、エージェントの子も止まる",
  async (signal) => {
    await put(
      "agent",
      `#!/bin/sh\nsleep 60 &\necho $! > child\necho $$ > parent\nwait`,
    );
    const child = start(["agent", "x"]);
    while (!existsSync(join(dir, "parent"))) await Bun.sleep(20);
    await Bun.sleep(50);
    child.kill(signal);
    expect(await child.exited).toBeGreaterThan(0);
    await Bun.sleep(200);
    for (const name of ["parent", "child"]) {
      const pid = Number(readFileSync(join(dir, name), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    }
  },
  10_000,
);

test("同時に動かした片方が失敗したら、残りも止まる", async () => {
  await put(
    "dynast.ts",
    `import { sh } from "dynast";
export default () => Promise.all([
  sh("echo $$ > pid; exec sleep 60"),
  (async () => { while (!(await sh("test -s pid")).ok); throw new Error("だめ"); })(),
]);`,
  );
  expect((await dynast(["run", "x"])).code).toBe(1);
  await Bun.sleep(200);
  const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
});
