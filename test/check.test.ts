import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { route } from "../src/check.ts";
import { agent, ask } from "../src/index.ts";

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
    join(dir, "dynast.config.ts"),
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
  for (const [, id, name] of diagram.matchAll(/(n\d+)(?:\(\[|\[|\{\{)"(.*?)"/g))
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

test("the chart shows entries, loops, retry limits, and ends", async () => {
  const { arrows, err, code } = await check(`
export default async function fix(request: string) { await agent("work", request); await pass(); }
export async function review(pr: string) {
  await pass();
  if (await ask("Push?", ["Yes", "No"]) === "Yes") await sh("git push");
}
async function pass() {
  for (let i = 0; ; i++) {
    if ((await sh("bun test")).ok) return;
    if (i === 3) throw new Error("gave up");
    await agent("fix it", "");
  }
}`);
  expect(arrows).toEqual(
    [
      "fix (default) -[]-> work",
      "work -[]-> bun test",
      "review -[]-> bun test",
      "bun test -[ok: true]-> End",
      "bun test -[ok: true]-> Push?",
      "bun test -[ok: false]-> fix it",
      "bun test -[ok: false (visit 4)]-> Stops: gave up",
      "fix it -[]-> bun test",
      "Push? -[Yes]-> git push",
      "Push? -[No]-> End",
      "git push -[ok: true / false]-> End",
    ].sort(),
  );
  expect({ err, code }).toEqual({ err: "No mistakes found.\n", code: 0 });
});

test("parallel steps fork and join", async () => {
  const { arrows } = await check(`
export default async () => {
  await agent("before", "");
  await Promise.all([agent("left", ""), agent("right", "")]);
  await agent("after", "");
};`);
  expect(arrows).toEqual(
    [
      "default (default) -[]-> before",
      "before -[]-> left",
      "before -[]-> right",
      "left -[]-> after",
      "right -[]-> after",
      "after -[]-> End",
    ].sort(),
  );
});

test("examples passed to step lead down each branch", async () => {
  const { arrows } = await check(`
export default async () => {
  const size = await step("measure", () => 1, [1, 100]);
  if (size > 10) await agent("split", "");
};`);
  expect(arrows).toContain("measure -[100]-> split");
  expect(arrows).toContain("measure -[1]-> End");
});

test("step bodies do not run, and graph output stays out of the chart", async () => {
  const { out, code } = await check(`
export default async () => {
  console.log("leaked");
  await sh("touch made");
  await step("write", () => Bun.write("made", ""));
};`);
  expect(code).toBe(0);
  expect(out).not.toContain("leaked");
  expect(existsSync(join(dir, "made"))).toBe(false);
});

test.each([
  [
    "crashes down a branch",
    `export default async () => { if (!(await sh("a")).ok) (undefined as any).x(); }`,
    "TypeError",
  ],
  [
    "never ends",
    `export default async () => { while (true) await sh("a"); }`,
    "No path reaches the end",
  ],
  [
    "waits outside step",
    `export default async () => { await sh("a"); await Bun.sleep(5); }`,
    'Waits for something outside step after "a"',
  ],
  [
    "depends on the time",
    `export default async () => { if (new Date().getFullYear() > 2030) await sh("a"); }`,
    "change with the time or random numbers",
  ],
  [
    "depends on random numbers",
    `export default async () => { await sh(Math.random() > 0.5 ? "a" : "b"); }`,
    "change with the time or random numbers",
  ],
  ["exports nothing", `export const x = 1;`, "No graphs are exported"],
])("a graph that %s exits 1", async (_, body, reason) => {
  const { err, code } = await check(body);
  expect(err).toContain(reason);
  expect(code).toBe(1);
});

test("a loop that a program could keep going is a note", async () => {
  const { err, code } = await check(
    `export default async () => { while (!(await sh("test")).ok) await agent("fix it", ""); }`,
  );
  expect(code).toBe(0);
  expect(err).toContain(
    "note: default (default): A path may never end: fix it → test (ok: false) → …\n",
  );
});

test("a loop that a person can leave is not reported", async () => {
  const { err, code } = await check(
    `export default async () => { while (await ask("Good?", ["Yes", "No"]) !== "Yes") await agent("fix it", ""); }`,
  );
  expect({ err, code }).toEqual({ err: "No mistakes found.\n", code: 0 });
});

test("the route leaves a loop whose first answer goes round again", async () => {
  const steps = await route(async () => {
    while ((await ask("Good?", ["Revise", "Approve"])) === "Revise")
      await agent("revise", "");
    await agent("work", "");
  });
  expect(steps).toEqual(["Good?", "revise", "work"]);
});

test("a step without await is a note", async () => {
  const { err, code } = await check(`export default async () => { sh("a"); }`);
  expect(code).toBe(0);
  expect(err).toContain('Ends without waiting for "a"');
});

test("characters that would break the chart are escaped", async () => {
  const { out } = await check(
    `export default async () => { await sh('echo "[<a>]"\\nls'); }`,
  );
  expect(out).toContain(`["echo #34;[#60;a#62;]#34;<br/>ls"]`);
});

test("files can be named", async () => {
  await Bun.write(
    join(dir, "other.ts"),
    `import { sh } from "dynast"; export async function other() { await sh("b"); }`,
  );
  const { arrows, code } = await check(
    `export default async () => { await sh("a"); }`,
    ["other.ts"],
  );
  expect(code).toBe(0);
  expect(arrows).toEqual(["b -[ok: true / false]-> End", "other -[]-> b"]);
});

test("a question to a person is a hexagon, and other steps are boxes", async () => {
  const { out } = await check(`
export default async () => {
  const wish = await ask("What next?", [], "Write it");
  await agent("Do it", wish);
};`);
  expect(out).toContain('{{"What next?"}}');
  expect(out).toContain('["Do it"]');
});

test("an answer in fields is an object with empty texts, so code that uses it is followed", async () => {
  const { arrows, code } = await check(`
export default async () => {
  const { title } = await agent("Write", "", { fields: { title: "One line" } });
  if (title.trim() === "") await sh("empty");
};`);
  expect(code).toBe(0);
  expect(arrows).toContain("Write -[]-> empty");
});

test("a missing file exits 1", async () => {
  const { err, code } = await check("", ["none.ts"]);
  expect(code).toBe(1);
  expect(err).toContain("none.ts does not exist");
});

function dynast(...args: string[]) {
  const { stdout, stderr, exitCode } = Bun.spawnSync([...program, ...args], {
    cwd: dir,
  });
  return { out: stdout.toString(), err: stderr.toString(), code: exitCode };
}

const skillNames = [
  "dynast",
  "graph-engineering",
  "dynast-workflows",
  "dynast-reference",
];

test("every example graph in the skills passes check without notes", async () => {
  let examples = 0;
  for (const name of skillNames) {
    for (const [, example] of dynast("skill", name).out.matchAll(
      /```ts\n(import .*? from "dynast";.*?)```/gs,
    )) {
      examples++;
      await Bun.write(join(dir, "example.ts"), example!);
      const { err, code } = await check("", ["example.ts"]);
      expect({ name, err, code }).toEqual({
        name,
        err: "No mistakes found.\n",
        code: 0,
      });
    }
  }
  expect(examples).toBe(3);
});

test("the help leads to every skill", () => {
  expect(dynast("help").out).toContain("`dynast skill`");
  const main = dynast("skill").out;
  const list = dynast("help", "skill").out;
  for (const name of skillNames) {
    expect(dynast("skill", name).out).toStartWith(
      `---\nname: ${name}\ndescription: `,
    );
    expect(list).toContain(`  ${name} `);
    if (name !== "dynast") expect(main).toContain(`\`${name}\``);
  }
  const unknown = dynast("skill", "nope");
  expect(unknown.err).toContain("graph-engineering");
  expect(unknown.code).toBe(1);
});

test("--help explains a command instead of running it", async () => {
  await Bun.write(
    join(dir, "dynast.config.ts"),
    `export default function graph() { return "the graph ran"; }`,
  );
  for (const command of [
    "chat",
    "run",
    "check",
    "view",
    "once",
    "ask",
    "skill",
  ]) {
    const { out, code } = dynast(command, "--help");
    expect(out).toStartWith("dynast ");
    expect(out).toContain(`dynast ${command} `);
    expect(out).toBe(dynast("help", command).out);
    expect(code).toBe(0);
  }
  expect(dynast("help", "nope").code).toBe(1);
});

test("the overview leaves out ask and the old name of once, which still have help", () => {
  const { out } = dynast("help");
  expect(out).toContain("dynast chat ");
  expect(out).toContain("dynast once ");
  expect(out).not.toContain("dynast ask ");
  expect(out).not.toContain("dynast agent ");
  expect(dynast("help", "ask").out).toStartWith("dynast ask ");
  expect(dynast("help", "agent").out).toBe(dynast("help", "once").out);
});

test("the reference lists every part", () => {
  const { out } = dynast("skill", "dynast-reference");
  for (const part of ["step", "agent", "sh", "ask", "acp"])
    expect(out).toMatch(new RegExp(`export (async )?function ${part}\\b`));
  expect(out).not.toContain("function cli");
});

test("the chart follows an answer that a person writes", async () => {
  const { arrows, code } = await check(`
export default async function propose() {
  while (true) {
    const answer = await ask("Good?", ["Approve", "Stop"], "Write what to change");
    if (answer === "Approve") return;
    if (answer === "Stop") throw new Error("stopped");
    await agent("Revise", answer);
  }
}`);
  expect(code).toBe(0);
  expect(arrows).toEqual(
    [
      "propose (default) -[]-> Good?",
      "Good? -[Approve]-> End",
      "Good? -[Stop]-> Stops: stopped",
      "Good? -[Write what to change]-> Revise",
      "Revise -[]-> Good?",
    ].sort(),
  );
});

test("view draws the same chart as text, and reports the same mistakes", async () => {
  await Bun.write(
    join(dir, "dynast.config.ts"),
    `import { ask, sh } from "dynast";
export default async function release() {
  if ((await ask('Push "main"?', ["Yes", "No"])) === "Yes") await sh("git push");
}
export async function stuck() { while (true) await sh("true"); }`,
  );
  const { stdout, stderr, exitCode } = Bun.spawnSync([...program, "view"], {
    cwd: dir,
  });
  const out = stdout.toString();
  expect(out).not.toContain("flowchart");
  for (const box of ["release", "git push", "End"])
    expect(out).toMatch(new RegExp(`│ +${RegExp.escape(box)} +│`));
  expect(out).toMatch(/< +Push "main"\? +>/);
  expect(stderr.toString()).toContain("error: ");
  expect(exitCode).toBe(1);
});
