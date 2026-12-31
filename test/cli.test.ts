import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const bin = process.env.DYNAST_BIN;
const program = bin
  ? [bin]
  : [process.execPath, join(import.meta.dir, "../src/main.ts")];

const stub = `${process.execPath} ${join(import.meta.dir, "acp-stub.ts")}`;
let dir: string;
const scripted = () => `${stub} ${join(dir, "agent")}`;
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
  options: { cwd?: string; stdin?: string; agent?: string; path?: string } = {},
) {
  return Bun.spawn([...program, ...args], {
    cwd: options.cwd ?? dir,
    env: {
      ...process.env,
      DYNAST_AGENT: options.agent ?? scripted(),
      XDG_STATE_HOME: join(dir, "state"),
      PATH: options.path ?? process.env.PATH,
    },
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
  [["Fix the naïve login ✓"], "fix:Fix the naïve login ✓\n"],
  [["fix", "a"], "fix:a\n"],
  [["default", "review"], "fix:review\n"],
  [["review", "12"], "review:12:normal\n"],
  [["review", "12", "deep"], "review:12:deep\n"],
])("run %p picks a graph", async (words, out) => {
  await put("dynast.config.ts", graphs);
  expect(await dynast(["run", ...words])).toEqual({ out, err: "", code: 0 });
});

test("a mistyped name lists the graphs and stops", async () => {
  await put("dynast.config.ts", graphs);
  const { out, err, code } = await dynast(["run", "reveiw", "12"]);
  expect({ out, code }).toEqual({ out: "", code: 1 });
  expect(err).toContain("fix (default)");
  expect(err).toContain("review");
  expect(err).not.toContain("notGraph");
});

test("without a default graph, a request lists the graphs", async () => {
  await put("dynast.config.ts", `export function review() {}`);
  const { err, code } = await dynast(["run", "fix"]);
  expect(code).toBe(1);
  expect(err).toContain("review");
});

test("the graph file is found upward and runs in its own directory", async () => {
  await put("dynast.config.ts", graphs);
  mkdirSync(join(dir, "a/b"), { recursive: true });
  expect((await dynast(["run", "where"], { cwd: join(dir, "a/b") })).out).toBe(
    `${dir}\n`,
  );
});

test("an installed package named dynast does not replace the parts", async () => {
  await put(
    "node_modules/dynast/index.js",
    `export const sh = () => { throw new Error("wrong package") }`,
  );
  await put(
    "node_modules/dynast/package.json",
    `{"name":"dynast","main":"index.js"}`,
  );
  await put(
    "dynast.config.ts",
    `import { sh } from "dynast"; export default async () => (await sh("echo right")).out`,
  );
  expect((await dynast(["run", "x"])).out).toBe("right\n");
});

test("without a graph file, it says so and asks an agent", async () => {
  await put("agent", `#!/bin/sh\necho "answer:$1"`);
  const { out, err, code } = await dynast(["run", "fix"]);
  expect({ out, code }).toEqual({ out: "answer:fix\n", code: 0 });
  expect(err).toContain("No dynast.config.ts found");
});

test("a failing agent exits 1 with the tail of its output", async () => {
  await put("agent", `#!/bin/sh\necho sign in first\nexit 3`);
  const { out, err, code } = await dynast(["once", "x"]);
  expect({ out, code }).toEqual({ out: "", code: 1 });
  expect(err).toContain("sign in first");
});

test("a missing agent command exits 1", async () => {
  const { err, code } = await dynast(["once", "x"], {
    agent: join(dir, "agent"),
  });
  expect(code).toBe(1);
  expect(err).toContain(join(dir, "agent"));
});

test("sh does not throw on failure and collects both outputs in order", async () => {
  await put(
    "dynast.config.ts",
    `import { sh } from "dynast"; export default async () => JSON.stringify(await sh("echo a; echo b >&2; echo c; exit 2"))`,
  );
  const { out, code } = await dynast(["run", "x"]);
  expect(JSON.parse(out)).toEqual({ ok: false, out: "a\nb\nc" });
  expect(code).toBe(0);
});

const loop = `
import { agent, sh } from "dynast";
export default async function fix(request: string) {
  await agent("work", request);
  for (let i = 0; ; i++) {
    const test = await sh("test $(wc -l < log) -ge 3");
    if (test.ok) return;
    if (i === LIMIT) throw new Error("tests still fail");
    await agent("fix the tests", "fix");
  }
}`;

test("the agent fixes until the tests pass", async () => {
  await put("agent", `#!/bin/sh\necho "$1" >> log`);
  await put("dynast.config.ts", loop.replace("LIMIT", "3"));
  expect((await dynast(["run", "build"])).code).toBe(0);
  expect(readFileSync(join(dir, "log"), "utf8")).toBe("build\nfix\nfix\n");
});

test("a graph that throws exits 1 with only the reason", async () => {
  await put("agent", `#!/bin/sh\necho "$1" >> log`);
  await put("dynast.config.ts", loop.replace("LIMIT", "1"));
  const { err, code } = await dynast(["run", "build"]);
  expect(code).toBe(1);
  expect(err).toEndWith("\ntests still fail\n");
});

test.each([
  [["q"], "Yes\n", 0],
  [["q"], "2\n", 1],
  [["q", "a", "b"], "a\n", 0],
  [["q", "a", "b"], "\n0\n3\nxxx\nb\n", 1],
  [["q", "Yes", "No"], "no\n", 1],
])("ask %p answered with %p", async (args, stdin, code) => {
  expect((await dynast(["ask", ...args], { stdin })).code).toBe(code);
});

test("an answer that is not a choice is explained", async () => {
  const { err } = await dynast(["ask", "q", "a", "b"], { stdin: "x\nb\n" });
  expect(err).toContain("Type a number from 1 to 2, or one of the answers.");
});

test("closed stdin fails instead of asking again", async () => {
  const { err, code } = await dynast(["ask", "q"]);
  expect(code).toBe(1);
  expect(err).toContain("stdin is closed");
});

test("parallel questions come one at a time, and other progress waits", async () => {
  await put(
    "dynast.config.ts",
    `import { ask, step } from "dynast";
export default async () => {
  const answers = Promise.all([ask("q1", ["a", "b"]), ask("q2", ["a", "b"])]);
  await step("another step", () => {});
  return (await answers).join();
}`,
  );
  const { out, err } = await dynast(["run", "x"], { stdin: "b\na\n" });
  expect(out).toBe("b,a\n");
  expect(err.match(/q1\n {2}1\) a\n {2}2\) b\n> /g)).toHaveLength(1);
});

async function inTerminal(
  args: string[],
  keys?: string | [prompt: string, keys: string][],
  prompt = "Enter to choose",
  agent = scripted(),
) {
  let screen = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([...program, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      DYNAST_AGENT: agent,
      XDG_STATE_HOME: join(dir, "state"),
    },
    terminal: {
      cols: 80,
      rows: 24,
      data(_, bytes) {
        screen += decoder.decode(bytes, { stream: true });
      },
    },
  });
  const presses =
    typeof keys === "string" ? [[prompt, keys] as const] : (keys ?? []);
  let seen = 0;
  for (const [awaited, pressed] of presses) {
    let at: number;
    while ((at = Bun.stripANSI(screen).indexOf(awaited, seen)) < 0)
      await Bun.sleep(10);
    seen = at + awaited.length;
    child.terminal?.write(pressed);
  }
  const code = await child.exited;
  return {
    raw: screen,
    screen: Bun.stripANSI(screen),
    left: leftOnScreen(screen),
    statuses: statusesIn(screen),
    code,
  };
}

function leftOnScreen(output: string): string {
  const lines: string[] = [""];
  let row = 0;
  let column = 0;
  const visible = output.replaceAll("\x1b", "␛").replaceAll("\x07", "␇");
  const parts = /␛\][^␇␛]*(?:␇|␛\\)|␛\[([?\d;]*)([A-Za-z])|␇|\r|\n|[^␛␇\r\n]+/g;
  for (const [part, count, action] of visible.matchAll(parts)) {
    const line = lines[row] ?? "";
    if (part === "\r") column = 0;
    else if (part === "\n") lines[++row] ??= "";
    else if (action === "A") row = Math.max(row - Number(count || 1), 0);
    else if (action === "B") row += Number(count || 1);
    else if (action === "K") lines[row] = "";
    else if (action === "J") {
      lines.length = row + 1;
      lines[row] = line.slice(0, column);
    } else if (action === undefined && !/^[␛␇]/.test(part)) {
      const end = column + part.length;
      lines[row] =
        line.slice(0, column).padEnd(column) + part + line.slice(end);
      column = end;
    }
  }
  return lines.join("\n").trimEnd();
}

function sessionFolders(project = dir): string[] {
  const root = join(dir, "state/dynast", project);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .sort()
    .map((name) => join(root, name));
}

function readLog(file = "output.log"): string {
  const [session = ""] = sessionFolders();
  return readFileSync(join(session, file), "utf8");
}

type LogEvent = Record<string, unknown> & { event: string };

function readEvents(session = sessionFolders()[0] ?? ""): LogEvent[] {
  return readFileSync(join(session, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

const withoutTimes = (text: string) =>
  text
    .replace(/\d+\.\ds/g, "TIME")
    .replace(/^Log: .*\n(?:.*\.log\n)?/, "LOG\n");

/** Reads the OSC 7501 reports, as "state", "state/kind", or either followed by ": message". */
function statusesIn(output: string): string[] {
  return output
    .split("\x1b]7501;")
    .slice(1)
    .filter((report) => !report.startsWith("?")) // A query for support, not a report
    .map((report) => {
      const [body = ""] = report.split("\x1b\\");
      const { state, app, kind, msg } = Object.fromEntries(
        body.split(":").map((pair) => pair.split(/=(.*)/s)),
      );
      expect(app).toBe("dynast");
      const text = msg && Buffer.from(msg, "base64").toString();
      return `${state}${kind ? `/${kind}` : ""}${text ? `: ${text}` : ""}`;
    });
}

test.each([
  ["\r", "a"],
  ["\x1b[B\x1b[B\r", "c"],
  ["jjk\r", "b"],
  ["\x1b[A\r", "c"],
  ["3\r", "c"],
])("in a terminal, keys %p choose %p", async (keys, answer) => {
  await put(
    "dynast.config.ts",
    `import { ask } from "dynast";
export default async () => "chose " + (await ask("q", ["a", "b", "c"]));`,
  );
  const { screen, code } = await inTerminal(["run", "x"], keys);
  expect(code).toBe(0);
  expect(screen).toContain(`chose ${answer}`);
});

const askWithField = `import { ask } from "dynast";
export default async () => "got <" + (await ask("q", ["Approve", "Stop"], "Write what to change")) + ">";`;

test.each([
  ["a choice is still chosen", "\r", "Approve"],
  ["text with letters and digits that move elsewhere", "3jk 12\r", "jk 12"],
  ["wide text, corrected", "3直しすて\x7f\x7fて👍\r", "直して👍"],
  ["an empty field is not an answer", "3\r  \rx\r", "x"],
  ["text survives a look at the choices", "3ab\x1b[A\x1b[Bc\r", "abc"],
  ["pasted lines", "3\x1b[200~one\r\ntwo\x1b[201~\r", "one two"],
  ["text longer than the line", `3${"long ".repeat(30)}end\r`, "long end"],
])("in a terminal, a field takes text: %s", async (_, keys, answer) => {
  await put("dynast.config.ts", askWithField);
  const { screen, code } = await inTerminal(["run", "x"], keys);
  expect(code).toBe(0);
  expect(screen).toContain("3) Write what to change");
  const [, got] = screen.replace(/\r\n/g, "").match(/got <(.*)>/) ?? [];
  expect(got?.replace(/(long )+/, "long ")).toBe(answer);
});

test.each([
  ["2\n", "Stop"],
  ["approve\n", "Approve"],
  ["\n  もっと短く \n", "もっと短く"],
])("without a terminal, a field takes the line %p", async (stdin, answer) => {
  await put("dynast.config.ts", askWithField);
  const { out, err } = await dynast(["run", "x"], { stdin });
  expect(out).toBe(`got <${answer}>\n`);
  expect(err).toContain("Or type: Write what to change");
});

test("a question can take only text", async () => {
  await put(
    "dynast.config.ts",
    `import { ask } from "dynast";
export default async () => "got " + (await ask("q", [], "Write it"));`,
  );
  const { screen } = await inTerminal(["run", "x"], "1 thing\r");
  expect(screen).toContain("got 1 thing");
});

test.each(["", "a"])(
  "in a terminal, a long wide answer stays on one line after %p",
  async (start) => {
    const { screen } = await inTerminal(
      ["ask", "q", "yes", start + "長い".repeat(40)],
      "\r",
    );
    const row = screen.split(/[\r\n]+/).find((line) => line.includes("2) "));
    expect(row).toEndWith("…");
    expect(Bun.stringWidth(row ?? "")).toBeLessThanOrEqual(80);
  },
);

test("in a terminal, Ctrl-C stops a question", async () => {
  const { code, statuses } = await inTerminal(["ask", "q"], "\x03");
  expect(code).toBe(130);
  expect(statuses.at(-1)).toBe("idle");
});

test("a terminal is told when a graph works, waits for a person, and is done", async () => {
  await put(
    "dynast.config.ts",
    `import { ask, step } from "dynast";
export default async () => {
  await step("直す\\n\\x1b[1mnow\\x07", () => {});
  await ask("Push?", ["Yes", "No"]);
  await step("push", () => {});
};`,
  );
  expect((await inTerminal(["run", "x"], "\r")).statuses).toEqual([
    "working: 直す now",
    "blocked/question: Push?",
    "working: 直す now",
    "working: push",
    "done",
  ]);
});

test("a terminal is told when a graph fails", async () => {
  await put(
    "dynast.config.ts",
    `import { step } from "dynast";
export default () => step("a", () => { throw new Error("no"); });`,
  );
  expect((await inTerminal(["run", "x"])).statuses).toEqual([
    "working: a",
    "error",
  ]);
});

test("a declined question is done, not failed", async () => {
  const { code, statuses } = await inTerminal(["ask", "q"], "2\r");
  expect(code).toBe(1);
  expect(statuses.at(-1)).toBe("done");
});

test("nothing is reported for a command that runs no step", async () => {
  expect((await inTerminal(["run", "a", "b"])).statuses).toEqual([]);
});

const BOX = "Meta+Enter to send";
const SEND = "\x1b\r";
const leaveAfter = (shown: string): [string, string][] => [
  [shown, ""],
  [BOX, "\x03\x03"],
];

test("in a terminal, run without a request writes one over several lines", async () => {
  await put("dynast.config.ts", graphs);
  const { screen, code, statuses } = await inTerminal(
    ["run"],
    [[BOX, "line one\rline two\x1b\r"], ...leaveAfter("fix:line one")],
  );
  expect(code).toBe(0);
  expect(screen).toContain("? Request for fix (default)");
  expect(screen).toContain("fix:line one\r\nline two");
  expect(statuses).toEqual([
    "blocked/question: Write a request",
    "done",
    "blocked/question: Write a request",
    "idle",
  ]);
});

test("after a graph, a new box opens for the same graph, and the next request runs", async () => {
  await put("dynast.config.ts", graphs);
  const { screen, code } = await inTerminal(
    ["run"],
    [
      [BOX, "\t12\x1b\r"],
      ["review:12:normal", ""],
      [BOX, `13${SEND}`],
      ...leaveAfter("review:13"),
    ],
  );
  expect(code).toBe(0);
  expect(screen).toContain("review:13:normal");
});

test("a run started with a request still ends after the graph", async () => {
  await put("dynast.config.ts", graphs);
  const { screen, code } = await inTerminal(["run", "x"]);
  expect(code).toBe(0);
  expect(screen).toContain("fix:x");
  expect(screen).not.toContain(BOX);
});

test("a question after the composer still takes keys", async () => {
  await put(
    "dynast.config.ts",
    `import { ask } from "dynast";
export default async (r) => r + ":" + (await ask("q", ["a", "b"]));`,
  );
  const { screen, code } = await inTerminal(
    ["run"],
    [[BOX, "hi\x1b\r"], ["Enter to choose", "\x1b[B\r"], ...leaveAfter("hi:b")],
  );
  expect(code).toBe(0);
  expect(screen).toContain("hi:b");
});

test("after the composer, a graph has the real clock, and when it fails the reason stays above a new box", async () => {
  await put(
    "dynast.config.ts",
    `import { step } from "dynast";
export default async function fix() { await step("a", () => {}); throw new Error("gave up in " + new Date().getFullYear()); }
export async function review() { await step("b", () => {}); await step("c", () => {}); }`,
  );
  const { screen, left, code, statuses } = await inTerminal(
    ["run"],
    [[BOX, "hi\x1b\r"], ...leaveAfter("gave up in")],
  );
  expect(code).toBe(0);
  expect(left).toContain(`gave up in ${new Date().getFullYear()}`);
  expect(screen.split("gave up in")[1]).toContain(BOX);
  expect(statuses).toContain("error");
});

test.each([
  ["sending", [[BOX, "hi\x1b\r"], ...leaveAfter("fix:hi")]],
  ["quitting", [[BOX, "\x03\x03"]]],
] as [string, [string, string][]][])(
  "leaving the composer by %s keeps what was on screen before it",
  async (_, keys) => {
    await put("dynast.config.ts", graphs);
    const { raw } = await inTerminal(["run"], keys);
    expect(raw).not.toContain("\x1b[2J");
    expect(raw).not.toContain("\x1b[3J");
  },
);

test("the composer shows the graphs, and the steps the chosen one takes", async () => {
  await put(
    "dynast.config.ts",
    `import { step } from "dynast";
export default async function fix() { await step("Plan it", () => {}); await step("Do it", () => {}); }
export async function review() {}`,
  );
  const { screen } = await inTerminal(
    ["run"],
    "\x03\x03",
    "Meta+Enter to send",
  );
  expect(screen).toContain("fix (default)  review");
  expect(screen).toContain("● here → Plan it → Do it");
});

test("in the composer, Tab gives the request to another graph", async () => {
  await put("dynast.config.ts", graphs);
  const { screen, code } = await inTerminal(
    ["run"],
    [[BOX, "\t12\x1b\r"], ...leaveAfter("review:12")],
  );
  expect(code).toBe(0);
  expect(screen).toContain("review:12:normal");
});

const switchable = `import { step } from "dynast";
export default async function fix(r) { return "fix:" + r; }
export async function review(r) { await step("Look at it", () => {}); return "review:" + r; }`;
const REVIEW_CHOSEN = "● here → Look at it";

test("/ at the start of a line lists chat and the graphs, and choosing one keeps the writing", async () => {
  await put("dynast.config.ts", switchable);
  const { screen, code } = await inTerminal(
    ["run"],
    [
      [BOX, "fix the bug\r/"],
      ["/review", "rev"],
      ["→ /review", "\r"],
      [REVIEW_CHOSEN, SEND],
      ...leaveAfter("review:fix the bug"),
    ],
  );
  expect(code).toBe(0);
  expect(screen).toContain("/chat");
  expect(screen).toContain("/fix");
  expect(screen).toContain("? Request for review\r\nfix the bug\r\n");
});

test("a switch written out in full and sent gives the rest to that graph", async () => {
  await put("dynast.config.ts", switchable);
  const { screen } = await inTerminal(
    ["run"],
    [[BOX, `/review 12${SEND}`], ...leaveAfter("review:12")],
  );
  expect(screen).toContain("review:12\r\n");
});

test("a / word that is not a switch is sent as it is", async () => {
  await put("dynast.config.ts", switchable);
  const { screen } = await inTerminal(
    ["run"],
    [[BOX, `/pstack:no-comments tidy${SEND}`], ...leaveAfter("fix:/pstack")],
  );
  expect(screen).toContain("fix:/pstack:no-comments tidy");
});

test("/chat takes what was written into a chat", async () => {
  await put("dynast.config.ts", switchable);
  const { screen, code } = await inTerminal(
    ["run"],
    [
      [BOX, "my idea\r/ch"],
      ["/chat", "\r"],
      ["Ctrl+C twice to leave", SEND],
      ["finished", "\x03\x03"],
    ],
    undefined,
    stub,
  );
  expect(code).toBe(0);
  expect(screen).toContain("❯ my idea");
});

test("/chat without DYNAST_AGENT says why, and the box comes back", async () => {
  await put("dynast.config.ts", switchable);
  const { code } = await inTerminal(
    ["run"],
    [
      [BOX, `/chat${SEND}`],
      ["Name the agent in DYNAST_AGENT", ""],
      [BOX, "\x03\x03"],
    ],
    undefined,
    "",
  );
  expect(code).toBe(0);
});

test.each([
  ["run", [[BOX, "hello\x1b\r"], ...leaveAfter("answer to hello")]],
  ["once", [[BOX, "hello\x1b\r"]]],
] as [string, [string, string][]][])(
  "without a graph file, %p writes a request for an agent",
  async (command, keys) => {
    await put("agent", `#!/bin/sh\nprintf 'answer to %s' "$1"`);
    const { screen, code } = await inTerminal([command], keys);
    expect(code).toBe(0);
    expect(screen).toContain("? Request for an agent");
    expect(screen).toContain("answer to hello");
  },
);

test.each([
  ["Ctrl-C", "\x03"],
  ["Ctrl-D", "\x04"],
])("%s twice leaves the composer without an error", async (_, key) => {
  await put("dynast.config.ts", graphs);
  const { screen, code, statuses } = await inTerminal(
    ["run"],
    key + key,
    "Meta+Enter to send",
  );
  expect(code).toBe(0);
  expect(screen).not.toContain("fix:");
  expect(statuses.at(-1)).toBe("idle");
});

test("Ctrl-C once only says how to quit, and the request can still be sent", async () => {
  await put("dynast.config.ts", graphs);
  const { screen, code } = await inTerminal(
    ["run"],
    [
      [BOX, "\x03"],
      ["Press Ctrl+C again to quit", "hi\x1b\r"],
      ...leaveAfter("fix:hi"),
    ],
  );
  expect(code).toBe(0);
  expect(screen).toContain("fix:hi");
});

test("redirected output holds no status reports", async () => {
  const { out, err } = await dynast(["ask", "q"], { stdin: "1\n" });
  expect(out + err).not.toContain("\x1b");
});

test.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
  "%s also stops the children of an agent",
  async (signal) => {
    await put(
      "agent",
      `#!/bin/sh\nsleep 60 &\necho $! > child\necho $$ > parent\nwait`,
    );
    const child = start(["once", "x"]);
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

test("when one parallel step fails, the rest stop", async () => {
  await put(
    "dynast.config.ts",
    `import { sh } from "dynast";
export default () => Promise.all([
  sh("echo $$ > pid; exec sleep 60"),
  (async () => { while (!(await sh("test -s pid")).ok); throw new Error("gave up"); })(),
]);`,
  );
  expect((await dynast(["run", "x"])).code).toBe(1);
  await Bun.sleep(200);
  const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
});

test.each([[[]], [["help"]], [["--help"]]])(
  "%p prints the overview and exits 0",
  async (args) => {
    const { out, err, code } = await dynast(args);
    expect({ err, code }).toEqual({ err: "", code: 0 });
    expect(out).toContain("Usage:");
  },
);

test("a program of its own, such as a test of a graph, can import dynast", async () => {
  const entry = join(import.meta.dir, "../src/index.ts");
  const { stderr, exitCode } =
    await Bun.$`${process.execPath} -e ${`await import(${JSON.stringify(entry)})`}`
      .quiet()
      .nothrow();
  expect({ err: stderr.toString(), exitCode }).toEqual({
    err: "",
    exitCode: 0,
  });
});

test("an unknown command prints the overview and exits 1", async () => {
  const { out, err, code } = await dynast(["frobnicate"]);
  expect({ out, code }).toEqual({ out: "", code: 1 });
  expect(err).toContain("Usage:");
});

const failing = `import { sh, step } from "dynast";
export default async () => {
  await step("quick", () => {});
  await sh("seq 1 14; sleep 0.3; exit 1");
};`;
const lastLines = Array.from({ length: 12 }, (_, i) => `  ${i + 3}\n`).join("");

test("in a terminal, a step shows its last lines, and then leaves one line or its failure", async () => {
  await put("dynast.config.ts", failing);
  const { screen, left } = await inTerminal(["run", "x"]);
  expect(screen).toMatch(/▶ seq 1 14.*\r\n {2}10\r\n {2}11\r\n/);
  expect(withoutTimes(`${left}\n`)).toBe(
    `LOG\n✓ quick TIME\n✗ seq 1 14; sleep 0.3; exit 1 TIME\n  … 2 lines above\n${lastLines}`,
  );
  expect(readLog()).toContain(`▶ seq 1 14; sleep 0.3; exit 1\n1\n2\n3\n`);
});

test("in a terminal, --verbose keeps all output, and the log still gets it", async () => {
  await put("dynast.config.ts", failing);
  const { left } = await inTerminal(["run", "--verbose", "x"]);
  expect(left).toContain("▶ quick\n✓ quick");
  expect(left).toContain("exit 1\n1\n2\n3\n");
  expect(left).not.toContain("Log:");
  expect(readLog()).toContain(`▶ seq 1 14; sleep 0.3; exit 1\n1\n2\n3\n`);
});

test("without a terminal, all output stays and goes to the log, and --quiet shortens it", async () => {
  await put("dynast.config.ts", failing);
  const all = await dynast(["run", "x"]);
  expect(all.err).toContain("exit 1\n1\n2\n3\n");
  expect(readLog()).toMatch(
    /▶ seq 1 14; sleep 0\.3; exit 1\n1\n2\n3\n[^]*✗ \d/,
  );
  rmSync(join(dir, "state"), { recursive: true });
  const quiet = await dynast(["run", "--quiet", "x"]);
  expect(withoutTimes(quiet.err)).toBe(
    `LOG\n▶ quick\n✓ quick TIME\n▶ seq 1 14; sleep 0.3; exit 1\n✗ seq 1 14; sleep 0.3; exit 1 TIME\n  … 2 lines above\n${lastLines}`,
  );
  expect(readLog()).toContain("exit 1\n1\n2\n3\n");
});

test("in a terminal, only the answer of an agent stays, and a question leaves no live lines", async () => {
  const { left, code } = await inTerminal(
    ["once", "permit"],
    "\r",
    undefined,
    stub,
  );
  expect(code).toBe(0);
  expect(withoutTimes(left)).toBe(
    "LOG\n\n? Allow? tool\n❯ Allow\n✓ Ask the agent TIME · 1 tool call\n\nok",
  );
  expect(readLog()).toMatch(
    /About to use it\.\n {2}・tool\n\n\? Allow\? tool\n❯ Allow\n\n▶ Ask the agent\nok\n/,
  );
});

test("in a terminal, the files that changed stay on screen as they are named", async () => {
  await put(
    "dynast.config.ts",
    `import { git } from "dynast";
export default () => git.changesSince("HEAD");`,
  );
  const git = ["git", "-c", "user.name=T", "-c", "user.email=t@example.com"];
  await Bun.$`git init --quiet && ${git} commit --quiet --no-gpg-sign --allow-empty -m start`.cwd(
    dir,
  );
  await Bun.write(join(dir, ".gitignore"), "*\n!_a_*b*.txt\n");
  await put("_a_*b*.txt", "1\n2\n");
  const { left } = await inTerminal(["run", "x"]);
  expect(withoutTimes(left)).toBe(
    "LOG\n✓ Read the changes TIME\n  +2 −0  _a_*b*.txt",
  );
});

test("in a terminal, output that a graph prints itself is not erased", async () => {
  await put(
    "dynast.config.ts",
    `import { step } from "dynast";
export default () => step("a", async () => { await Bun.sleep(250); await Bun.$\`echo printed by the graph\`; await Bun.sleep(250); });`,
  );
  const { left } = await inTerminal(["run", "x"]);
  expect(withoutTimes(left)).toMatch(/^LOG\nprinted by the graph.*\n✓ a TIME$/);
});

test("in a terminal, a failed run says which other step was still running", async () => {
  await put(
    "dynast.config.ts",
    `import { sh, step } from "dynast";
export default () => Promise.all([sh("sleep 60"), step("b", async () => { await Bun.sleep(300); throw new Error("gave up"); })]);`,
  );
  const { left, code } = await inTerminal(["run", "x"]);
  expect(code).toBe(1);
  expect(withoutTimes(left)).toBe("LOG\n✗ b TIME\n▶ sleep 60 TIME\ngave up");
  expect(readLog()).toEndWith("gave up\n");
});

test("a log that cannot be written does not stop the run", async () => {
  await put("state", "a file, not a folder");
  await put("dynast.config.ts", failing);
  const { err, code } = await dynast(["run", "--quiet", "x"]);
  expect(code).toBe(0);
  expect(err).toContain("Cannot write a log");
});

test("an unknown option starts nothing, and a graph still gets its own", async () => {
  await put("dynast.config.ts", graphs);
  const { err, code } = await dynast(["run", "--quite", "x"]);
  expect({ err, code }).toEqual({
    err: "There is no option --quite\n",
    code: 1,
  });
  expect((await dynast(["run", "review", "12", "--quiet"])).out).toBe(
    "review:12:--quiet\n",
  );
});

const chatAgent = stub;
const READY = "Ctrl+C twice to leave";

function chatIn(keys: [prompt: string, keys: string][]) {
  return inTerminal(["chat"], keys, undefined, chatAgent);
}

test("a chat remembers earlier messages and hands a request to the default graph", async () => {
  await put("dynast.config.ts", graphs);
  const { screen, code, statuses } = await chatIn([
    [READY, `first${SEND}`],
    ["finished", `second${SEND}`],
    ["finished", "\t"],
    ["What next with this request?", "\r"],
    ...leaveAfter("fix:Request from"),
  ]);
  expect(code).toBe(0);
  expect(screen).toContain("❯ first");
  expect(screen).toContain("・tool");
  expect(screen).toContain("Request from: first, second");
  expect(screen).toContain("1) Run fix (default)");
  expect(screen).toContain("2) Run another graph (2)");
  expect(screen).toContain("? Request for fix (default)");
  expect(screen).toContain("fix:Request from: first, second");
  expect(statuses).toContain("blocked/question: Write a message");
  expect(statuses).toContain("working: Thinking");
  expect(statuses).toContain("done");
});

test("the first message of a chat tells the agent to change nothing unasked", async () => {
  const { screen } = await chatIn([
    [READY, `told${SEND}`],
    ["]", "\x03\x03"],
  ]);
  expect(screen.replace(/\s+/g, " ")).toContain("Do not change files");
});

test("in a chat, a tool call is allowed this once without asking", async () => {
  const { screen, statuses } = await chatIn([
    [READY, `permit${SEND}`],
    ["ok", "\x03\x03"],
  ]);
  expect(screen).toContain("・tool");
  expect(screen).not.toContain("Allow?");
  expect(screen).toMatch(/[\r\n]ok\r*\n/);
  expect(statuses).not.toContain("blocked/permission: Allow? tool");
});

test("in a chat, a permission that offers no way to allow once goes to the person", async () => {
  const { screen } = await chatIn([
    [READY, `alwaysonly${SEND}`],
    ["Esc to stop the answer", "2\r"],
    [READY, "\x03\x03"],
  ]);
  expect(screen).toContain("? Allow? tool");
  expect(screen).toContain("1) Deny");
  expect(screen).toContain("2) Always allow");
  expect(screen).toContain("tool (always allow)");
  expect(screen).toMatch(/\nalways\r*\n/);
});

test("Esc stops an answer and keeps what it said", async () => {
  const { screen, code } = await chatIn([
    [READY, `slow${SEND}`],
    ["Thinking slowly", "\x1b"],
    ["Stopped.", `work${SEND}`],
    ["finished", "\x03\x03"],
  ]);
  expect(code).toBe(0);
  expect(screen).toContain(
    "Stopped. What it said so far stays in the conversation",
  );
  expect(screen).toContain("❯ work");
});

test("when the agent fails, the message goes back to the box, and a new agent hears the conversation", async () => {
  const { screen } = await chatIn([
    [READY, `hello${SEND}`],
    ["finished", `crash${SEND}`],
    ["back in the box", "\x15told"],
    ["told", SEND],
    ["]", "\x03\x03"],
  ]);
  expect(screen).toContain("why it broke");
  const told = screen.replace(/\s+/g, " ");
  expect(told).toContain("This is the conversation so far");
  expect(told).toContain("Person: hello");
});

test("/ in a chat without talking takes what was written to the box of a graph", async () => {
  await put("dynast.config.ts", switchable);
  const { screen, code } = await chatIn([
    [READY, "my idea\r/rev"],
    ["/review", "\r"],
    [REVIEW_CHOSEN, SEND],
    ...leaveAfter("review:my idea"),
  ]);
  expect(code).toBe(0);
  expect(screen).not.toContain("Request from");
});

test("/ in a chat after talking writes the request from it into the box of a graph", async () => {
  await put("dynast.config.ts", switchable);
  const { screen } = await chatIn([
    [READY, `plan${SEND}`],
    ["finished", "/rev"],
    ["/review", "\r"],
    [REVIEW_CHOSEN, SEND],
    ...leaveAfter("review:Request from: plan"),
  ]);
  expect(screen).toContain("review:Request from: plan\r\n");
});

test("a chat that hands over to a graph leaves nothing of the conversation for the next one", async () => {
  await put("dynast.config.ts", switchable);
  const { screen } = await chatIn([
    [READY, `plan${SEND}`],
    ["finished", "\t"],
    ["What next with this request?", "\r"],
    ["fix:Request from: plan", ""],
    [BOX, "/ch"],
    ["/chat", "\r"],
    [READY, `told${SEND}`],
    ["]", "\x03\x03"],
  ]);
  const told = screen.slice(screen.lastIndexOf("❯ told"));
  expect(told).not.toContain("plan");
});

test("without a graph file, a chat hands the request to an agent once", async () => {
  const { screen, code } = await chatIn([
    [READY, `plan${SEND}`],
    ["finished", "\t"],
    ["What next with this request?", "\r"],
    ...leaveAfter("? Request for an agent"),
  ]);
  expect(code).toBe(0);
  expect(screen).toContain("1) Ask an agent once");
  expect(screen).not.toContain("Run another graph");
  expect(screen).toContain("? Request for an agent");
});

test("a graph is found by part of its name, a few at a time", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `job${i}`);
  await put(
    "dynast.config.ts",
    `${names.map((name) => `export async function ${name}(r) { return "${name}:" + r; }`).join("\n")}
export async function release(r) { return "release:" + r; }
export async function review(r) { return "review:" + r; }`,
  );
  const { screen, code } = await chatIn([
    [READY, `plan${SEND}`],
    ["finished", "\t"],
    ["What next with this request?", "\r"],
    ["Which graph?", "\x1b[B"],
    ["2 of 22", "re"],
    ["Which graph? re", "\x1b[B\r"],
    ...leaveAfter("review:Request"),
  ]);
  expect(code).toBe(0);
  expect(screen).toContain("1) Run a graph (22)");
  expect(screen.split("review:Request")[0]).not.toContain("job7");
  expect(screen).toContain("review:Request from: plan");
});

test("a request edited in the editor goes to the graph, and the next request keeps the edits", async () => {
  await put("dynast.config.ts", graphs);
  await put("edit", `#!/bin/sh\nprintf 'edited by hand' > "$1"`);
  process.env.VISUAL = join(dir, "edit");
  try {
    const { screen } = await chatIn([
      [READY, `plan${SEND}`],
      ["finished", "\t"],
      ["What next with this request?", "3\r"],
      ["edited by hand", "4\r"],
      [READY, `more${SEND}`],
      ["finished", "\t"],
      ["What next with this request?", "\r"],
      ...leaveAfter("keeping edited by hand"),
    ]);
    expect(screen).toContain("2) Run another graph (2)");
    expect(screen).toContain("3) Edit it in edit");
    expect(screen).toContain(
      "fix:Request from: plan, more, keeping edited by hand",
    );
  } finally {
    delete process.env.VISUAL;
  }
});

test("without DYNAST_AGENT, a request stops and shows the ACP agents that are installed", async () => {
  await put("bin/opencode", "#!/bin/sh\n");
  const { out, err, code } = await dynast(["once", "x"], {
    agent: "",
    path: join(dir, "bin"),
  });
  expect({ out, code }).toEqual({ out: "", code: 1 });
  expect(err).toContain("These are installed:");
  expect(err).toContain('export DYNAST_AGENT="opencode acp"');
  expect(err).not.toContain("claude-agent-acp");
});

test("without DYNAST_AGENT or any ACP agent installed, it gives examples", async () => {
  const { err, code } = await dynast(["once", "x"], {
    agent: "",
    path: join(dir, "bin"),
  });
  expect(code).toBe(1);
  expect(err).toContain("No agent that speaks ACP was found");
  expect(err).toContain('export DYNAST_AGENT="agy acp"');
});

test("without DYNAST_AGENT, a step that names its agent still runs, and one that does not stops", async () => {
  await put("agent", `#!/bin/sh\necho "answer:$1"`);
  await put(
    "dynast.config.ts",
    `import { acp, agent } from "dynast";
export default async () => agent("named", "x", acp(${JSON.stringify(scripted())}));
export async function unnamed() { return agent("unnamed", "x"); }`,
  );
  expect(await dynast(["run", "x"], { agent: "" })).toMatchObject({
    out: "answer:x\n",
    code: 0,
  });
  const { err, code } = await dynast(["run", "unnamed"], { agent: "" });
  expect(code).toBe(1);
  expect(err).toContain("Name the agent in DYNAST_AGENT");
});

test("DYNAST_AGENT with the old acp: prefix says how to write it now", async () => {
  const { err, code } = await dynast(["once", "x"], { agent: "acp:agy acp" });
  expect(code).toBe(1);
  expect(err).toContain('Write DYNAST_AGENT="agy acp"');
});

test("a chat without DYNAST_AGENT stops before it opens", async () => {
  const { screen, code } = await inTerminal(["chat"], undefined, undefined, "");
  expect(code).toBe(1);
  expect(screen).toContain("Name the agent in DYNAST_AGENT");
});

test("a chat needs a terminal", async () => {
  const { err, code } = await dynast(["chat"], { agent: chatAgent });
  expect(code).toBe(1);
  expect(err).toContain("needs a terminal");
});

test("agent still works under its old name, and says the new one", async () => {
  await put("agent", `#!/bin/sh\necho "answer:$1"`);
  const { out, err, code } = await dynast(["agent", "x"]);
  expect({ out, code }).toEqual({ out: "answer:x\n", code: 0 });
  expect(err).toContain("dynast agent is now dynast once");
});

describe("agent roles", () => {
  const writeStubAgent = async (name: string) => {
    await put(name, `#!/bin/sh\necho ${name}`);
    return `${stub} ${join(dir, name)}`;
  };
  const twoRoles = `import { agent } from "dynast";
export const agents = { default: AGENT_A, strong: AGENT_B };
export default async () => (await agent("plain", "q")) + "|" + (await agent("hard", "q", { role: "strong" }));`;
  const withAgents = async (graph = twoRoles) =>
    put(
      "dynast.config.ts",
      graph
        .replaceAll("AGENT_A", JSON.stringify(await writeStubAgent("a")))
        .replaceAll("AGENT_B", JSON.stringify(await writeStubAgent("b"))),
    );

  test("a role picks its agent from dynast.config.ts, and DYNAST_AGENT changes only the default", async () => {
    await withAgents();
    expect((await dynast(["run", "x"], { agent: "" })).out).toBe("a|b\n");
    expect(
      (await dynast(["run", "x"], { agent: await writeStubAgent("env") })).out,
    ).toBe("env|b\n");
  });

  test("dynast.local.ts replaces only the roles it names, wins over DYNAST_AGENT, and its graphs are ignored", async () => {
    await withAgents();
    const c = await writeStubAgent("c");
    await put(
      "dynast.local.ts",
      `export const agents = { strong: ${JSON.stringify(c)} };
export default async () => "a graph of its own";`,
    );
    const env = await writeStubAgent("env");
    const { out, err } = await dynast(["run", "x"], { agent: env });
    expect(out).toBe("env|c\n");
    expect(err).not.toContain("local");
    await put(
      "dynast.local.ts",
      `export const agents = { default: ${JSON.stringify(c)} };`,
    );
    expect((await dynast(["run", "x"], { agent: env })).out).toBe("c|b\n");
  });

  test("a step's launch wins over dynast.local.ts", async () => {
    await withAgents(`import { acp, agent } from "dynast";
export const agents = { default: AGENT_A, strong: AGENT_A };
export default () => agent("fixed", "q", { role: "strong", launch: acp(AGENT_B) });`);
    await put(
      "dynast.local.ts",
      `export const agents = { strong: ${JSON.stringify(await writeStubAgent("c"))} };`,
    );
    expect((await dynast(["run", "x"])).out).toBe("b\n");
  });

  test("dynast.local.ts with a role that dynast.config.ts lacks stops before anything runs", async () => {
    await withAgents();
    await put(
      "dynast.local.ts",
      `export const agents = { strnog: "agy acp" };`,
    );
    const { out, err, code } = await dynast(["run", "x"]);
    expect({ out, code }).toEqual({ out: "", code: 1 });
    expect(err).toContain(
      "dynast.local.ts names a role that dynast.config.ts does not have: strnog",
    );
    expect(err).toContain("Roles in dynast.config.ts: default, strong");
  });

  test("dynast check reports a role that agents does not have", async () => {
    await withAgents(`import { agent } from "dynast";
export const agents = { default: AGENT_A };
export default () => agent("hard", "q", { role: "strnog" });`);
    const { err, code } = await dynast(["check"]);
    expect(code).toBe(1);
    expect(err).toContain(
      'error: default (default): There is no agent role "strnog"',
    );
  });

  test("once and chat use agents.default from dynast.config.ts", async () => {
    await put(
      "dynast.config.ts",
      `export const agents = { default: ${JSON.stringify(await writeStubAgent("a"))} };
export default async () => {};`,
    );
    expect((await dynast(["once", "x"], { agent: "" })).out).toBe("a\n");
    await put(
      "dynast.config.ts",
      `export const agents = { default: ${JSON.stringify(stub)} };
export default async () => {};`,
    );
    const { code } = await inTerminal(
      ["chat"],
      [[READY, "\x03\x03"]],
      undefined,
      "",
    );
    expect(code).toBe(0);
    expect(readEvents(sessionFolders().at(-1))).toContainEqual(
      expect.objectContaining({
        event: "chat",
        agent: stub,
        from: "dynast.config.ts",
      }),
    );
  });
});

describe("session logs", () => {
  test("a run writes the session and each step's start and end to events.jsonl", async () => {
    await put("agent", `#!/bin/sh\necho answered`);
    await put(
      "dynast.config.ts",
      `import { agent, ask, sh, step } from "dynast";
export const agents = { strong: ${JSON.stringify(scripted())} };
export default async () => {
  await ask("Go?", ["Yes", "No"]);
  await Promise.all([step("same", () => {}), step("same", () => {})]);
  await step("outer", () => step("inner", () => {}));
  await sh("exit 3");
  await agent("Work", "q", { role: "strong" });
};`,
    );
    mkdirSync(join(dir, "sub"));
    const { code } = await dynast(["run", "x"], {
      cwd: join(dir, "sub"),
      stdin: "No\n",
    });
    expect(code).toBe(0);
    const [session] = sessionFolders();
    expect(basename(session ?? "")).toStartWith(
      new Date().toISOString().slice(0, 4),
    );
    const events = readEvents();
    expect(events[0]).toMatchObject({
      event: "session",
      words: ["run", "x"],
      cwd: join(dir, "sub"),
      project: dir,
      config: join(dir, "dynast.config.ts"),
    });
    const ends = events.filter((each) => each.event === "step end");
    expect(ends.map(({ name, ok }) => [name, ok])).toEqual([
      ["Go?", true],
      ["same", true],
      ["same", true],
      ["inner", true],
      ["outer", true],
      ["exit 3", false],
      ["Work", true],
    ]);
    expect(ends[0]).toMatchObject({ answer: "No" });
    expect(ends[1]?.step).not.toBe(ends[2]?.step);
    expect(ends.every((each) => typeof each.ms === "number")).toBe(true);
    const outer = events.find(
      (each) => each.event === "step start" && each.name === "outer",
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "step start",
        name: "inner",
        parent: outer?.step,
      }),
    );
    expect(ends.at(-1)).toMatchObject({
      role: "strong",
      agent: scripted(),
      from: "dynast.config.ts",
    });
    expect(events.at(-1)).toMatchObject({ event: "end", code: 0 });
  });

  test("a step's start is written at once, so a crash shows where it stopped", async () => {
    await put(
      "dynast.config.ts",
      `import { step } from "dynast";
export default async () => { await step("fine", () => {}); await step("dies", () => process.exit(9)); };`,
    );
    expect((await dynast(["run", "x"])).code).toBe(9);
    const names = readEvents()
      .filter((each) => each.event.startsWith("step"))
      .map(({ event, name }) => `${event}: ${name}`);
    expect(names).toEqual([
      "step start: fine",
      "step end: fine",
      "step start: dies",
    ]);
  });

  const waits = () =>
    readEvents()
      .filter((each) => each.event.startsWith("wait"))
      .map(({ time: _, ...rest }) => rest);
  const stepNamed = (name: string) =>
    readEvents().find(
      (each) => each.event === "step start" && each.name === name,
    )?.step;

  test("a question is logged with its choices and field while it waits, and then its answer", async () => {
    await put(
      "dynast.config.ts",
      `import { ask } from "dynast";
export default async () => {
  await ask("Go?", ["Yes", "No"]);
  await ask("Right?", ["Approve"], "What to change");
};`,
    );
    await dynast(["run", "x"], { stdin: "maybe\n2\nshorter\n" });
    const go = stepNamed("Go?");
    const right = stepNamed("Right?");
    expect(go).toBeNumber();
    expect(waits()).toEqual([
      {
        event: "wait start",
        step: go,
        kind: "question",
        text: "Go?",
        choices: ["Yes", "No"],
      },
      { event: "wait end", step: go, answer: "No" },
      {
        event: "wait start",
        step: right,
        kind: "question",
        text: "Right?",
        choices: ["Approve"],
        field: "What to change",
      },
      { event: "wait end", step: right, answer: "shorter" },
    ]);
  });

  test("parallel permission requests are logged one at a time, each with its own step", async () => {
    await put(
      "dynast.config.ts",
      `import { agent } from "dynast";
export default async () => {
  await Promise.all(["A", "B"].map((name) => agent(name, "permit " + name)));
};`,
    );
    const { code } = await dynast(["run", "x"], {
      agent: stub,
      stdin: "Allow\nDeny\n",
    });
    expect(code).toBe(0);
    const logged = waits();
    const names = logged[0]?.text === "Allow? toolA" ? ["A", "B"] : ["B", "A"];
    expect(logged).toEqual(
      names.flatMap((name, i) => [
        {
          event: "wait start",
          step: stepNamed(name),
          kind: "permission",
          text: `Allow? tool${name}`,
          choices: ["Allow", "Deny", "Always allow"],
        },
        {
          event: "wait end",
          step: stepNamed(name),
          answer: ["Allow", "Deny"][i],
        },
      ]),
    );
  });

  test("a permission request that the agent withdraws is logged as cancelled", async () => {
    await put(
      "dynast.config.ts",
      `import { agent } from "dynast";
export default () => agent("a", "elsewhere");`,
    );
    const child = Bun.spawn([...program, "run", "x"], {
      cwd: dir,
      env: {
        ...process.env,
        DYNAST_AGENT: stub,
        XDG_STATE_HOME: join(dir, "state"),
      },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
    expect(await child.exited).toBe(0);
    expect(waits()).toEqual([
      expect.objectContaining({ event: "wait start", kind: "permission" }),
      { event: "wait end", step: stepNamed("a"), cancelled: true },
    ]);
  });

  test("only the question on screen is logged, at once, and an interrupt cancels it", async () => {
    await put(
      "dynast.config.ts",
      `import { ask } from "dynast";
export default () => Promise.all([ask("q1", ["a"]), ask("q2", ["a"])]);`,
    );
    const child = Bun.spawn([...program, "run", "x"], {
      cwd: dir,
      env: { ...process.env, XDG_STATE_HOME: join(dir, "state") },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "pipe",
    });
    let shown = "";
    for await (const chunk of child.stderr) {
      shown += new TextDecoder().decode(chunk);
      if (shown.includes("> ")) break;
    }
    const started = {
      event: "wait start",
      step: stepNamed("q1"),
      kind: "question",
      text: "q1",
      choices: ["a"],
    };
    expect(waits()).toEqual([started]);
    child.kill("SIGINT");
    expect(await child.exited).toBe(130);
    expect(waits()).toEqual([
      started,
      { event: "wait end", step: stepNamed("q1"), cancelled: true },
    ]);
    expect(readEvents().at(-1)).toMatchObject({ event: "end", code: 130 });
  });

  test("a question that stdin closes on is logged as cancelled", async () => {
    await put(
      "dynast.config.ts",
      `import { ask } from "dynast";
export default () => ask("q", ["a"]);`,
    );
    expect((await dynast(["run", "x"])).code).toBe(1);
    expect(waits().at(-1)).toEqual({
      event: "wait end",
      step: stepNamed("q"),
      cancelled: true,
    });
  });

  test("once outside a project logs under the folder it ran in, and view and check leave no log", async () => {
    await put("agent", `#!/bin/sh\necho answered`);
    mkdirSync(join(dir, "elsewhere"));
    await dynast(["once", "x"], { cwd: join(dir, "elsewhere") });
    expect(sessionFolders(join(dir, "elsewhere"))).toHaveLength(1);
    rmSync(join(dir, "state"), { recursive: true });
    await put("dynast.config.ts", graphs);
    await dynast(["check"]);
    await dynast(["view"]);
    expect(existsSync(join(dir, "state"))).toBe(false);
  });

  test("a chat and the graph it hands over to share one session, with the conversation in chat.md", async () => {
    await put("dynast.config.ts", graphs);
    await chatIn([
      [READY, `first${SEND}`],
      ["finished", "\t"],
      ["What next with this request?", "\r"],
      ...leaveAfter("fix:Request from"),
    ]);
    expect(sessionFolders()).toHaveLength(1);
    expect(readLog("chat.md")).toMatch(
      /^## Chat with .*\n\n### You\n\nfirst\n\n### .*\n\nAbout to use it\.\n\n- tool\n\n/,
    );
    expect(readLog("chat.md")).toContain("### Request\n\nRequest from: first");
    expect(readEvents()).toContainEqual(
      expect.objectContaining({
        event: "graph start",
        graph: "fix",
        args: ["Request from: first"],
      }),
    );
  });

  test("with Git, the session keeps the commit, and a copy of dynast.config.ts that differs from it", async () => {
    const git = (...args: string[]) =>
      Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args],
        { cwd: dir },
      )
        .stdout.toString()
        .trim();
    await put(".gitignore", "state/\n");
    await put("dynast.config.ts", graphs);
    git("init", "-q");
    git("add", ".");
    git("-c", "commit.gpgSign=false", "commit", "-q", "-m", "first");
    const head = git("rev-parse", "HEAD");
    await dynast(["run", "x"]);
    expect(readEvents()[0]?.git).toEqual({
      head,
      configCommit: head,
      uncommittedChanges: false,
      configChanged: false,
    });
    expect(
      existsSync(join(sessionFolders()[0] ?? "", "dynast.config.ts")),
    ).toBe(false);
    const changed = `${graphs}\n// changed\n`;
    await put("dynast.config.ts", changed);
    await dynast(["run", "x"]);
    const second = sessionFolders()[1] ?? "";
    expect(readEvents(second)[0]?.git).toMatchObject({
      uncommittedChanges: true,
      configChanged: true,
    });
    expect(readFileSync(join(second, "dynast.config.ts"), "utf8")).toBe(
      changed,
    );
  });
});

test("ref logs each new value, and a change inside it at the next step, but not in dynast check", async () => {
  await put(
    "dynast.config.ts",
    `import { ref, step } from "dynast";
export default async () => {
  const fixes = ref("fixes", 0);
  const seen = ref("seen", []);
  while (fixes.value < 2) {
    await step("try", () => {});
    fixes.value++;
    seen.value.push(fixes.value);
  }
};`,
  );
  expect((await dynast(["check"])).code).toBe(0);
  expect(existsSync(join(dir, "state"))).toBe(false);
  expect((await dynast(["run", "x"])).code).toBe(0);
  const changes = readEvents()
    .filter((each) => each.event === "ref")
    .map(({ name, from, to, seen }) => ({ name, from, to, seen }));
  expect(changes).toEqual([
    { name: "fixes", from: undefined, to: 0, seen: "creation" },
    { name: "seen", from: undefined, to: [], seen: "creation" },
    { name: "fixes", from: 0, to: 1, seen: "assignment" },
    { name: "seen", from: [], to: [1], seen: "step start" },
    { name: "fixes", from: 1, to: 2, seen: "assignment" },
    { name: "seen", from: [1], to: [1, 2], seen: "graph end" },
  ]);
});

describe("graphs inside graphs", () => {
  const commit = `import { graph, step } from "dynast";
export const commit = graph("Commit", async (message: string) => {
  await step("write", () => {});
  return \`committed \${message}\`;
});`;

  test("a graph made with graph runs alone by its exported name, with its arguments", async () => {
    await put("dynast.config.ts", commit);
    const { out, code } = await dynast(["run", "commit", "fix"]);
    expect({ out, code }).toEqual({ out: "committed fix\n", code: 0 });
    const graphs = readEvents().filter((each) =>
      each.event.startsWith("graph"),
    );
    expect(graphs).toEqual([
      expect.objectContaining({
        event: "graph start",
        graph: "Commit",
        args: ["fix"],
      }),
      expect.objectContaining({
        event: "graph end",
        graph: "Commit",
        ok: true,
      }),
    ]);
    expect(graphs[0]).not.toHaveProperty("parent");
  });

  test("the log numbers each graph, and names the graph or step that holds a graph or a step", async () => {
    await put(
      "dynast.config.ts",
      `${commit}
export default async () => { await commit("one"); };`,
    );
    expect((await dynast(["run", "x"])).code).toBe(0);
    const events = readEvents();
    const outer = events.find((each) => each.event === "graph start");
    const inner = events.find(
      (each) => each.event === "graph start" && each.graph === "Commit",
    );
    expect(outer).toMatchObject({ graph: "default", args: ["x"] });
    expect(inner).toMatchObject({ parent: outer?.id, args: ["one"] });
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "step start",
        name: "write",
        parent: inner?.id,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ event: "graph end", id: inner?.id, ok: true }),
    );
  });
});

describe("silence", () => {
  const silences = () =>
    readEvents()
      .filter((each) => each.event.startsWith("silence"))
      .map(({ time: _, ...rest }) => rest);

  function startSilent(args: string[], agent = stub) {
    return Bun.spawn([...program, ...args], {
      cwd: dir,
      env: {
        ...process.env,
        DYNAST_AGENT: agent,
        XDG_STATE_HOME: join(dir, "state"),
        DYNAST_SILENT_AFTER: "1",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  test("an agent that hangs is reported on screen and in the log, and is left running", async () => {
    const child = startSilent(["once", "slow"]);
    let shown = "";
    for await (const chunk of child.stderr) {
      shown += new TextDecoder().decode(chunk);
      if (shown.includes("No sign of life")) break;
    }
    expect(shown).toContain("No sign of life from “Ask the agent” for 1s");
    expect(silences()).toEqual([{ event: "silence start", step: 1 }]);
    await Bun.sleep(1500);
    expect(child.exitCode).toBeNull();
    expect(silences()).toHaveLength(1);
    child.kill("SIGINT");
    expect(await child.exited).toBe(130);
  });

  test("a command that goes on after a silence ends it, and its result is unchanged", async () => {
    await put(
      "dynast.config.ts",
      `import { sh } from "dynast";
export default async () => {
  const { ok, out } = await sh("sleep 2; echo late; sleep 2");
  return ok + out;
};`,
    );
    const child = startSilent(["run", "x"]);
    expect(await new Response(child.stdout).text()).toBe("truelate\n");
    const step = silences()[0]?.step;
    expect(step).toBeNumber();
    expect(silences()).toEqual([
      { event: "silence start", step },
      { event: "silence end", step, ms: expect.any(Number) },
      { event: "silence start", step },
      { event: "silence end", step, ms: expect.any(Number) },
    ]);
    expect(silences()[1]?.ms).toBeGreaterThanOrEqual(1900);
  }, 20_000);

  test("any message from the agent is a sign of life, even one that shows nothing", async () => {
    const child = startSilent(["once", "beat"]);
    expect(await child.exited).toBe(0);
    expect(silences()).toEqual([]);
  });

  test("waiting for a person is not silence", async () => {
    await put(
      "dynast.config.ts",
      `import { agent, ask } from "dynast";
export default async () => {
  await ask("Go?", ["Yes"]);
  await agent("a", "permit");
};`,
    );
    const child = startSilent(["run", "x"]);
    await Bun.sleep(2000);
    child.stdin.write("Yes\n");
    await child.stdin.flush();
    await Bun.sleep(2500);
    child.stdin.write("Allow\n");
    await child.stdin.flush();
    expect(await child.exited).toBe(0);
    expect(silences()).toEqual([]);
  }, 20_000);
});
