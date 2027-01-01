import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  openSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { version } from "../../package.json";

const RealDate = Date;

type Section = { name: string };

export type SessionStart = {
  words: readonly string[];
  cwd: string;
  project: string;
  config?: string;
};

let opened = false;
let folder: string | undefined;
let events: number | undefined;
let output: number | undefined;
let current: Section | undefined;
let announced = false;
const chats: string[] = [];

export function openSession(start: SessionStart): void {
  if (opened) return;
  opened = true;
  const now = new RealDate();
  try {
    const parent = sessionsFolder(start.project);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    folder = makeFolder(parent, now);
    events = openSync(join(folder, "events.jsonl"), "a", 0o600);
    output = openSync(join(folder, "output.log"), "a", 0o600);
  } catch (error) {
    folder = events = output = undefined;
    warnNoLog(error);
    return;
  }
  const git = start.config ? gitFacts(start.project, start.config) : undefined;
  if (git?.configChanged && start.config) {
    try {
      copyFileSync(start.config, join(folder, basename(start.config)));
    } catch (error) {
      warnNoLog(error);
    }
  }
  logEvent({
    event: "session",
    started: now.toISOString(),
    dynast: version,
    words: start.words,
    cwd: start.cwd,
    project: start.project,
    config: start.config ?? null,
    pid: process.pid,
    ...(git && { git }),
  });
}

export function sessionsFolder(project: string): string {
  const state =
    process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(state, "dynast", project);
}

export function sessionFolder(): string | undefined {
  return folder;
}

function makeFolder(parent: string, now: Date): string {
  const time = now.toISOString().replaceAll(":", "-");
  for (let tries = 0; ; tries++) {
    const path = join(parent, `${time}-${randomBytes(4).toString("hex")}`);
    try {
      mkdirSync(path, { mode: 0o700 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || tries === 9)
        throw error;
    }
  }
}

type GitFacts = {
  head: string | null;
  configCommit: string | null;
  uncommittedChanges: boolean;
  configChanged: boolean;
};

function gitFacts(project: string, config: string): GitFacts | undefined {
  const git = (...args: string[]) => {
    try {
      const { exitCode, stdout } = Bun.spawnSync(
        ["git", "-C", project, ...args],
        { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
      );
      return exitCode === 0 ? stdout.toString().trim() : undefined;
    } catch {
      return undefined;
    }
  };
  if (git("rev-parse", "--is-inside-work-tree") !== "true") return undefined;
  return {
    head: git("rev-parse", "HEAD") || null,
    configCommit: git("log", "-1", "--format=%H", "--", config) || null,
    uncommittedChanges: Boolean(git("status", "--porcelain")),
    configChanged: Boolean(git("status", "--porcelain", "--", config)),
  };
}

export function takeLogPath(): string | undefined {
  if (announced || folder === undefined) return undefined;
  announced = true;
  return join(folder, "output.log");
}

export function logEvent(record: Record<string, unknown>): void {
  if (events === undefined) return;
  const line = JSON.stringify({
    time: new RealDate().toISOString(),
    ...record,
  });
  try {
    writeSync(events, `${line}\n`);
  } catch (error) {
    events = undefined;
    warnNoLog(error);
  }
}

export function logFailure(reason: string): void {
  logText(reason);
  logEvent({ event: "error", message: Bun.stripANSI(reason) });
}

export function logStep(step: Section, lines: readonly string[]): void {
  const heading = step === current ? [] : ["", `▶ ${step.name}`];
  current = step;
  write([...heading, ...lines]);
}

export function logText(text: string): void {
  current = undefined;
  write(["", text]);
}

export class LogLines {
  private open = "";

  constructor(private readonly step: Section) {}

  add(text: string): void {
    this.open += text;
    if (!text.includes("\n")) return;
    const lines = this.open.split("\n");
    this.open = lines.pop() ?? "";
    logStep(this.step, lines);
  }

  flush(): void {
    if (this.open) this.add("\n");
  }
}

export function startChatLog(): number {
  return chats.push("") - 1;
}

export function replaceChat(chat: number, markdown: string): void {
  if (folder === undefined) return;
  chats[chat] = markdown;
  try {
    writeFileSync(join(folder, "chat.md"), `${chats.join("\n\n")}\n`, {
      mode: 0o600,
    });
  } catch (error) {
    warnNoLog(error);
  }
}

function write(lines: readonly string[]): void {
  if (output === undefined || lines.length === 0) return;
  try {
    writeSync(output, `${Bun.stripANSI(lines.join("\n"))}\n`);
  } catch (error) {
    output = undefined;
    warnNoLog(error);
  }
}

let warned = false;

function warnNoLog(error: unknown): void {
  if (warned) return;
  warned = true;
  const reason = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Cannot write a log: ${reason}\n`);
}
