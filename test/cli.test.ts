import { afterEach, beforeEach, expect, test } from "bun:test";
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
    env: {
      ...process.env,
      DYNAST_AGENT: options.agent ?? join(dir, "agent"),
      XDG_STATE_HOME: join(dir, "state"),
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

test("agent prints the answer to stdout and progress to stderr", async () => {
  await put("agent", `#!/bin/sh\necho progress >&2\necho "$1"\necho "$2"`);
  const { out, err, code } = await dynast(["once", "a space\nand a newline"], {
    agent: `${join(dir, "agent")}  --flag`,
  });
  expect({ out, code }).toEqual({
    out: "--flag\na space\nand a newline\n",
    code: 0,
  });
  expect(err).toContain("progress");
});

test("a failing agent exits 1 with the tail of its output", async () => {
  await put("agent", `#!/bin/sh\necho sign in first\nexit 3`);
  const { out, err, code } = await dynast(["once", "x"]);
  expect({ out, code }).toEqual({ out: "", code: 1 });
  expect(err).toMatch(/exited with 3\nsign in first/);
});

test("a missing agent command exits 1", async () => {
  const { err, code } = await dynast(["once", "x"]);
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
  agent = join(dir, "agent"),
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
  for (const [awaited, pressed] of presses) {
    const from = screen.length;
    while (!Bun.stripANSI(screen.slice(from)).includes(awaited))
      await Bun.sleep(10);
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

function readLog(): string {
  const [name = ""] = readdirSync(join(dir, "state/dynast/logs"));
  return readFileSync(join(dir, "state/dynast/logs", name), "utf8");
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

test("in a terminal, run without a request writes one over several lines", async () => {
  await put("dynast.config.ts", graphs);
  const { screen, code, statuses } = await inTerminal(
    ["run"],
    "line one\rline two\x1b\r",
    "Meta+Enter to send",
  );
  expect(code).toBe(0);
  expect(screen).toContain("? Request for fix (default)");
  expect(screen).toContain("fix:line one\r\nline two");
  expect(statuses).toEqual(["blocked/question: Write a request", "done"]);
});

test("a question after the composer still takes keys", async () => {
  await put(
    "dynast.config.ts",
    `import { ask } from "dynast";
export default async (r) => r + ":" + (await ask("q", ["a", "b"]));`,
  );
  const { screen, code } = await inTerminal(
    ["run"],
    [
      ["Meta+Enter to send", "hi\x1b\r"],
      ["Enter to choose", "\x1b[B\r"],
    ],
  );
  expect(code).toBe(0);
  expect(screen).toContain("hi:b");
});

test("after the composer, a graph has the real clock and shows why it failed", async () => {
  await put(
    "dynast.config.ts",
    `import { step } from "dynast";
export default async function fix() { await step("a", () => {}); throw new Error("gave up in " + new Date().getFullYear()); }
export async function review() { await step("b", () => {}); await step("c", () => {}); }`,
  );
  const { screen, code } = await inTerminal(
    ["run"],
    "hi\x1b\r",
    "Meta+Enter to send",
  );
  expect(code).toBe(1);
  expect(screen).toContain(`gave up in ${new Date().getFullYear()}`);
});

test.each([["hi\x1b\r"], ["\x03\x03"]])(
  "leaving the composer with %p keeps what was on screen before it",
  async (keys) => {
    await put("dynast.config.ts", graphs);
    const { raw } = await inTerminal(["run"], keys, "Meta+Enter to send");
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
    "\t12\x1b\r",
    "Meta+Enter to send",
  );
  expect(code).toBe(0);
  expect(screen).toContain("review:12:normal");
});

test.each([["run"], ["once"]])(
  "without a graph file, %p writes a request for an agent",
  async (command) => {
    await put("agent", `#!/bin/sh\nprintf 'answer to %s' "$1"`);
    const { screen, code } = await inTerminal(
      [command],
      "hello\x1b\r",
      "Meta+Enter to send",
    );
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
      ["Meta+Enter to send", "\x03"],
      ["Press Ctrl+C again to quit", "hi\x1b\r"],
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

test("in a terminal, --verbose keeps all output and writes no log", async () => {
  await put("dynast.config.ts", failing);
  const { left } = await inTerminal(["run", "--verbose", "x"]);
  expect(left).toContain("▶ quick\n✓ quick");
  expect(left).toContain("exit 1\n1\n2\n3\n");
  expect(existsSync(join(dir, "state"))).toBe(false);
});

test("without a terminal, all output stays, and --quiet shortens it", async () => {
  await put("dynast.config.ts", failing);
  const all = await dynast(["run", "x"]);
  expect(all.err).toContain("exit 1\n1\n2\n3\n");
  expect(existsSync(join(dir, "state"))).toBe(false);
  const quiet = await dynast(["run", "--quiet", "x"]);
  expect(withoutTimes(quiet.err)).toBe(
    `LOG\n▶ quick\n✓ quick TIME\n▶ seq 1 14; sleep 0.3; exit 1\n✗ seq 1 14; sleep 0.3; exit 1 TIME\n  … 2 lines above\n${lastLines}`,
  );
  expect(readLog()).toContain("exit 1\n1\n2\n3\n");
});

test("in a terminal, only the answer of an agent stays, and a question leaves no live lines", async () => {
  const stub = `acp:${process.execPath} ${join(import.meta.dir, "acp-stub.ts")}`;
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

const chatAgent = `acp:${process.execPath} ${join(import.meta.dir, "acp-stub.ts")}`;
const SEND = "\x1b\r";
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
  expect(statuses.at(-1)).toBe("done");
});

test("a chat switches Claude Code to the mode that asks before changes", async () => {
  const { screen } = await chatIn([
    [READY, `mode${SEND}`],
    ["mode: ", "\x03\x03"],
  ]);
  expect(screen).toContain("mode: default");
});

test("the first message of a chat tells the agent to change nothing unasked", async () => {
  const { screen } = await chatIn([
    [READY, `told${SEND}`],
    ["]", "\x03\x03"],
  ]);
  expect(screen.replace(/\s+/g, " ")).toContain("Do not change files");
});

test.each([
  ["Enter refuses", "\r", "no", "(don't allow)"],
  ["2 allows once", "2\r", "ok", "(allow once)"],
])(
  "in a chat, a permission offers only this once, and %s",
  async (_, keys, answer, shown) => {
    const { screen } = await chatIn([
      [READY, `permit${SEND}`],
      ["Esc to stop the answer", keys],
      [READY, "\x03\x03"],
    ]);
    expect(screen).toContain("1) Don't allow");
    expect(screen).toContain("2) Allow once");
    expect(screen).not.toContain("Always allow");
    expect(screen).toContain(`tool ${shown}`);
    expect(screen).toMatch(new RegExp(`\\n${answer}\\r*\\n`));
  },
);

test("Esc stops an answer and keeps what it said", async () => {
  const { screen, code } = await chatIn([
    [READY, `slow${SEND}`],
    ["Thinking slowly", "\x1b"],
    ["Stopped.", `mode${SEND}`],
    ["mode: ", "\x03\x03"],
  ]);
  expect(code).toBe(0);
  expect(screen).toContain(
    "Stopped. What it said so far stays in the conversation",
  );
  expect(screen).toContain("mode: default");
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

test("without a graph file, a chat hands the request to an agent once", async () => {
  const { screen, code } = await chatIn([
    [READY, `plan${SEND}`],
    ["finished", "\t"],
    ["What next with this request?", "\r"],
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
  ]);
  expect(code).toBe(0);
  expect(screen).toContain("1) Run a graph (22)");
  expect(screen).not.toContain("job7");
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

test("a chat needs an agent that speaks ACP", async () => {
  const { screen, code } = await inTerminal(["chat"]);
  expect(code).toBe(1);
  expect(screen).toContain("needs an agent that speaks ACP");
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
