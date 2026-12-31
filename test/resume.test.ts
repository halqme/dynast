import { afterEach, beforeEach, expect, test } from "bun:test";
import {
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

let root = "";
let dir = "";
let env: Record<string, string | undefined> = {};

/** The parts of every graph here. What they count and wait for is outside the project folder. */
const parts = () => `
import { agent, ask, conversation, decide, git, graph, sh, step } from "dynast";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const outside = ${JSON.stringify(root)};
const ran = (what: string) => appendFileSync(outside + "/ran", what + "\\n");
const first = (what: string) => {
  const mark = outside + "/first-" + what;
  if (existsSync(mark)) return false;
  writeFileSync(mark, "");
  return true;
};
const die = () => process.kill(process.pid, "SIGKILL");
const put = (name: string, text: string) =>
  step("put " + name, () => { ran(name); writeFileSync(name, text); return text; });
`;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "dynast-resume-")));
  dir = join(root, "project");
  mkdirSync(dir);
  env = {
    ...process.env,
    XDG_STATE_HOME: join(root, "state"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    DYNAST_AGENT: `${stub} ${join(root, "agent")}`,
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(...args: string[]) {
  const child = Bun.spawnSync(["git", "-C", dir, ...args], { env });
  if (!child.success) throw new Error(child.stderr.toString());
  return child.stdout.toString().trimEnd();
}

function project(body: string, { inGit = true } = {}) {
  writeFileSync(join(dir, "dynast.config.ts"), parts() + body);
  if (!inGit) return;
  if (!existsSync(join(dir, ".git"))) {
    run("init", "--quiet", "--initial-branch=main");
    run("config", "user.name", "Test");
    run("config", "user.email", "test@example.com");
  }
  run("add", "-A");
  run("commit", "--quiet", "--allow-empty", "-m", "project");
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

const sessions = () => {
  const folder = join(root, "state", "dynast", dir);
  return existsSync(folder) ? readdirSync(folder).sort() : [];
};
const ran = () =>
  existsSync(join(root, "ran"))
    ? readFileSync(join(root, "ran"), "utf8").trim().split("\n")
    : [];
const read = (name: string) => readFileSync(join(dir, name), "utf8");

test("resume keeps the results of finished steps, and goes on from the one that was cut off", async () => {
  project(`export default async function change(request: string) {
    const a = await put("a.txt", request);
    const b = await step("cut", () => { ran("cut"); if (first("cut")) die(); return a + "!"; });
    await put("c.txt", b);
    return b;
  }`);
  expect((await dynast(["run", "a whole request"])).code).not.toBe(0);
  expect(ran()).toEqual(["a.txt", "cut"]);

  const { out, err, code } = await dynast(["resume"]);
  expect({ out, code }).toEqual({ out: "a whole request!\n", code: 0 });
  expect(ran()).toEqual(["a.txt", "cut", "cut", "c.txt"]);
  expect(err).toContain("put a.txt");
  expect(err).not.toContain("?");
});

const partial = `export async function work() {
  await put("a.txt", "a");
  await step("cut", () => {
    ran("cut");
    if (first("cut")) { writeFileSync("a.txt", "half"); writeFileSync("half.txt", "half"); die(); }
  });
  return existsSync("half.txt") ? "half" : "clean";
}`;

test("when the files differ from the last finished step, a person can put them back", async () => {
  project(partial);
  writeFileSync(join(dir, "staged.txt"), "staged");
  run("add", "staged.txt");
  await dynast(["run", "work"]);
  expect(read("half.txt")).toBe("half");

  const { out, err, code } = await dynast(["resume"], "Restore\n");
  expect({ out, code }).toEqual({ out: "clean\n", code: 0 });
  expect(read("a.txt")).toBe("a");
  expect(existsSync(join(dir, "half.txt"))).toBe(false);
  expect(run("diff", "--cached", "--name-only")).toBe("staged.txt");
  expect(err).toContain("half.txt");

  // What was there before is not lost: its ID is printed.
  const kept = (err.match(/\b[0-9a-f]{40}\b/g) ?? []).filter(
    (id) =>
      Bun.spawnSync(["git", "-C", dir, "cat-file", "-e", `${id}:half.txt`])
        .success,
  );
  expect(kept.length).toBeGreaterThan(0);
});

test("when the files differ, a person can go on with them as they are", async () => {
  project(partial);
  await dynast(["run", "work"]);
  const { out, code } = await dynast(["resume"], "Go on\n");
  expect({ out, code }).toEqual({ out: "half\n", code: 0 });
  expect(read("a.txt")).toBe("half");
});

test("when the files differ, a person can stop, and resume later", async () => {
  project(partial);
  await dynast(["run", "work"]);
  await dynast(["resume"], "Stop\n");
  expect(ran()).toEqual(["a.txt", "cut"]);
  expect(read("a.txt")).toBe("half");
  expect((await dynast(["resume"], "Restore\n")).out).toBe("clean\n");
});

test("the files are not touched when nobody can answer", async () => {
  project(partial);
  await dynast(["run", "work"]);
  expect((await dynast(["resume"])).code).toBe(1);
  expect(ran()).toEqual(["a.txt", "cut"]);
  expect(read("a.txt")).toBe("half");
});

test("a commit made since is shown, and never undone", async () => {
  project(`export async function work() {
    await put("a.txt", "a");
    await step("cut", () => { ran("cut"); if (first("cut")) die(); });
  }`);
  await dynast(["run", "work"]);
  run("commit", "--quiet", "--allow-empty", "-m", "by hand");
  const head = run("rev-parse", "HEAD");
  const stopped = await dynast(["resume"], "Stop\n");
  expect(stopped.err).toContain("HEAD");
  expect(ran()).toEqual(["a.txt", "cut"]);
  expect((await dynast(["resume"], "Go on\n")).code).toBe(0);
  expect(run("rev-parse", "HEAD")).toBe(head);
});

test("a step added to the graph makes the steps after it run again", async () => {
  const graph = (added: string) => `export async function work() {
    await put("a.txt", "a");
    ${added}
    await put("b.txt", "b");
    await step("cut", () => { if (first("cut")) die(); });
  }`;
  project(graph(""));
  await dynast(["run", "work"]);
  expect(ran()).toEqual(["a.txt", "b.txt"]);
  project(graph(`await put("new.txt", "new");`));
  expect((await dynast(["resume"], "Go on\n")).code).toBe(0);
  expect(ran()).toEqual(["a.txt", "b.txt", "new.txt", "b.txt"]);
});

test("a step whose body was edited runs again", async () => {
  const graph = (text: string) => `export async function work() {
    const a = await step("make", () => { ran("make"); return "${text}"; });
    await step("cut", () => { if (first("cut")) die(); });
    return a;
  }`;
  project(graph("old"));
  await dynast(["run", "work"]);
  project(graph("new"));
  expect((await dynast(["resume"], "Go on\n")).out).toBe("new\n");
  expect(ran()).toEqual(["make", "make"]);
});

test("an agent is not asked again, unless its request changed", async () => {
  writeFileSync(
    join(root, "agent"),
    `#!/bin/sh\necho "agent" >> "${root}/ran"\necho "answer:$1"`,
    { mode: 0o755 },
  );
  const graph = (request: string) => `export async function work() {
    const answer = await agent("Do it", "${request}");
    await step("cut", () => { if (first("cut" + answer)) die(); });
    return answer;
  }`;
  project(graph("one"));
  await dynast(["run", "work"]);
  expect((await dynast(["resume"])).out).toBe("answer:one\n");
  expect(ran()).toEqual(["agent"]);

  rmSync(join(root, "first-cutanswer:one"));
  await dynast(["run", "work"]);
  project(graph("two"));
  await dynast(["resume"], "Go on\n");
  expect(ran()).toEqual(["agent", "agent", "agent"]);
});

test("of parallel steps, only those that were cut off run again", async () => {
  project(`export async function work() {
    const cut = async () => {
      await step("cut", async () => {
        ran("cut");
        if (!first("cut")) return;
        while (!existsSync("three.txt")) await Bun.sleep(5);
        await Bun.sleep(300);
        die();
      });
      await put("after.txt", "after");
    };
    const long = async () => {
      await put("one.txt", "1");
      await put("two.txt", "2");
      await put("three.txt", "3");
    };
    await Promise.all([cut(), long()]);
  }`);
  await dynast(["run", "work"]);
  expect((await dynast(["resume"])).code).toBe(0);
  expect(ran()).toEqual([
    "cut",
    "one.txt",
    "two.txt",
    "three.txt",
    "cut",
    "after.txt",
  ]);
});

test("while a step runs again, what finished beside it comes back, and what follows it runs", async () => {
  const graph = (request: string) => `export async function work() {
    const fails = async () => {
      await step("fails", ${request}() => { ran("fails"); if (first("fails")) throw new Error("no network"); return Bun.sleep(300); });
      await put("after.txt", "after");
    };
    const long = async () => {
      await put("one.txt", "1");
      await put("two.txt", "2");
    };
    const both = [fails(), long()];
    await Promise.allSettled(both);
    await Promise.all(both);
    await put("last.txt", "last");
    await step("cut", () => { if (first("cut")) die(); });
  }`;
  project(graph(""));
  await dynast(["run", "work"]);
  await dynast(["resume"]);
  const once = [
    "fails",
    "one.txt",
    "two.txt",
    "fails",
    "after.txt",
    "last.txt",
  ];
  expect(ran()).toEqual(once);

  project(graph("async "));
  expect((await dynast(["resume"], "Go on\n")).code).toBe(0);
  expect(ran()).toEqual([...once, "fails", "after.txt", "last.txt"]);
});

test("what follows a new step runs again, also when resumes were cut off in the new step", async () => {
  const graph = (added: string) => `export async function work() {
    ${added}
    await put("after.txt", "after");
    await step("cut", () => { if (first("cut")) die(); });
  }`;
  project(graph(""));
  await dynast(["run", "work"]);
  project(
    graph(
      `await step("new", () => { ran("new"); if (first("new") || first("new again")) die(); });`,
    ),
  );
  for (let at = 0; at < 3; at++) await dynast(["resume"], "Go on\n");
  expect(ran()).toEqual(["after.txt", "new", "new", "new", "after.txt"]);
});

test("a step that failed and stopped the graph runs again", async () => {
  project(`export async function work() {
    await put("a.txt", "a");
    return step("fails once", () => { ran("try"); if (first("fail")) throw new Error("no network"); return "worked"; });
  }`);
  expect((await dynast(["run", "work"])).code).toBe(1);
  expect((await dynast(["resume"])).out).toBe("worked\n");
  expect(ran()).toEqual(["a.txt", "try", "try"]);
});

test("a failure that the graph went on from is kept, as its results are", async () => {
  project(`export async function work() {
    const why = await step("fails", () => { ran("fails"); throw new Error("no network"); }).catch((error) => error.message);
    const checked = await sh("echo sh >> " + outside + "/ran; echo told; exit 1");
    await step("cut", () => { if (first("cut")) die(); });
    return why + " " + checked.ok + " " + checked.out;
  }`);
  await dynast(["run", "work"]);
  expect((await dynast(["resume"])).out).toBe("no network false told\n");
  expect(ran()).toEqual(["fails", "sh"]);
});

test("results come back as they were, and one that cannot be kept is made again", async () => {
  project(`class Own { constructor(readonly n: number) {} twice() { return this.n * 2; } }
  export async function work() {
    const plain = await step("plain", () => { ran("plain"); return { none: undefined, when: new Date(5), map: new Map([["k", 1]]) }; });
    const nothing = await step("nothing", () => { ran("nothing"); });
    const own = await step("own", () => { ran("own"); return new Own(21); });
    await step("cut", () => { if (first("cut")) die(); });
    return [plain.when.getTime(), plain.map.get("k"), "none" in plain, nothing, own.twice()].join(" ");
  }`);
  await dynast(["run", "work"]);
  expect((await dynast(["resume"])).out).toBe("5 1 true  42\n");
  expect(ran()).toEqual(["plain", "nothing", "own", "own"]);
});

test("steps with the same name in a loop, and in a graph inside, keep their own results", async () => {
  project(`const part = graph("Part", async (n: number) => {
    return step("count", () => { ran("count" + n); return n; });
  });
  export async function work() {
    const seen: number[] = [];
    for (let n = 1; n <= 3; n++) seen.push(await part(n));
    await step("cut", () => { if (first("cut")) die(); });
    return seen.join(",");
  }`);
  await dynast(["run", "work"]);
  expect((await dynast(["resume"])).out).toBe("1,2,3\n");
  expect(ran()).toEqual(["count1", "count2", "count3"]);
});

test("a run can be cut off and resumed more than once", async () => {
  project(`export async function work() {
    await put("a.txt", "a");
    await step("cut 1", () => { if (first("1")) die(); });
    await put("b.txt", "b");
    await step("cut 2", () => { if (first("2")) die(); });
    return put("c.txt", "c");
  }`);
  await dynast(["run", "work"]);
  expect((await dynast(["resume"])).code).not.toBe(0);
  expect((await dynast(["resume"])).out).toBe("c\n");
  expect(ran()).toEqual(["a.txt", "b.txt", "c.txt"]);
});

test("a snapshot from before the cut still tells which changes are the graph's", async () => {
  project(`export async function work() {
    const before = await git.snapshot();
    await put("agent.txt", "agent");
    await step("cut", () => { if (first("cut")) die(); });
    const changes = await git.changesSince(before);
    await git.commit(changes, { title: "work" });
    return changes.files.map((file) => file.path).join();
  }`);
  writeFileSync(join(dir, "mine.txt"), "unfinished");
  await dynast(["run", "work"]);
  expect((await dynast(["resume"])).out).toBe("agent.txt\n");
  expect(run("status", "--porcelain")).toBe("?? mine.txt");
});

test("a finished run is not resumed, and an older one can be named", async () => {
  project(`export async function work() {
    await put("a.txt", "a");
    await step("cut", () => { if (first("cut")) die(); });
    return "finished";
  }
  export async function other() { await put("b.txt", "b"); }`);
  await dynast(["run", "work"]);
  const [older] = sessions();
  await dynast(["run", "other"]);
  const { err, code } = await dynast(["resume"]);
  expect(code).toBe(1);
  expect(err).toContain(older!);
  expect(ran()).toEqual(["a.txt", "b.txt"]);

  const named = await dynast(["resume", older!], "Go on\n");
  expect({ out: named.out, code: named.code }).toEqual({
    out: "finished\n",
    code: 0,
  });
  expect(ran()).toEqual(["a.txt", "b.txt"]);
});

test("without a run to resume, or with a name that is not one, it says so", async () => {
  project(`export async function work() {}`);
  const none = await dynast(["resume"]);
  expect(none.code).toBe(1);
  expect(none.err).toContain("no run");
  const wrong = await dynast(["resume", "no-such-run"]);
  expect(wrong.code).toBe(1);
  expect(wrong.err).toContain("no-such-run");
});

test("a run that still goes on is not resumed", async () => {
  project(`export async function work() {
    await step("wait", async () => { ran("wait"); await Bun.sleep(60_000); });
  }`);
  const child = Bun.spawn([...program, "run", "work"], {
    cwd: dir,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    while (ran().length === 0) await Bun.sleep(20);
    const { err, code } = await dynast(["resume"]);
    expect(code).toBe(1);
    expect(err).toContain(String(child.pid));
    expect(ran()).toEqual(["wait"]);
  } finally {
    child.kill();
    await child.exited;
  }
});

test("a command that outlived the run is named, and nothing runs beside it", async () => {
  project(`export async function work() {
    await put("a.txt", "a");
    await sh("echo $$ > " + outside + "/pid; sleep 61; true");
  }`);
  const child = Bun.spawn([...program, "run", "work"], {
    cwd: dir,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const pidFile = join(root, "pid");
  while (!existsSync(pidFile) || !readFileSync(pidFile, "utf8").trim())
    await Bun.sleep(20);
  const pid = Number(readFileSync(pidFile, "utf8"));
  const children = Bun.spawnSync(["pgrep", "-P", String(pid)])
    .stdout.toString()
    .trim()
    .split("\n")
    .map(Number);
  child.kill("SIGKILL");
  await child.exited;
  try {
    const { err, code } = await dynast(["resume"]);
    expect(code).toBe(1);
    expect(err).toContain(String(pid));
  } finally {
    for (const each of [pid, ...children]) if (each) process.kill(each);
  }
});

test("outside Git, a person is told that the files cannot be compared", async () => {
  project(
    `export async function work() {
    await put("a.txt", "a");
    await step("cut", () => { ran("cut"); if (first("cut")) die(); });
    return "done";
  }`,
    { inGit: false },
  );
  await dynast(["run", "work"]);
  await dynast(["resume"], "Stop\n");
  expect(ran()).toEqual(["a.txt", "cut"]);
  const { out, err } = await dynast(["resume"], "Go on\n");
  expect(out).toBe("done\n");
  expect(err).toContain("Git");
  expect(ran()).toEqual(["a.txt", "cut", "cut"]);
});

const besideCut = `export async function work() {
  const cut = async () => {
    await step("cut", async () => {
      ran("cut");
      if (!first("cut")) return;
      writeFileSync("half.txt", "half");
      while (!existsSync("two.txt")) await Bun.sleep(5);
      await Bun.sleep(300);
      die();
    });
  };
  const beside = async () => {
    await put("one.txt", "1");
    await put("two.txt", "2");
  };
  await Promise.all([cut(), beside()]);
}`;

test("stopping at the question loses no result of parallel steps", async () => {
  project(besideCut);
  await dynast(["run", "work"]);
  writeFileSync(join(dir, "mine.txt"), "mine");
  await dynast(["resume"], "Stop\n");
  await dynast(["resume"], "Stop\n");
  expect((await dynast(["resume"], "Go on\n")).code).toBe(0);
  expect(ran()).toEqual(["cut", "one.txt", "two.txt", "cut"]);
});

test("half-done work that a finished step's record may hold is told", async () => {
  project(besideCut);
  await dynast(["run", "work"]);
  const { err, code } = await dynast(["resume"]);
  expect(code).toBe(0);
  expect(err).toMatch(/“cut” was cut off while other steps/);

  project(partial);
  for (const mark of ["first-cut", "ran"]) rmSync(join(root, mark));
  await dynast(["run", "work"]);
  const alone = await dynast(["resume"], "Restore\n");
  expect(alone.err).not.toContain("while other steps");
});

test("of several graphs that one session ran, the last one is resumed", async () => {
  project(`export async function work(which: string) {
    await put(which + ".txt", which);
    await step("cut", () => { if (which === "second" && first("cut")) die(); });
    return which;
  }`);
  await dynast(["run", "work", "first"]);
  await dynast(["run", "work", "second"]);
  // The request box and the chat run graph after graph in one session, whose file holds them all.
  const [one, two] = sessions().map((session) =>
    join(root, "state", "dynast", dir, session, "results.jsonl"),
  );
  writeFileSync(two!, readFileSync(one!, "utf8") + readFileSync(two!, "utf8"));
  expect((await dynast(["resume"])).out).toBe("second\n");
  expect(ran()).toEqual(["first.txt", "second.txt"]);
});

test("half-done work is told again when the resume was cut off in the same step", async () => {
  project(
    besideCut.replace(
      `if (!first("cut")) return;`,
      `if (!first("cut")) { if (first("again")) die(); return; }`,
    ),
  );
  await dynast(["run", "work"]);
  expect((await dynast(["resume"])).code).not.toBe(0);
  const { err, code } = await dynast(["resume"]);
  expect(code).toBe(0);
  expect(err).toMatch(/“cut” was cut off while other steps/);
  expect(ran()).toEqual(["cut", "one.txt", "two.txt", "cut", "cut"]);
});

test("a step that failed inside another step runs again, with the step around it", async () => {
  project(`export async function work() {
    await put("a.txt", "a");
    return step("outer", () => step("inner", () => { ran("try"); if (first("fail")) throw new Error("no network"); return "worked"; }));
  }`);
  expect((await dynast(["run", "work"])).code).toBe(1);
  expect((await dynast(["resume"])).out).toBe("worked\n");
  expect(ran()).toEqual(["a.txt", "try", "try"]);
});

test("a failure that the graph turned into one of its own runs again", async () => {
  project(`export async function work() {
    const why = await step("caught", () => { ran("caught"); throw new Error("gone on from"); }).catch((error) => error.message);
    try {
      return why + " " + await step("build", () => { ran("build"); if (first("build")) throw new Error("no network"); return "built"; });
    } catch (error) {
      throw new Error("The build failed: " + (error as Error).message);
    }
  }`);
  const failed = await dynast(["run", "work"]);
  expect(failed.code).toBe(1);
  expect(failed.err).toContain("The build failed: no network");
  expect((await dynast(["resume"])).out).toBe("gone on from built\n");
  expect(ran()).toEqual(["caught", "build", "build"]);
});

test("a command that a step left in the background is named after kill -9", async () => {
  project(`export async function work() {
    await sh("(sh -c 'echo $$ > " + outside + "/pid; while :; do echo x >> " + outside + "/f; sleep 1; done') >/dev/null 2>&1 &");
    await step("cut", () => { ran("cut"); if (first("cut")) die(); });
  }`);
  await dynast(["run", "work"]);
  const pid = Number(readFileSync(join(root, "pid"), "utf8"));
  try {
    const { err, code } = await dynast(["resume"]);
    expect(code).toBe(1);
    expect(err).toContain(String(pid));
    expect(ran()).toEqual(["cut"]);
  } finally {
    process.kill(pid);
  }
});

test("a run is not resumed twice at once", async () => {
  project(`export async function work() {
    await put("a.txt", "a");
    await step("cut", async () => {
      ran("cut");
      if (first("cut")) die();
      while (!existsSync(outside + "/go")) await Bun.sleep(20);
    });
    return "done";
  }`);
  await dynast(["run", "work"]);
  const [first] = sessions();
  const resuming = Bun.spawn([...program, "resume"], {
    cwd: dir,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    while (ran().length < 3) await Bun.sleep(20);
    const again = await dynast(["resume", first!]);
    expect(again.code).toBe(1);
    expect(again.err).toContain(sessions()[1]!);
    expect(ran()).toEqual(["a.txt", "cut", "cut"]);
  } finally {
    writeFileSync(join(root, "go"), "");
    expect(await new Response(resuming.stdout).text()).toBe("done\n");
  }
}, 20_000);

test("a Buffer, an object without a prototype, and a subclass of Error come back as they were", async () => {
  project(`class Own extends Error { name = "Own"; }
  export async function work() {
    const bytes = await step("bytes", () => { ran("bytes"); return Buffer.from("hi"); });
    const bare = await step("bare", () => { ran("bare"); return Object.assign(Object.create(null), { a: 1 }); });
    const own = await step("own", () => { ran("own"); throw new Own("mine"); }).catch((error) => error);
    await step("cut", () => { if (first("cut")) die(); });
    return [Buffer.isBuffer(bytes), Object.getPrototypeOf(bare) === null, own instanceof Own].join(" ");
  }`);
  await dynast(["run", "work"]);
  expect((await dynast(["resume"])).out).toBe("true true true\n");
});

test("a run that a resume finished is not offered again", async () => {
  project(`export async function work() {
    await put("a.txt", "a");
    await step("cut", () => { if (first("cut")) die(); });
    return "finished";
  }`);
  await dynast(["run", "work"]);
  const [cut] = sessions();
  expect((await dynast(["resume"])).out).toBe("finished\n");
  const next = await dynast(["resume"]);
  expect(next.code).toBe(1);
  expect(next.err).not.toContain(`dynast resume ${cut}`);
  const named = await dynast(["resume", cut!]);
  expect(named.code).toBe(1);
  expect(ran()).toEqual(["a.txt"]);
});

test("the printed command brings back the files as they were before Restore", async () => {
  project(partial);
  await dynast(["run", "work"]);
  rmSync(join(dir, "a.txt"));
  const { err } = await dynast(["resume"], "Restore\n");
  expect(read("a.txt")).toBe("a");
  const at = err
    .split("\n")
    .findIndex((line) => line.includes("bring them back"));
  const after = err.split("\n").slice(at + 1);
  const lines = after.slice(
    0,
    after.findIndex((line) => !line.startsWith("  ")),
  );
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines)
    expect(Bun.spawnSync(["sh", "-c", line], { cwd: dir, env }).success).toBe(
      true,
    );
  expect(existsSync(join(dir, "a.txt"))).toBe(false);
  expect(read("half.txt")).toBe("half");
});

test("a graph inside a graph, given something else, runs its steps again", async () => {
  project(`const part = graph("Part", async (n: number) => step("count", () => { ran("count" + n); return n; }));
  export async function work() {
    const got = await part(existsSync(outside + "/two") ? 2 : 1);
    await step("cut", () => { if (first("cut")) die(); });
    return "got " + got;
  }`);
  await dynast(["run", "work"]);
  writeFileSync(join(root, "two"), "");
  expect((await dynast(["resume"])).out).toBe("got 2\n");
  expect(ran()).toEqual(["count1", "count2"]);
});

test("outside Git, half-done work that a finished step's record may hold is told", async () => {
  project(besideCut, { inGit: false });
  await dynast(["run", "work"]);
  const { err } = await dynast(["resume"], "Go on\n");
  expect(err).toMatch(/“cut” was cut off while other steps/);
});

test("once a resume finished the run, another resume of that run is not resumed or offered", async () => {
  project(`export async function work() {
    await put("a.txt", "a");
    await step("cut", () => { ran("cut"); if (!existsSync(outside + "/go")) die(); });
    return "finished";
  }`);
  await dynast(["run", "work"]);
  const [cut] = sessions();
  await dynast(["resume"]);
  writeFileSync(join(root, "go"), "");
  expect((await dynast(["resume", cut!], "Go on\n")).out).toBe("finished\n");
  const [, sibling, finisher] = sessions();
  const next = await dynast(["resume"]);
  expect(next.code).toBe(1);
  expect(next.err).not.toContain(`dynast resume ${sibling}`);
  const named = await dynast(["resume", sibling!]);
  expect(named.code).toBe(1);
  expect(named.err).toContain(finisher!);
  expect(ran()).toEqual(["a.txt", "cut", "cut", "cut"]);
});

test("a failure given again while no step ran is named, and runs again once the graph's error has it as cause", async () => {
  const work = (cause: string) => `export async function work() {
    try {
      return await step("build", () => { ran("build"); if (!existsSync(outside + "/fixed")) throw new Error("no network"); return "built"; });
    } catch (error) {
      await step("note", () => {});
      throw new Error("The build failed"${cause});
    }
  }`;
  project(work(""));
  await dynast(["run", "work"]);
  writeFileSync(join(root, "fixed"), "");
  const again = await dynast(["resume"]);
  expect(again.code).toBe(1);
  expect(again.err).toContain("{ cause: error }");
  expect(again.err).toContain("“build”");
  project(work(", { cause: error }"));
  const marked = await dynast(["resume"], "Go on\n");
  expect(marked.err).toContain("the next dynast resume runs “build” again");
  expect((await dynast(["resume"], "Go on\n")).out).toBe("built\n");
  expect(ran()).toEqual(["build", "build"]);
});

function keepSessions(can = "resume,load") {
  const folder = join(root, "sessions");
  mkdirSync(folder, { recursive: true });
  env = {
    ...env,
    DYNAST_AGENT: stub,
    STUB_SESSIONS: folder,
    STUB_CAN: can,
  };
  return {
    done: () =>
      existsSync(join(folder, "done"))
        ? readFileSync(join(folder, "done"), "utf8").trim().split("\n")
        : [],
    ids: () =>
      readdirSync(folder)
        .filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -".json".length)),
  };
}

const oneAgent = (request: string) => `export async function work() {
  return await agent("Do it", "${request}");
}`;

test("an agent step that was cut off goes on with its conversation, and does nothing twice", async () => {
  const agent = keepSessions();
  project(oneAgent("units a 3 2 die"));
  expect((await dynast(["run", "work"])).code).not.toBe(0);
  expect(agent.done()).toEqual(["a1", "a2"]);

  const { out, err, code } = await dynast(["resume"], "Go on\n");
  const [id] = agent.ids();
  expect({ out, code }).toEqual({ out: `a done in ${id}\n`, code: 0 });
  expect(agent.done()).toEqual(["a1", "a2", "a3"]);
  expect(agent.ids()).toHaveLength(1);
  expect(err).toContain("↻ Do it · goes on with its conversation");
  expect(err).toContain("goes on with its conversation and its half-done work");
  expect(err).toContain("begins again in a new conversation");
});

test("session/load goes on too, and what it sends again is neither shown nor the answer", async () => {
  const agent = keepSessions("load");
  project(oneAgent("units a 3 2 die"));
  await dynast(["run", "work"]);
  const { out, err } = await dynast(["resume"], "Go on\n");
  expect(out).toBe(`a done in ${agent.ids()[0]}\n`);
  expect(agent.done()).toEqual(["a1", "a2", "a3"]);
  expect(err).toContain("goes on with its conversation");
  expect(err).toContain("turn 2 said");
  expect(err).not.toContain("turn 1 said");
  expect(err).not.toContain("units a 3 2 die");
});

test("an agent step that failed and stopped the graph goes on with its conversation", async () => {
  const agent = keepSessions();
  project(oneAgent("units a 3 2 fail"));
  const failed = await dynast(["run", "work"]);
  expect(failed.code).not.toBe(0);
  expect(failed.err).toContain("the usage limit was reached");
  const { out, err } = await dynast(["resume"], "Go on\n");
  expect(out).toBe(`a done in ${agent.ids()[0]}\n`);
  expect(agent.done()).toEqual(["a1", "a2", "a3"]);
  expect(err).toContain("goes on with its conversation");
});

test("after Restore, an agent step begins again, as its conversation tells of work taken away", async () => {
  const agent = keepSessions();
  project(oneAgent("units a 3 2 die"));
  await dynast(["run", "work"]);
  const { code, err } = await dynast(["resume"], "Restore\n");
  expect(code).toBe(0);
  expect(err).toContain("↻ Do it · begins again: Restore took away");
  expect(agent.done()).toEqual(["a1", "a2", "a1", "a2", "a3"]);
  expect(agent.ids()).toHaveLength(2);
  expect(read("work-a.txt")).toBe("a1\na2\na3\n");
});

test.each<[string, (agent: ReturnType<typeof keepSessions>) => void]>([
  ["its agent is now", () => (env.DYNAST_AGENT = `env ${stub}`)],
  ["the agent cannot go on with a conversation", () => (env.STUB_CAN = "none")],
  ["the agent is now other, not stub", () => (env.STUB_NAME = "other")],
  [
    "the agent could not go on with it: Resource not found",
    (agent) =>
      agent.ids().forEach((id) => rmSync(join(root, "sessions", `${id}.json`))),
  ],
])(
  "an agent step begins again when %s, and the resume still finishes",
  async (why, change) => {
    const agent = keepSessions();
    project(oneAgent("units a 2 1 die"));
    await dynast(["run", "work"]);
    change(agent);
    const { out, err, code } = await dynast(["resume"], "Go on\n");
    expect({ code }).toEqual({ code: 0 });
    expect(out).toStartWith("a done in");
    expect(err).toContain(`↻ Do it · begins again: ${why}`);
    expect(agent.done()).toEqual(["a1", "a1", "a2"]);
  },
);

test("a run recorded before conversations were kept begins its agent step again", async () => {
  const agent = keepSessions();
  project(oneAgent("units a 3 2 die"));
  await dynast(["run", "work"]);
  const [session] = sessions();
  const results = join(root, "state", "dynast", dir, session!, "results.jsonl");
  const lines = readFileSync(results, "utf8").split("\n");
  writeFileSync(
    results,
    lines.filter((line) => !line.includes('"type":"session"')).join("\n"),
  );
  const { out, err, code } = await dynast(["resume"], "Go on\n");
  expect({ code }).toEqual({ code: 0 });
  expect(out).toStartWith("a done in");
  expect(err).not.toContain("↻");
  expect(agent.done()).toEqual(["a1", "a2", "a1", "a2", "a3"]);
});

test("a resume that was cut off goes on with the same conversation when it is resumed", async () => {
  const agent = keepSessions();
  project(oneAgent("units a 5 2,4 die"));
  await dynast(["run", "work"]);
  const cut = await dynast(["resume"], "Go on\n");
  expect(cut.code).not.toBe(0);
  expect(cut.err).toContain("goes on with its conversation");
  expect(agent.done()).toEqual(["a1", "a2", "a3", "a4"]);
  const { out, err } = await dynast(["resume"], "Go on\n");
  expect(err).toContain("goes on with its conversation");
  expect(agent.ids()).toHaveLength(1);
  expect(out).toBe(`a done in ${agent.ids()[0]}\n`);
  expect(agent.done()).toEqual(["a1", "a2", "a3", "a4", "a5"]);
});

test("agent steps side by side each go on with their own conversation", async () => {
  const agent = keepSessions();
  project(`export async function work() {
    const answers = await Promise.all([
      agent("A", "units a 3 2 die"),
      agent("B", "units b 6"),
    ]);
    return answers.map((answer) => answer.split(" ").at(-1)).join(" ");
  }`);
  await dynast(["run", "work"]);
  const { out, err, code } = await dynast(["resume"], "Go on\n");
  expect(code).toBe(0);
  expect(err).toContain("↻ A · goes on with its conversation");
  expect(err).toContain("↻ B · goes on with its conversation");
  const ids = out.trim().split(" ");
  expect(new Set(ids).size).toBe(2);
  expect(agent.ids().sort()).toEqual([...ids].sort());
  const done = agent.done();
  expect(done.toSorted()).toEqual([
    "a1",
    "a2",
    "a3",
    "b1",
    "b2",
    "b3",
    "b4",
    "b5",
    "b6",
  ]);
});

test("an agent that gave its answer in the fields before it was cut off gives it again", async () => {
  keepSessions();
  const submit = JSON.stringify({
    inputs: [{ summary: "all done" }],
    die: true,
  });
  project(`export async function work() {
    const { summary } = await agent("Sum up", ${JSON.stringify(`submit ${submit}`)}, {
      fields: { summary: "What was done" },
    });
    return summary;
  }`);
  expect((await dynast(["run", "work"])).code).not.toBe(0);
  const { out, err, code } = await dynast(["resume"]);
  expect({ out, code }).toEqual({ out: "all done\n", code: 0 });
  expect(err).toContain("↻ Sum up · goes on with its conversation");
});

test("an agent step that finished is not asked again, and its conversation stays as it was", async () => {
  const agent = keepSessions();
  project(`export async function work() {
    const answer = await agent("Do it", "units a 2");
    await step("cut", () => { if (first("cut")) die(); });
    return answer;
  }`);
  await dynast(["run", "work"]);
  const { out, err } = await dynast(["resume"], "Go on\n");
  expect(out).toBe(`a done in ${agent.ids()[0]}\n`);
  expect(err).not.toContain("↻");
  expect(agent.done()).toEqual(["a1", "a2"]);
});

const threeTurns = (
  second = "units b 2",
  between = "",
) => `export async function work() {
  const talk = conversation();
  await talk.agent("A", "units a 1");
  ${between}
  await talk.agent("B", "${second}");
  return talk.agent("C", "told");
}`;

test("the steps of a conversation share one session, and each request is sent once", async () => {
  const agent = keepSessions();
  project(threeTurns());
  const { err } = await dynast(["run", "work"]);
  expect(agent.ids()).toHaveLength(1);
  expect(sent(agent)).toEqual(["units a 1", "units b 2", "told"]);
  expect(agent.done()).toEqual(["a1", "b1", "b2"]);
  expect(err).not.toContain("↻");
});

test("a resume goes on with the conversation of the steps that finished", async () => {
  const agent = keepSessions();
  project(
    threeTurns(
      "units b 2",
      `await step("cut", () => { if (first("cut")) die(); });`,
    ),
  );
  await dynast(["run", "work"]);
  const { err, code } = await dynast(["resume"]);
  expect(code).toBe(0);
  expect(sent(agent)).toEqual(["units a 1", "units b 2", "told"]);
  expect(err).not.toContain("↻");
});

test("a step cut off in a conversation goes on in it", async () => {
  const agent = keepSessions();
  project(threeTurns("units b 3 2 die"));
  await dynast(["run", "work"]);
  const { err, code } = await dynast(["resume"], "Go on\n");
  expect(code).toBe(0);
  expect(err).toContain("↻ B · goes on with its conversation");
  expect(agent.ids()).toHaveLength(1);
  expect(agent.done()).toEqual(["a1", "b1", "b2", "b3"]);
});

test.each<[string, string, () => void]>([
  ["Restore took away", "Restore", () => {}],
  ["its agent is now", "Go on", () => (env.DYNAST_AGENT = `env ${stub}`)],
  [
    "its conversation went on with a request that has changed since",
    "Go on",
    () => project(threeTurns("units c 1")),
  ],
])(
  "when %s, a new conversation is told what was said before",
  async (why, answer, change) => {
    const agent = keepSessions();
    project(threeTurns("units b 3 2 die"));
    await dynast(["run", "work"]);
    const [old] = agent.ids();
    change();
    const { err, code } = await dynast(["resume"], `${answer}\n`);
    expect(code).toBe(0);
    expect(err).toContain(`↻ B · begins again: ${why}`);
    expect(agent.done().filter((unit) => unit === "a1")).toEqual(["a1"]);
    const [begun] = agent.ids().filter((id) => id !== old);
    const [first, second] = told(begun!);
    expect(first).toContain("units a 1");
    expect(first).toContain(`a done in ${old}`);
    expect(second).toBe("told");
    expect(agent.ids()).toHaveLength(2);
  },
);

test("a conversation is refused where its steps could not be told apart on resume", async () => {
  keepSessions();
  const failure = async (body: string) => {
    project(`export async function work() { ${body} }`);
    return (await dynast(["run", "work"])).err;
  };
  expect(
    await failure(
      `const talk = conversation(); await Promise.all([talk.agent("A", "units a 1"), talk.agent("B", "units b 1")]);`,
    ),
  ).toContain('"B" began before "A" ended');
  expect(
    await failure(
      `const talk = conversation(); await step("in", () => talk.agent("A", "units a 1"));`,
    ),
  ).toContain("Call conversation inside the step that uses it");
  expect(await failure(`conversation(async () => "");`)).toContain(
    "made with acp",
  );
});

const told = (id: string): string[] =>
  JSON.parse(readFileSync(join(root, "sessions", `${id}.json`), "utf8")).told;
const sent = (agent: ReturnType<typeof keepSessions>) =>
  agent.ids().flatMap(told);
