import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/graph/check.ts";
import { git, step } from "../src/index.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "dynast-git-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";

const numbered = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join(
    "",
  );

let repo = "";
let made = 0;

function run(...args: string[]) {
  const child = Bun.spawnSync(["git", "-C", repo, ...args], { env });
  if (!child.success) throw new Error(child.stderr.toString());
  return child.stdout.toString().trimEnd();
}

const write = (path: string, text: string) =>
  writeFileSync(join(repo, path), text);
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const committed = (path: string) => run("show", `HEAD:${path}`);

beforeEach(() => {
  repo = join(root, `repo-${++made}`);
  mkdirSync(repo);
  run("init", "--quiet", "--initial-branch=main");
  run("config", "user.name", "Test");
  run("config", "user.email", "test@example.com");
  write("shared.txt", numbered(1, 30));
  write("notes.txt", "first\n");
  write("config.txt", "a\n");
  run("add", "-A");
  run("commit", "--quiet", "-m", "start");
});

test("a commit holds the changes since the snapshot, and leaves a person's own alone", async () => {
  write("notes.txt", "first\nunfinished\n");
  write("config.txt", "staged\n");
  run("add", "config.txt");
  write("draft.txt", "untracked\n");
  write("shared.txt", `person\n${numbered(1, 30)}`);
  const before = await git.snapshot({ cwd: repo });

  write("shared.txt", `person\n${numbered(1, 30)}agent\n`);
  write("new file.txt", "agent\n");
  const changes = await git.changesSince(before, { cwd: repo });
  expect(changes.files).toEqual([
    { path: "new file.txt", added: 1, removed: 0, mixed: false },
    { path: "shared.txt", added: 1, removed: 0, mixed: false },
  ]);

  const id = await git.commit(changes, {
    title: "agent's work",
    details: "Why.",
  });
  expect(id).toBe(run("rev-parse", "HEAD"));
  expect(run("log", "-1", "--format=%B").trim()).toBe("agent's work\n\nWhy.");
  expect(run("show", "--name-only", "--format=").split("\n").sort()).toEqual([
    "new file.txt",
    "shared.txt",
  ]);
  expect(committed("shared.txt")).toBe(`${numbered(1, 30)}agent`);
  expect(run("status", "--porcelain").split("\n").sort()).toEqual([
    " M notes.txt",
    " M shared.txt",
    "?? draft.txt",
    "M  config.txt",
  ]);
  expect(read("shared.txt")).toBe(`person\n${numbered(1, 30)}agent\n`);
});

test("work on lines that a person had changed is mixed, and goes in only whole", async () => {
  write("notes.txt", "person\n");
  const before = await git.snapshot({ cwd: repo });
  write("notes.txt", "person and agent\n");
  write("new.txt", "agent\n");
  const changes = await git.changesSince(before, { cwd: repo });
  expect(changes.files.map(({ path, mixed }) => [path, mixed])).toEqual([
    ["new.txt", false],
    ["notes.txt", true],
  ]);

  const head = run("rev-parse", "HEAD");
  await expect(git.commit(changes, { title: "no" })).rejects.toThrow(
    "notes.txt",
  );
  expect(run("rev-parse", "HEAD")).toBe(head);

  await git.commit(changes, { title: "yes", whole: true });
  expect(committed("notes.txt")).toBe("person and agent");
  expect(run("status", "--porcelain")).toBe("");
});

test("changes since HEAD are all uncommitted changes", async () => {
  write("notes.txt", "changed\n");
  rmSync(join(repo, "config.txt"));
  write("data.bin", "\0\x01\0");
  const changes = await git.changesSince("HEAD", { cwd: repo });
  expect(changes.files).toEqual([
    { path: "config.txt", added: 0, removed: 1, mixed: false },
    { path: "data.bin", added: null, removed: null, mixed: false },
    { path: "notes.txt", added: 1, removed: 1, mixed: false },
  ]);
  await git.commit(changes, { title: "all" });
  expect(run("status", "--porcelain")).toBe("");
});

test("from and to name the changes for git diff", async () => {
  write("notes.txt", "person\n");
  const before = await git.snapshot({ cwd: repo });
  write("new.txt", "agent\n");
  const { from, to } = await git.changesSince(before, { cwd: repo });
  expect(run("diff", "--name-only", from, to)).toBe("new.txt");
});

test("a commit holds what the changes held, not what was written after them", async () => {
  write("notes.txt", "seen\n");
  const changes = await git.changesSince("HEAD", { cwd: repo });
  write("notes.txt", "seen\nlater\n");
  await git.commit(changes, { title: "seen" });
  expect(committed("notes.txt")).toBe("seen");
  expect(read("notes.txt")).toBe("seen\nlater\n");
});

test("work that an agent committed itself is not left to commit", async () => {
  const before = await git.snapshot({ cwd: repo });
  write("notes.txt", "agent\n");
  run("commit", "--quiet", "-am", "by the agent");
  const changes = await git.changesSince(before, { cwd: repo });
  expect(changes.files).toEqual([]);
  await expect(git.commit(changes, { title: "empty" })).rejects.toThrow(
    "nothing to commit",
  );
});

test("a commit stops when HEAD has moved since the changes were read", async () => {
  write("new.txt", "agent\n");
  const changes = await git.changesSince("HEAD", { cwd: repo });
  run("commit", "--quiet", "--allow-empty", "-m", "another");
  const head = run("rev-parse", "HEAD");
  await expect(git.commit(changes, { title: "late" })).rejects.toThrow("HEAD");
  expect(run("rev-parse", "HEAD")).toBe(head);
});

test("a commit stops while a merge is unfinished, so that it does not conclude it", async () => {
  run("checkout", "--quiet", "-b", "side");
  run("commit", "--quiet", "--allow-empty", "-m", "side");
  run("checkout", "--quiet", "main");
  run("merge", "--quiet", "--no-ff", "--no-commit", "side");
  write("new.txt", "agent\n");
  const changes = await git.changesSince("HEAD", { cwd: repo });
  await expect(git.commit(changes, { title: "no" })).rejects.toThrow("merge");
  expect(existsSync(join(repo, ".git/MERGE_HEAD"))).toBe(true);
});

test("a commit is signed as Git is set up, unless sign is false", async () => {
  const signer = join(root, `signer-${made}`);
  writeFileSync(signer, `#!/bin/sh\ntouch "${signer}.called"\nexit 1\n`);
  chmodSync(signer, 0o755);
  run("config", "commit.gpgSign", "true");
  run("config", "gpg.program", signer);
  write("new.txt", "agent\n");
  const changes = await git.changesSince("HEAD", { cwd: repo });
  await git.commit(changes, { title: "unsigned", sign: false });
  expect(existsSync(`${signer}.called`)).toBe(false);

  write("new.txt", "agent again\n");
  const more = await git.changesSince("HEAD", { cwd: repo });
  await expect(git.commit(more, { title: "signed" })).rejects.toThrow();
  expect(existsSync(`${signer}.called`)).toBe(true);
});

test("a hook that turns the commit down stops it with what the hook said", async () => {
  mkdirSync(join(repo, ".git/hooks"), { recursive: true });
  const hook = join(repo, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\necho 'not on Fridays' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  write("new.txt", "agent\n");
  const changes = await git.changesSince("HEAD", { cwd: repo });
  await expect(git.commit(changes, { title: "no" })).rejects.toThrow(
    "not on Fridays",
  );
  expect(run("status", "--porcelain")).toBe("?? new.txt");
});

test("a folder inside the repository stands for the whole repository", async () => {
  mkdirSync(join(repo, "packages"));
  const cwd = join(repo, "packages");
  const before = await git.snapshot({ cwd });
  write("notes.txt", "agent\n");
  write("packages/a.txt", "agent\n");
  const changes = await git.changesSince(before, { cwd });
  expect(changes.files.map(({ path }) => path)).toEqual([
    "notes.txt",
    "packages/a.txt",
  ]);
  await git.commit(changes, { title: "both" });
  expect(run("status", "--porcelain")).toBe("");
});

test("each worktree has its own changes", async () => {
  const other = join(root, `worktree-${made}`);
  run("worktree", "add", "--quiet", "-b", "other", other);
  writeFileSync(join(other, "notes.txt"), "other\n");
  write("new.txt", "here\n");
  const changes = await git.changesSince("HEAD", { cwd: other });
  expect(changes.files.map(({ path }) => path)).toEqual(["notes.txt"]);
  await git.commit(changes, { title: "other" });
  expect(run("log", "-1", "--format=%s", "other")).toBe("other");
  expect(run("log", "-1", "--format=%s", "main")).toBe("start");
  expect(run("status", "--porcelain")).toBe("?? new.txt");
});

test("a folder outside a Git repository is named in the error", async () => {
  const cwd = join(root, "plain");
  mkdirSync(cwd, { recursive: true });
  await expect(git.snapshot({ cwd })).rejects.toThrow(cwd);
});

test("a hook sees Git as usual, and what it stages goes into the commit", async () => {
  mkdirSync(join(repo, ".git/hooks"), { recursive: true });
  writeFileSync(
    join(repo, ".git/hooks/pre-commit"),
    "#!/bin/sh\ntest -n \"$(git diff --cached --name-only -- '*.ts')\" || exit 1\necho made > made.txt\ngit add made.txt\n",
    { mode: 0o755 },
  );
  write("config.txt", "staged\n");
  run("add", "config.txt");
  const before = await git.snapshot({ cwd: repo });
  write("new.ts", "agent\n");
  const changes = await git.changesSince(before, { cwd: repo });
  await git.commit(changes, { title: "work" });
  expect(run("show", "--name-only", "--format=").split("\n")).toEqual([
    "made.txt",
    "new.ts",
  ]);
  expect(run("status", "--porcelain")).toBe("M  config.txt");
});

test("work in a person's untracked file, or that deletes their changes, is mixed", async () => {
  write("draft.txt", "person\n");
  write("notes.txt", "person\n");
  const before = await git.snapshot({ cwd: repo });
  write("draft.txt", "person\nagent\n");
  rmSync(join(repo, "notes.txt"));
  write("a\tb*.txt", "agent\n");
  const changes = await git.changesSince(before, { cwd: repo });
  expect(changes.files.map(({ path, mixed }) => [path, mixed])).toEqual([
    ["a\tb*.txt", false],
    ["draft.txt", true],
    ["notes.txt", true],
  ]);
  await git.commit(changes, { title: "whole", whole: true });
  expect(run("status", "--porcelain")).toBe("");
});

test("the checker follows no work, separate work, and mixed work", async () => {
  const seen = new Set<string>();
  const graph = async () => {
    const before = await git.snapshot();
    const changes = await git.changesSince(before);
    if (changes.files.length === 0) {
      seen.add("none");
      return;
    }
    const mixed = changes.files.some((file) => file.mixed);
    seen.add(mixed ? "mixed" : "separate");
    await git.commit(changes, { title: "work", whole: mixed });
    await step("After the commit", () => {});
  };
  await check(new Map([["default", graph]]));
  expect([...seen].sort()).toEqual(["mixed", "none", "separate"]);
});
