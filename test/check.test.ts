import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = process.env.DYNAST_BIN;
const program = bin
  ? [bin]
  : [process.execPath, join(import.meta.dir, "../src/main.ts")];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dynast-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function check(body: string, args: string[] = []) {
  await Bun.write(
    join(dir, "dynast.ts"),
    `import { agent, ask, sh, step } from "dynast";\n${body}`,
  );
  const { stdout, stderr, exitCode } = Bun.spawnSync(
    [...program, "check", ...args],
    { cwd: dir },
  );
  return {
    arrows: arrows(stdout.toString()),
    out: stdout.toString(),
    err: stderr.toString(),
    code: exitCode,
  };
}

function arrows(diagram: string) {
  const names = new Map<string, string>();
  for (const [, id, name] of diagram.matchAll(/(n\d+)(?:\(\[|\[)"(.*?)"/g))
    names.set(id!, name!);
  return [
    ...diagram.matchAll(
      /^ {2}(n\d+)\S* .*?(?:-- "(.*?)" )?-->.*?(n\d+)[^>]*$/gm,
    ),
  ]
    .map(
      ([, from, answer, to]) =>
        `${names.get(from!)} -[${answer ?? ""}]-> ${names.get(to!)}`,
    )
    .sort();
}

test("入口、ループ、回数の上限、終わりが図に出る", async () => {
  const { arrows, err, code } = await check(`
export default async function fix(request: string) { await agent("やる", request); await pass(); }
export async function review(pr: string) {
  await pass();
  if (await ask("push？", ["はい", "いいえ"]) === "はい") await sh("git push");
}
async function pass() {
  for (let i = 0; ; i++) {
    if ((await sh("bun test")).ok) return;
    if (i === 3) throw new Error("だめ");
    await agent("直す", "");
  }
}`);
  expect(arrows).toEqual(
    [
      "fix (既定) -[]-> やる",
      "やる -[]-> bun test",
      "review -[]-> bun test",
      "bun test -[ok: true]-> 終わり",
      "bun test -[ok: true]-> push？",
      "bun test -[ok: false]-> 直す",
      "bun test -[ok: false (4 回目)]-> 止まる: だめ",
      "直す -[]-> bun test",
      "push？ -[はい]-> git push",
      "push？ -[いいえ]-> 終わり",
      "git push -[ok: true / false]-> 終わり",
    ].sort(),
  );
  expect({ err, code }).toEqual({ err: "", code: 0 });
});

test("同時に進む手順は、分かれてから合流する", async () => {
  const { arrows } = await check(`
export default async () => {
  await agent("前", "");
  await Promise.all([agent("左", ""), agent("右", "")]);
  await agent("後", "");
};`);
  expect(arrows).toEqual(
    [
      "default (既定) -[]-> 前",
      "前 -[]-> 左",
      "前 -[]-> 右",
      "左 -[]-> 後",
      "右 -[]-> 後",
      "後 -[]-> 終わり",
    ].sort(),
  );
});

test("step に渡した例で分かれ道をたどる", async () => {
  const { arrows } = await check(`
export default async () => {
  const size = await step("測る", () => 1, [1, 100]);
  if (size > 10) await agent("分ける", "");
};`);
  expect(arrows).toContain("測る -[100]-> 分ける");
  expect(arrows).toContain("測る -[1]-> 終わり");
});

test("step の中身は動かさず、グラフの出力も図に混ぜない", async () => {
  const { out, code } = await check(`
export default async () => {
  console.log("混ざる");
  await sh("touch made");
  await step("書く", () => Bun.write("made", ""));
};`);
  expect(code).toBe(0);
  expect(out).not.toContain("混ざる");
  expect(existsSync(join(dir, "made"))).toBe(false);
});

test.each([
  [
    "分かれ道の先で落ちる",
    `export default async () => { if (!(await sh("a")).ok) (undefined as any).x(); }`,
    "TypeError",
  ],
  [
    "終わらない",
    `export default async () => { while (true) await sh("a"); }`,
    "終わりに着く道がない",
  ],
  [
    "step の外で待つ",
    `export default async () => { await sh("a"); await Bun.sleep(5); }`,
    "「a」の後で、step の外の何かを待っている",
  ],
  [
    "時刻で変わる",
    `export default async () => { if (new Date().getFullYear() > 2030) await sh("a"); }`,
    "時刻や乱数で手順が変わる",
  ],
  [
    "乱数で変わる",
    `export default async () => { await sh(Math.random() > 0.5 ? "a" : "b"); }`,
    "時刻や乱数で手順が変わる",
  ],
  ["グラフがない", `export const x = 1;`, "グラフが 1 つもない"],
])("%s グラフは 1 で終わる", async (_, body, reason) => {
  const { err, code } = await check(body);
  expect(err).toContain(reason);
  expect(code).toBe(1);
});

test("答えによって終わらないループは注意だけにする", async () => {
  const { err, code } = await check(
    `export default async () => { while (await ask("よい？", ["はい", "いいえ"]) !== "はい") await agent("直す", ""); }`,
  );
  expect(code).toBe(0);
  expect(err).toBe(
    "注意: default (既定): 終わらない道がある: よい？ (いいえ) → 直す → …\n",
  );
});

test("await を忘れた手順を注意する", async () => {
  const { err, code } = await check(`export default async () => { sh("a"); }`);
  expect(code).toBe(0);
  expect(err).toContain("「a」の結果を待たずに終わる");
});

test("図を壊す文字を逃がす", async () => {
  const { out } = await check(
    `export default async () => { await sh('echo "[<a>]"\\nls'); }`,
  );
  expect(out).toContain(`["echo #34;[#60;a#62;]#34;<br/>ls"]`);
});

test("ファイルを名指しできる", async () => {
  await Bun.write(
    join(dir, "other.ts"),
    `import { sh } from "dynast"; export async function other() { await sh("b"); }`,
  );
  const { arrows, code } = await check(
    `export default async () => { await sh("a"); }`,
    ["other.ts"],
  );
  expect(code).toBe(0);
  expect(arrows).toEqual(["b -[ok: true / false]-> 終わり", "other -[]-> b"]);
});

test("ないファイルを名指しされたら 1 で終わる", async () => {
  const { err, code } = await check("", ["none.ts"]);
  expect(code).toBe(1);
  expect(err).toContain("none.ts がない");
});
