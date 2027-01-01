import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { route } from "../src/graph/check.ts";
import { agent, ask, graph, sh } from "../src/index.ts";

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
    `import { agent, ask, decide, graph, sh, step } from "dynast";\n${body}`,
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
  for (const [, id, name] of diagram.matchAll(
    /(n\d+)(?:\(\[|\[\[|\[|\{\{|\{)"(.*?)"/g,
  ))
    names.set(id!, name!);
  for (const [, id, name] of diagram.matchAll(/subgraph (g\d+) \["(.*?)"\]/g))
    names.set(id!, `[${name}]`);
  let frame = "";
  const found: string[] = [];
  for (const row of diagram.split("\n")) {
    const opened = row.match(/^ {2}subgraph g\d+ \["(.*?)"\]/);
    if (opened) frame = `${opened[1]}: `;
    if (row === "  end") frame = "";
    const arrow = row.match(
      /^ +([ng]\d+)\S* .*?(?:(?:-- "(.*?)" )?-->|-\. "(.*?)" \.->).*?([ng]\d+)[^>]*$/,
    );
    if (arrow)
      found.push(
        `${frame}${names.get(arrow[1]!)} ${arrow[3] === undefined ? `-[${arrow[2] ?? ""}]->` : `-.[${arrow[3]}].->`} ${names.get(arrow[4]!)}`,
      );
  }
  return found.sort();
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

const retryGraph = (fallBack: string) => `
export default async function retry(request: string) {
  for (let i = 0; ; i++) {
    try { await agent("Work", request); break; }
    catch (e) { if (i === 2) { ${fallBack} break; } }
  }
  await sh("bun test");
}`;

test("a failure that the graph catches is a dotted arrow, and the steps after it are checked", async () => {
  const { arrows, err, code } = await check(
    retryGraph(`await agent("Fall back", request);`),
  );
  expect(arrows).toEqual(
    [
      "retry (default) -[]-> Work",
      "Work -[]-> bun test",
      "Work -.[fails].-> Work",
      "Work -.[fails (visit 3)].-> Fall back",
      "Fall back -[]-> bun test",
      "bun test -[ok: true / false]-> End",
    ].sort(),
  );
  expect({ err, code }).toEqual({ err: "No mistakes found.\n", code: 0 });

  const broken = await check(
    retryGraph(`(await agent("Fall back", request) as any).x.y;`),
  );
  expect(broken.code).toBe(1);
  expect(broken.err).toContain("TypeError");
});

test("failures are followed where allSettled, .catch, or a catch around a graph takes them, and not where they leave the graph", async () => {
  const { arrows, code } = await check(`
const inner = graph("Inner", async () => { await agent("X", ""); });
export async function settled() {
  const results = await Promise.allSettled([agent("A", ""), agent("B", "")]);
  if (results.some((result) => result.status === "rejected")) await agent("Repair", "");
}
export async function chained() {
  if ((await agent("C", "").catch(() => "none")) === "none") await agent("Other", "");
}
export async function around() {
  try { await inner(); } catch { await agent("Z", ""); }
}
export async function wrapped() {
  try { await agent("D", ""); } catch (error) { throw new Error("D could not do it", { cause: error }); }
}
export async function passed() {
  try { await Promise.all([agent("E", ""), agent("F", "")]); } catch (error) { throw error; }
}`);
  expect(code).toBe(0);
  expect(arrows).toEqual(
    [
      "settled -[]-> A",
      "settled -[]-> B",
      "A -[]-> End",
      "A -[]-> Repair",
      "A -.[fails].-> Repair",
      "B -[]-> End",
      "B -[]-> Repair",
      "B -.[fails].-> Repair",
      "Repair -[]-> End",
      "chained -[]-> C",
      "C -[]-> End",
      "C -.[fails].-> Other",
      "Other -[]-> End",
      "around -[]-> [Inner]",
      "[Inner] -[]-> End",
      "[Inner] -.[fails].-> Z",
      "Z -[]-> End",
      "Inner: Inner -[]-> X",
      "Inner: X -[]-> Return",
      "Inner: X -.[fails].-> Fails",
      "wrapped -[]-> D",
      "D -[]-> End",
      "D -.[fails].-> Stops: D could not do it",
      "passed -[]-> E",
      "passed -[]-> F",
      "E -[]-> End",
      "F -[]-> End",
    ].sort(),
  );
});

test("a failure that leaves the graph after steps ran ends at Fails, from those steps", async () => {
  const { arrows, code } = await check(`
export async function tell(r: string) {
  try { await agent("Work", r); } catch (error) { await step("Tell someone", async () => {}); throw error; }
  await sh("bun test");
}
const tidy = graph("Tidy", async () => {
  try { await agent("X", ""); } finally { await step("Clean", async () => {}); }
});
export async function tidied() { await tidy(); }`);
  expect(code).toBe(0);
  expect(arrows).toEqual(
    [
      "tell -[]-> Work",
      "Work -[]-> bun test",
      "Work -.[fails].-> Tell someone",
      "Tell someone -[]-> Fails",
      "bun test -[ok: true / false]-> End",
      "tidied -[]-> [Tidy]",
      "[Tidy] -[]-> End",
      "Tidy: Tidy -[]-> X",
      "Tidy: X -[]-> Clean",
      "Tidy: X -.[fails].-> Clean",
      "Tidy: Clean -[]-> Return",
      "Tidy: Clean -[]-> Fails",
    ].sort(),
  );
});

test("a graph with many catches is checked in a few seconds", async () => {
  const start = performance.now();
  const { code } = await check(`
export default async function many(r: string) {
  for (let i = 0; i < 12; i++) {
    try { await agent("Do " + i, r); await decide("Which " + i, "", ["x", "y", "z"]); }
    catch { await agent("Fix " + i, r); }
  }
}`);
  expect(code).toBe(0);
  expect(performance.now() - start).toBeLessThan(10_000);
}, 60_000);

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

test("check follows every choice of decide, and draws it as a diamond", async () => {
  const { arrows, out, code } = await check(`
export default async () => {
  while (true) {
    const next = await decide("Where next?", "", ["Fix", "Back to design", "Finish"]);
    if (next === "Finish") return;
    await agent(next, "");
  }
};`);
  expect(code).toBe(0);
  expect(out).toContain('{"Where next?"}');
  expect(arrows).toEqual(
    [
      "default (default) -[]-> Where next?",
      "Where next? -[Fix]-> Fix",
      "Where next? -[Back to design]-> Back to design",
      "Where next? -[Finish]-> End",
      "Fix -[]-> Where next?",
      "Back to design -[]-> Where next?",
    ].sort(),
  );
});

test.each([
  [`[]`, 'decide "Q" has no choices'],
  [`["A", "A"]`, 'decide "Q" has the choice "A" twice'],
])("decide with the choices %s is a mistake", async (choices, reason) => {
  const { err, code } = await check(
    `export default () => decide("Q", "", ${choices});`,
  );
  expect(code).toBe(1);
  expect(err).toContain(reason);
});

const commitGraph = `
export const commit = graph("Commit", async () => {
  if (!(await sh("git add -A")).ok) throw new Error("Nothing to add");
  return (await sh("git commit")).ok;
});`;

test("a graph inside another is one box, framed with its own steps, which do not mix with those outside", async () => {
  const { arrows, out, code } = await check(`${commitGraph}
export default async () => {
  await sh("git add -A");
  if (await commit()) await sh("git push");
};`);
  expect(code).toBe(0);
  expect(out).toContain('subgraph g0 ["Commit"]');
  expect(arrows).toEqual(
    [
      "default (default) -[]-> git add -A",
      "git add -A -[ok: true / false]-> [Commit]",
      "[Commit] -[true]-> git push",
      "git push -[ok: true / false]-> End",
      "commit -[]-> [Commit]",
      "[Commit] -[true / false]-> End",
      "[Commit] -[]-> Stops: Nothing to add",
      "Commit: Commit -[]-> git add -A",
      "Commit: git add -A -[ok: true]-> git commit",
      "Commit: git add -A -[ok: false]-> Stops: Nothing to add",
      "Commit: git commit -[ok: true / false]-> Return",
    ].sort(),
  );
});

test("view draws a graph inside another as a box, and its steps once in a chart of their own", async () => {
  await Bun.write(
    join(dir, "dynast.config.ts"),
    `import { graph, sh } from "dynast";
const part = graph("Part", async () => { await sh("inside"); });
export default async function whole() { await part(); await sh("after"); await part(); }`,
  );
  const { stdout, exitCode } = Bun.spawnSync([...program, "view"], {
    cwd: dir,
  });
  const out = stdout.toString();
  expect(exitCode).toBe(0);
  expect(out).toMatch(/║ +Part +║/);
  expect(out.match(/│ +inside +│/g)).toHaveLength(1);
  expect(out.match(/│ +Return +│/g)).toHaveLength(1);
  expect(out.indexOf("whole")).toBeLessThan(out.indexOf("inside"));
});

test("a graph inside another counts its 60 steps apart", async () => {
  const { err, code } = await check(`
const part = graph("Part", async () => {
  for (let i = 0; i < 10; i++) await sh("inside");
});
export default async () => {
  for (let i = 0; i < 10; i++) await part();
};`);
  expect({ err, code }).toEqual({ err: "No mistakes found.\n", code: 0 });
});

test("a frame starts at its graph's name, and shows what happens before the first step", async () => {
  const { arrows } = await check(`
const inner = graph("Inner", async () => { await sh("i"); });
const outer = graph("Outer", async (n: number) => {
  if (n === 0) throw new Error("zero");
  if (n === 1) return;
  await inner();
});
export default async () => { await outer(await step("n", () => 0, [0, 1, 2])); };`);
  expect(arrows).toEqual(
    [
      "default (default) -[]-> n",
      "n -[0 / 1 / 2]-> [Outer]",
      "[Outer] -[]-> Stops: zero",
      "[Outer] -[]-> End",
      "Outer: Outer -[]-> Stops: zero",
      "Outer: Outer -[]-> Return",
      "Outer -[]-> [Inner]",
      "[Inner] -[]-> Return",
      "Inner: Inner -[]-> i",
      "Inner: i -[ok: true / false]-> Return",
    ].sort(),
  );
});

test("a graph that calls itself is a box in its own frame, and check ends", async () => {
  const { arrows, err, code } = await check(`
const revise = graph("Revise", async () => {
  await agent("work", "");
  if ((await ask("OK?", ["Again", "Done"])) === "Again") await revise();
});
export default revise;`);
  expect({ err, code }).toEqual({ err: "No mistakes found.\n", code: 0 });
  expect(arrows).toContain("Revise: OK? -[Again]-> Revise");
  expect(arrows).toContain("Revise: Revise -[]-> Return");
});

test("graphs that a program could keep calling each other are a note", async () => {
  const { err, code } = await check(`
const ping = graph("Ping", async () => { if (!(await sh("test")).ok) await pong(); });
const pong = graph("Pong", async () => { await agent("fix it", ""); await ping(); });
export default ping;`);
  expect(code).toBe(0);
  expect(err).toContain("A path may never end: ");
});

test("a loop that a person can leave from inside a graph is not reported", async () => {
  const { err, code } = await check(`
const review = graph("Review", () => ask("OK?", ["Again", "Done"]));
export default async () => { while ((await review()) === "Again") await agent("work", ""); };`);
  expect({ err, code }).toEqual({ err: "No mistakes found.\n", code: 0 });
});

test("the route leaves loops and recursion whose question is inside a graph", async () => {
  const review = graph("Review", () => ask("OK?", ["Again", "Done"]));
  const revise = graph("Revise", async () => {
    await agent("work", "");
    if ((await ask("OK?", ["Again", "Done"])) === "Again") await revise();
    await sh("ship");
  });
  expect(
    await route(async () => {
      while ((await review()) === "Again") await agent("work", "");
      while ((await review()) === "Again") await agent("polish", "");
      await sh("ship");
    }),
  ).toEqual(["Review", "work", "polish", "ship"]);
  expect(await route(revise)).toEqual(["work", "OK?", "Revise", "ship"]);
});

test("a graph keeps the parameters of its function, which check fills in", async () => {
  const { arrows, code } = await check(`
export const say = graph("Say", async (words: string, times = 1) => {
  await step("speak", () => words.repeat(times));
  return words;
});`);
  expect(code).toBe(0);
  expect(arrows).toContain("Say: speak -[]-> Return");
});

test("a graph without a name is a mistake", async () => {
  const { err, code } = await check(
    `export default graph("", async () => {});`,
  );
  expect(code).toBe(1);
  expect(err).toContain("Give graph a name first");
});

test("the route of a graph shows a graph inside it as one step, and an exported one by its steps", async () => {
  const part = graph("Part", async () => {
    await sh("inside");
  });
  expect(
    await route(async () => {
      await part();
      await sh("after");
    }),
  ).toEqual(["Part", "after"]);
  expect(await route(part)).toEqual(["inside"]);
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
  for (const part of [
    "step",
    "agent",
    "decide",
    "sh",
    "ask",
    "graph",
    "acp",
    "decisionModel",
  ])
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
