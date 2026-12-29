import { mkdirSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

type Section = { name: string };

let file: number | undefined;
let opened = false;
let current: Section | undefined;

export function openLog(): string | undefined {
  if (opened) return undefined;
  opened = true;
  const state =
    process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const folder = join(state, "dynast", "logs");
  const time = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
  const path = join(
    folder,
    `${time}Z-${basename(process.cwd())}-${process.pid}.log`,
  );
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    file = openSync(path, "a", 0o600);
    return path;
  } catch (error) {
    warnNoLog(error);
    return undefined;
  }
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

function write(lines: readonly string[]): void {
  if (file === undefined || lines.length === 0) return;
  try {
    writeSync(file, `${Bun.stripANSI(lines.join("\n"))}\n`);
  } catch (error) {
    file = undefined;
    warnNoLog(error);
  }
}

function warnNoLog(error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Cannot write a log: ${reason}\n`);
}
