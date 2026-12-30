import { AsyncLocalStorage } from "node:async_hooks";
import { logEvent, logStep, LogLines, logText, takeLogPath } from "./log.ts";
import { isNotOk } from "./step.ts";
import { formatDuration, markdownWriter, oneLine, paint } from "./style.ts";
import {
  canMoveCursor,
  showLive,
  showProgress,
  showStepEnd,
  showStepFailure,
  showStepStart,
  showToolCall,
  reportWorking,
} from "./terminal.ts";

export type StepOutput = {
  command(text: string, look: "plain" | "dim"): void;
  prose(text: string): void;
  tool(id: string, title: string): void;
  endProse(): void;
};

const LIVE_LINES = 5;
const FAILURE_LINES = 12;
const REDRAW_MS = 100;
const LONGEST_OPEN_LINE = 2000;

const currentStep = new AsyncLocalStorage<BriefStep | FullStep>();
const running = new Set<BriefStep>();
let redrawing: ReturnType<typeof setInterval> | undefined;
let detail: "auto" | "verbose" | "quiet" = "auto";

export function setDetail(chosen: "verbose" | "quiet"): void {
  detail = chosen;
}

export function stepOutput(): StepOutput {
  return currentStep.getStore() ?? fullOutput();
}

export function keepAnswer(answer: string): void {
  const step = currentStep.getStore();
  if (!(step instanceof BriefStep) || !answer.trim()) return;
  const prose = markdownWriter((text) => {
    step.kept += text;
  });
  step.kept += "\n";
  prose.write(answer);
  prose.end();
  step.kept += "\n";
}

export function keepFailureTail(out: string): void {
  const step = currentStep.getStore();
  if (!(step instanceof BriefStep) || !out) return;
  const lines = out.split("\n");
  const hidden = lines.length - FAILURE_LINES;
  if (hidden > 0)
    step.kept += `${paint("dim", `  … ${hidden} ${hidden === 1 ? "line" : "lines"} above`)}\n`;
  for (const line of lines.slice(-FAILURE_LINES))
    step.kept += `  ${visibleLine(line)}\n`;
}

export function keepPlainLines(lines: string[]): void {
  const text = lines.map((line) => `  ${visibleLine(line)}\n`).join("");
  stepOutput().command(text, "plain");
  const step = currentStep.getStore();
  if (step instanceof BriefStep) step.kept += text;
}

export function showConversation(name: string, beginsAgain?: string): void {
  const how =
    beginsAgain === undefined
      ? "goes on with its conversation"
      : `begins again: ${beginsAgain}`;
  const line = `↻ ${oneLine(name, how.length + 5)} · ${how}`;
  showProgress(`${paint("dim", line)}\n`);
  logText(line);
  logEvent(
    beginsAgain === undefined
      ? { event: "step goes on", name }
      : { event: "step begins again", name, reason: beginsAgain },
  );
}

export async function showStep<T>(
  name: string,
  run: () => T | Promise<T>,
): Promise<T> {
  const live = detail === "auto" && canMoveCursor();
  if (!live && detail !== "quiet") return showFullStep(name, run);
  const log = takeLogPath();
  if (log) showProgress(`${paint("dim", `Log: ${log}`)}\n`);
  const step = new BriefStep(name);
  reportWorking(name);
  if (live) startRedrawing(step);
  else showProgress(`${step.heading()}\n`);
  try {
    const result = await currentStep.run(step, run);
    finish(step, !isNotOk(result));
    return result;
  } catch (error) {
    finish(step, false);
    throw error;
  }
}

export function abandonSteps(): void {
  const left = [...running].map((step) => `${step.heading(true)}\n`);
  running.clear();
  redraw();
  if (left.length > 0) showProgress(left.join(""));
}

async function showFullStep<T>(
  name: string,
  run: () => T | Promise<T>,
): Promise<T> {
  const step = new FullStep(name);
  showStepStart(name);
  try {
    const result = await currentStep.run(step, run);
    const ok = !isNotOk(result);
    showStepEnd(name, step.end(ok), ok);
    return result;
  } catch (error) {
    step.end(false);
    showStepFailure(name);
    throw error;
  }
}

class FullStep implements StepOutput {
  private readonly start = performance.now();
  private readonly screen = fullOutput();
  private readonly log = new LogLines(this);

  constructor(readonly name: string) {
    logStep(this, []);
  }

  command(text: string, look: "plain" | "dim"): void {
    this.screen.command(text, look);
    this.log.add(text);
  }

  prose(text: string): void {
    this.screen.prose(text);
    this.log.add(text);
  }

  tool(id: string, title: string): void {
    this.screen.tool(id, title);
    this.log.flush();
    logStep(this, [`  ・${title}`]);
  }

  endProse(): void {
    this.screen.endProse();
    this.log.flush();
  }

  end(ok: boolean): number {
    this.endProse();
    const took = performance.now() - this.start;
    logStep(this, [`${ok ? "✓" : "✗"} ${formatDuration(took)}`]);
    return took;
  }
}

function fullOutput(): StepOutput {
  const prose = markdownWriter(showProgress);
  return {
    command: (text, look) =>
      showProgress(look === "dim" ? paint("dim", text) : text),
    prose: prose.write,
    tool(_, title) {
      prose.end();
      showToolCall(title);
    },
    endProse: prose.end,
  };
}

class BriefStep implements StepOutput {
  kept = "";
  private readonly start = performance.now();
  private readonly toolCalls = new Set<string>();
  private lastLines: string[] = [];
  private openLine = "";

  constructor(readonly name: string) {
    logStep(this, []);
  }

  command(text: string): void {
    this.write(text);
  }

  prose(text: string): void {
    this.write(text);
  }

  tool(id: string, title: string): void {
    this.endProse();
    this.toolCalls.add(id);
    logStep(this, [`  ・${title}`]);
    this.remember([`・${oneLine(title)}`]);
  }

  endProse(): void {
    if (this.openLine) this.write("\n");
  }

  heading(withTime = false): string {
    const time = withTime ? this.time() : "";
    const title = paint(
      ["bold", "cyan"],
      `▶ ${oneLine(this.name, time.length + 3)}`,
    );
    return time ? `${title} ${paint("dim", time)}` : title;
  }

  live(height: number): string[] {
    const open = visibleLine(this.openLine.slice(-LONGEST_OPEN_LINE));
    const lines = open.trim() ? [...this.lastLines, open] : this.lastLines;
    return [
      this.heading(true),
      ...lines
        .slice(-height)
        .map((line) => paint("dim", `  ${oneLine(line, 4)}`)),
    ];
  }

  end(ok: boolean): string {
    this.endProse();
    const count = this.toolCalls.size;
    const calls = count
      ? ` · ${count} tool ${count > 1 ? "calls" : "call"}`
      : "";
    const rest = this.time() + calls;
    const mark = ok ? "✓" : "✗";
    logStep(this, [`${mark} ${rest}`]);
    const title = `${mark} ${oneLine(this.name, rest.length + 3)}`;
    return `${paint(ok ? "green" : "red", title)} ${paint("dim", rest)}\n${this.kept}`;
  }

  private time(): string {
    return formatDuration(performance.now() - this.start);
  }

  private write(text: string): void {
    this.openLine += text;
    if (!text.includes("\n")) return;
    const lines = this.openLine.split("\n");
    this.openLine = lines.pop() ?? "";
    logStep(this, lines);
    this.remember(lines.map(visibleLine));
  }

  private remember(lines: string[]): void {
    this.lastLines = [
      ...this.lastLines,
      ...lines.filter((line) => line.trim()),
    ].slice(-LIVE_LINES);
  }
}

function startRedrawing(step: BriefStep): void {
  running.add(step);
  redrawing ??= setInterval(redraw, REDRAW_MS).unref();
}

function redraw(): void {
  if (running.size === 0) {
    clearInterval(redrawing);
    redrawing = undefined;
  }
  const height = running.size > 1 ? 1 : LIVE_LINES;
  showLive([...running].flatMap((step) => step.live(height)));
}

function finish(step: BriefStep, ok: boolean): void {
  if (running.delete(step)) redraw();
  showProgress(step.end(ok));
}

function visibleLine(line: string): string {
  const [last = ""] = Bun.stripANSI(line).trimEnd().split("\r").slice(-1);
  return last.replaceAll("\t", "  ").replace(/\p{Cc}/gu, "");
}
