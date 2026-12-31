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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = process.env.DYNAST_BIN;
const program = bin
  ? [bin]
  : [process.execPath, join(import.meta.dir, "../src/main.ts")];
const stub = `${process.execPath} ${join(import.meta.dir, "acp-stub.ts")}`;

/** Far more than a stop takes, as the machines of CI can be slow, and far less than the work. */
const IN_TIME_MS = 30_000;
const TEST_MS = 60_000;

let root: string;
let dir: string;
let env: Record<string, string | undefined>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "dynast-signal-")));
  dir = join(root, "project");
  mkdirSync(dir);
  mkdirSync(join(root, "sessions"));
  env = {
    ...process.env,
    XDG_STATE_HOME: join(root, "state"),
    STUB_SESSIONS: join(root, "sessions"),
    DYNAST_AGENT: stub,
  };
});
afterEach(() => {
  for (const pid of beating()) process.kill(pid, "SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

function script(name: string, text: string): string {
  const path = join(root, name);
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
}

/**
 * A command that writes a line to a file every 0.1 seconds for minutes, from itself, from a child,
 * and from one in a process group of its own. None of them ends on SIGTERM.
 */
function stubborn(name: string): string {
  const beat = script(
    `beat-${name}`,
    `#!/bin/sh
trap '' TERM HUP INT
echo $$ >> '${root}/pids-${name}'
i=0
while [ $i -lt 3000 ]; do echo beat >> '${root}/${name}'; sleep 0.1; i=$((i+1)); done
`,
  );
  return script(
    name + ".sh",
    `#!/bin/sh
trap '' TERM HUP INT
set -m
'${beat}' &
set +m
sh -c "'${beat}'; true" &
'${beat}'
`,
  );
}

const beating = () =>
  readdirSync(root)
    .filter((name) => name.startsWith("pids-"))
    .flatMap((name) => pidsOf(name.slice("pids-".length)))
    .filter(runs);
const pidsOf = (name: string) =>
  existsSync(join(root, `pids-${name}`))
    ? readFileSync(join(root, `pids-${name}`), "utf8")
        .trim()
        .split("\n")
        .map(Number)
    : [];
function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const parts = () => `
import { agent, ask, conversation, decide, graph, sh, step } from "dynast";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const root = ${JSON.stringify(root)};
const first = (what: string) => {
  const mark = root + "/first-" + what;
  if (existsSync(mark)) return false;
  writeFileSync(mark, "");
  return true;
};
const cut = () => step("cut", () => { if (first("cut")) process.kill(process.pid, "SIGKILL"); });
const nameOf = (error: unknown) => (error as Error).name;
/** Until the three of a stubborn command write. */
const started = async (name: string) => {
  while (!existsSync(root + "/pids-" + name) || readFileSync(root + "/pids-" + name, "utf8").split("\\n").length < 4) await Bun.sleep(20);
};
const lines = (name: string) => readFileSync(root + "/" + name, "utf8").length;
const pids = (name: string) => readFileSync(root + "/pids-" + name, "utf8").trim().split("\\n").map(Number);
const alive = (name: string) => pids(name).filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } }).length;
`;

function project(body: string) {
  writeFileSync(join(dir, "dynast.config.ts"), parts() + body);
}

async function dynast(args: string[], stdin = "") {
  const child = Bun.spawn([...program, ...args], {
    cwd: dir,
    env,
    stdin: new Blob([stdin]),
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

const sent = () =>
  readdirSync(join(root, "sessions"))
    .filter((name) => name.endsWith(".json"))
    .map(
      (name) =>
        JSON.parse(readFileSync(join(root, "sessions", name), "utf8"))
          .told as string[],
    );

test.each([
  ["sh", (name: string) => `sh("exec ${root}/${name}.sh", { signal })`],
  ["agent", () => `agent("Work", "x", { signal }).catch(nameOf)`],
  [
    "conversation",
    () => `conversation().agent("Work", "x", { signal }).catch(nameOf)`,
  ],
  ["decide", () => `decide("Which?", "x", ["a"], { signal }).catch(nameOf)`],
])(
  "once a stopped %s step ends, nothing of it runs or writes, and other steps go on",
  async (kind, call) => {
    env.DYNAST_AGENT = `${stub} ${stubborn("lost")}`;
    stubborn("other");
    project(`export async function work() {
      const controller = new AbortController();
      const { signal } = controller;
      const other = new AbortController();
      const beside = sh("exec ${root}/other.sh", { signal: other.signal });
      const lost = ${call("lost")};
      await started("lost"); await started("other");
      const start = performance.now();
      controller.abort();
      const result = await lost;
      const took = performance.now() - start;
      const left = alive("lost");
      const before = lines("lost");
      const otherBefore = lines("other");
      await Bun.sleep(1000);
      const report = { result, left, wrote: lines("lost") - before, inTime: took < ${IN_TIME_MS}, others: alive("other"), othersWrote: lines("other") > otherBefore };
      other.abort();
      await beside;
      return JSON.stringify(report);
    }`);
    const { out, err } = await dynast(["run", "work"]);
    const { result, ...report } = JSON.parse(out);
    expect(report).toEqual({
      left: 0,
      wrote: 0,
      inTime: true,
      others: 3,
      othersWrote: true,
    });
    expect(result).toEqual(
      kind === "sh" ? { ok: false, out: "", stopped: true } : "AbortError",
    );
    expect(err).toContain("stopped: The operation was aborted.");
    expect(err).not.toContain("✗");
    expect(beating()).toEqual([]);
  },
  TEST_MS,
);

test(
  "a graph that does not wait for the step it stopped leaves nothing behind",
  async () => {
    stubborn("lost");
    project(`export async function work() {
      const controller = new AbortController();
      void sh("exec ${root}/lost.sh", { signal: controller.signal });
      await started("lost");
      controller.abort();
      return "done";
    }`);
    expect((await dynast(["run", "work"])).out).toBe("done\n");
    expect(pidsOf("lost")).toHaveLength(3);
    expect(beating()).toEqual([]);
  },
  TEST_MS,
);

test("a signal that is aborted already starts nothing", async () => {
  env.DYNAST_AGENT = script("agent", `#!/bin/sh\ntouch '${root}/began'\n`);
  project(`export async function work() {
    const signal = AbortSignal.abort();
    const results = await Promise.all([
      sh("touch ${root}/began", { signal }),
      agent("A", "x", { signal }).catch(nameOf),
      conversation().agent("B", "x", { signal }).catch(nameOf),
      decide("C?", "x", ["a"], { signal }).catch(nameOf),
      ask("D?", ["a"], { signal }).catch(nameOf),
      ask("E?", ["a"], "or write", { signal }).catch(nameOf),
    ]);
    return JSON.stringify(results);
  }`);
  const { out, err } = await dynast(["run", "work"]);
  expect(JSON.parse(out)).toEqual([
    { ok: false, out: "", stopped: true },
    ...Array(5).fill("AbortError"),
  ]);
  expect(existsSync(join(root, "began"))).toBe(false);
  expect(err).not.toContain("1) a");
});

test("stopped questions leave the screen and the line, and the next one takes its answer", async () => {
  project(`export async function work() {
    const [shown, waiting, permission] = [new AbortController(), new AbortController(), new AbortController()];
    const gone: string[] = [];
    const note = (name: string) => (error: unknown) => void gone.push(name + " " + nameOf(error));
    const one = ask("shown?", ["a", "b"], { signal: shown.signal }).catch(note("shown"));
    const two = ask("waiting?", ["a", "b"], { signal: waiting.signal }).catch(note("waiting"));
    const three = agent("Work", "permit", { signal: permission.signal }).catch(note("permission"));
    const next = ask("next?", ["a", "b"]);
    waiting.abort();
    await two;
    shown.abort();
    await one;
    permission.abort();
    await three;
    return [...gone, await next].join();
  }`);
  const { out, err } = await dynast(["run", "work"], "b\n");
  expect(out).toBe(
    "waiting AbortError,shown AbortError,permission AbortError,b\n",
  );
  expect(err).not.toContain("▶ waiting?");
  expect(err).not.toContain("elsewhere");
});

test(
  "an agent stopped while its permission is on screen takes the question away",
  async () => {
    project(`export async function work() {
    const controller = new AbortController();
    const work = agent("Work", "permit", { signal: controller.signal }).catch(nameOf);
    await step("wait", () => Bun.sleep(3000));
    controller.abort();
    return [await work, await ask("next?", ["a", "b"])].join();
  }`);
    const child = Bun.spawn([...program, "run", "work"], {
      cwd: dir,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    let err = "";
    for await (const chunk of child.stderr) {
      err += new TextDecoder().decode(chunk);
      if (err.includes("▶ next?") && !child.killed) {
        child.stdin.write("b\n");
        child.stdin.end();
        break;
      }
    }
    expect(await new Response(child.stdout).text()).toBe("AbortError,b\n");
    expect(err).toContain("▶ Allow? tool");
    expect(err).toContain("(stopped)");
  },
  TEST_MS,
);

test.each([
  ["abort()", ""],
  ["a reason of its own", "new TooSlow('enough')"],
  ["a reason that is no error", "'enough'"],
])(
  "resume keeps the winner of a race, and the loser stopped with %s",
  async (_, reason) => {
    project(`class TooSlow extends Error { limit = 1; }
    export async function work() {
      const controller = new AbortController();
      const { signal } = controller;
      const slow = agent("Slow", "slow", { signal });
      const command = sh("sleep 120", { signal });
      const quick = (async () => {
        await step("a", () => Bun.sleep(300));
        await Bun.sleep(50);
        return step("b", () => "quick");
      })();
      const winner = await Promise.race([slow, command.then(() => "command"), quick]).catch(() => "slow threw");
      controller.abort(${reason});
      const why = await slow.catch((error) => error instanceof TooSlow ? "TooSlow " + error.limit : nameOf(error) ?? error);
      const { stopped } = await command;
      const path = [winner, why, stopped].join();
      await step("path " + path, () => {});
      await cut();
      return path;
    }`);
    await dynast(["run", "work"]);
    const { out, err } = await dynast(["resume"], "Go on\n");
    const why = {
      "abort()": "AbortError",
      "a reason of its own": "TooSlow 1",
      "a reason that is no error": "enough",
    }[_];
    expect(out).toBe(`quick,${why},true\n`);
    expect(err).toContain("↺ Slow · stop kept");
    expect(err).toContain("↺ sleep 120 · stop kept");
    expect(err).toContain(`↺ path quick,${why},true`);
  },
  TEST_MS,
);

test(
  "resume takes the path of a timeout again without waiting for it",
  async () => {
    project(`export async function work() {
    const ms = first("run") ? 500 : 600_000;
    let path = "";
    try { await agent("Slow", "slow", { signal: AbortSignal.timeout(ms) }); }
    catch (error) { path += nameOf(error); }
    const { ok, stopped } = await sh("sleep 120", { signal: AbortSignal.timeout(ms) });
    path += ok + "," + stopped;
    await step("path " + path, () => {});
    await cut();
    return path;
  }`);
    await dynast(["run", "work"]);
    const { out, err } = await dynast(["resume"], "Go on\n");
    expect(out).toBe("TimeoutErrorfalse,true\n");
    expect(err).toContain("↺ path TimeoutErrorfalse,true · result kept");
  },
  TEST_MS,
);

test("results from before a step had a signal are still of use", async () => {
  const body = (signal: string) => `export async function work() {
    const answer = await agent("Work", "hello"${signal});
    const { ok } = await sh("echo x >> ${root}/count"${signal});
    await cut();
    return answer + ok;
  }`;
  project(body(""));
  await dynast(["run", "work"]);
  project(body(", { signal: AbortSignal.abort() }"));
  const { err } = await dynast(["resume"], "Go on\n");
  expect(err).toContain("↺ Work · result kept");
  expect(readFileSync(join(root, "count"), "utf8")).toBe("x\n");
});

test(
  "a step called off because another failed runs again, when that one does",
  async () => {
    project(`export async function work() {
    const controller = new AbortController();
    const { signal } = controller;
    const steps = [
      step("fails once", async () => { await Bun.sleep(300); if (first("fail")) throw new Error("no network"); return "a"; }),
      sh("sleep 120; echo b", { signal }),
    ] as const;
    try { return JSON.stringify(await Promise.all(steps)); }
    catch (error) {
      controller.abort();
      await Promise.allSettled(steps);
      await step("clean up", () => {});
      throw error;
    }
  }`);
    const failed = await dynast(["run", "work"]);
    expect(failed.err).toContain("no network");
    const child = Bun.spawn([...program, "resume"], {
      cwd: dir,
      env,
      stdin: new Blob(["Go on\n"]),
      stdout: "ignore",
      stderr: "pipe",
    });
    let err = "";
    for await (const chunk of child.stderr) {
      err += new TextDecoder().decode(chunk);
      if (err.includes("✓ fails once")) break;
    }
    child.kill();
    await child.exited;
    expect(err).toContain("▶ sleep 120; echo b");
    expect(err).not.toContain("stop kept");
  },
  TEST_MS,
);

const stopThenAsk = `export async function work() {
  const talk = conversation();
  await talk.agent("Never sent", "never sent", { signal: AbortSignal.abort() }).catch(nameOf);
  await talk.agent("One", "hello");
  await talk.agent("Two", "slow two", { signal: AbortSignal.timeout(1500) }).catch(nameOf);
  await talk.agent("Three", "slow three", { signal: AbortSignal.timeout(1500) }).catch(nameOf);
  await step("between", () => {});
  if (process.env.CUT) await cut();
  return talk.agent("Four", "units c 1");
}`;

/** The requests that a prompt tells of, before the request of its own. */
const toldOf = (prompt: string | undefined) =>
  [...(prompt ?? "").matchAll(/<asked>\n(.*?)\n<\/asked>/g)].map(
    ([, request]) => request,
  );

test.each([
  ["goes on in the same session", "", "resume,load", 1],
  ["is told all of it, when the agent cannot go on", "", "none", 4],
  ["goes on in it after a resume", "1", "resume,load", 1],
])(
  "after stopped requests, the conversation %s, and the agent hears of each stop once",
  async (_, cut, can, sessions) => {
    env.STUB_CAN = can;
    env.CUT = cut;
    project(stopThenAsk);
    if (cut) await dynast(["run", "work"]);
    const { code } = await dynast(
      [...(cut ? ["resume"] : ["run", "work"])],
      "Go on\n",
    );
    expect(code).toBe(0);
    expect(sent()).toHaveLength(sessions);
    const prompts = sent().flat();
    const endingWith = (request: string) =>
      prompts.find((text) => text.endsWith(request));
    expect(prompts).toContain("hello");
    expect(prompts.some((text) => text.includes("never sent"))).toBe(false);
    const earlier = can === "none" ? ["hello"] : [];
    expect(toldOf(endingWith("slow three"))).toEqual([...earlier, "slow two"]);
    expect(toldOf(endingWith("units c 1"))).toEqual(
      can === "none" ? ["hello", "slow two", "slow three"] : ["slow three"],
    );
  },
  TEST_MS,
);

test("the chart shows where a stop leads, and mistakes after it are found", async () => {
  project(`export async function byResult() {
    const { ok, stopped } = await sh("test", { signal: AbortSignal.timeout(1000) });
    if (stopped) await sh("too slow"); else if (!ok) await sh("fix");
  }
  export async function byName() {
    try { await agent("Work", "x", { signal: AbortSignal.timeout(1000) }); }
    catch (error) {
      if (nameOf(error) !== "TimeoutError") throw error;
      await sh("out of time");
      (undefined as any).mistake;
    }
  }
  class Enough extends Error {}
  export async function byClass() {
    const controller = new AbortController();
    const slow = agent("Slow", "x", { signal: controller.signal });
    controller.abort(new Enough());
    try { await slow; } catch (error) { if (error instanceof Enough) await sh("enough"); else throw error; }
  }`);
  const { out, err, code } = await dynast(["check"]);
  expect(out).toMatch(/-- "ok: false" --> n\d+\["fix"\]/);
  expect(out).toMatch(/-- "stopped" --> n\d+\["too slow"\]/);
  expect(out).toMatch(/-\. "stopped" \.-> n\d+\["out of time"\]/);
  expect(out).toMatch(/-\. "stopped" \.-> n\d+\["enough"\]/);
  expect(err).toContain("error: byName:");
  expect(code).toBe(1);
});
