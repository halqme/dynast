import { createInterface } from "node:readline";
import { logEvent, logText } from "../runtime/log.ts";
import { holdForPerson } from "../runtime/silence-control.ts";
import { type BlockedOn, statusReport } from "./status.ts";
import { currentStepId } from "../graph/step.ts";
import { formatDuration, isStyled, oneLine, paint } from "./style.ts";

let lines: AsyncIterator<string> | undefined;
let unclaimedLine: Promise<IteratorResult<string>> | undefined;
let asking: Promise<unknown> = Promise.resolve();
let heldProgress: string[] | undefined;
let latestStep: string | undefined;
let hasReportedStatus = false;
let liveLines: readonly string[] = [];
let liveIsDrawn = false;
let wait: { step?: number } | undefined;

export function showProgress(text: string): void {
  if (heldProgress) heldProgress.push(text);
  else writeAboveLive(text);
}

export function canMoveCursor(): boolean {
  return Boolean(process.stderr.isTTY) && process.env.TERM !== "dumb";
}

export function showLive(lines: readonly string[]): void {
  if (lines.join("\n") === liveLines.join("\n")) return;
  liveLines = lines;
  if (!heldProgress) writeAboveLive("");
}

function writeAboveLive(text: string): void {
  const lines = liveLines.slice(
    0,
    Math.max((process.stderr.rows || 24) - 1, 1),
  );
  if (!liveIsDrawn && lines.length === 0) {
    if (text) process.stderr.write(text);
    return;
  }
  const live =
    lines.length > 0
      ? `\x1b[?25l${lines.join("\n")}\n\x1b[${lines.length}A`
      : "\x1b[?25h";
  process.stderr.write(`\x1b[?2026h\r\x1b[J${text}${live}\x1b[?2026l`);
  process.off("exit", eraseLive);
  liveIsDrawn = lines.length > 0;
  if (liveIsDrawn) process.once("exit", eraseLive);
}

function eraseLive(): void {
  if (liveIsDrawn) process.stderr.write("\r\x1b[J\x1b[?25h");
  liveIsDrawn = false;
}

export function reportWorking(name: string): void {
  latestStep = name;
  hasReportedStatus = true;
  // Every step reports again, because an agent in the same terminal may have replaced the status.
  const title = isStyled() ? setTitle(oneLine(name, 2)) : "";
  showProgress(statusReport("working", name) + title);
}

export function showStepStart(name: string): void {
  reportWorking(name);
  if (!isStyled()) return showProgress(`▶ ${name}\n`);
  showProgress(`\n${paint(["bold", "cyan"], `▶ ${oneLine(name, 2)}`)}\n`);
}

export function showStepEnd(name: string, ms: number, ok: boolean): void {
  const time = formatDuration(ms);
  const title = oneLine(name, time.length + 3);
  const result = ok ? paint("green", `✓ ${title}`) : paint("red", `✗ ${title}`);
  showProgress(`${result} ${paint("dim", time)}\n`);
}

export function showStepStop(name: string, ms: number, reason: string): void {
  showProgress(
    `${stopLine(name, `${formatDuration(ms)} · stopped: ${reason}`)}\n`,
  );
}

export function stopLine(name: string, rest: string): string {
  const title = oneLine(name, rest.length + 3);
  return `${paint("yellow", `■ ${title}`)} ${paint("dim", rest)}`;
}

export function showStepFailure(name: string): void {
  showProgress(`${paint(["bold", "red"], `✗ ${oneLine(name, 2)}`)}\n`);
}

export function showToolCall(title: string): void {
  showProgress(`${paint("dim", `  ・${oneLine(title, 4)}`)}\n`);
}

/** Reports how the run ended, unless it stopped before any step or question. */
export function showOutcome(state: "done" | "error" | "idle"): void {
  if (hasReportedStatus) process.stderr.write(statusReport(state));
}

/** Tells the terminal that the program waits for a person to write something. */
export function showWaiting(text: string): void {
  showStatus("blocked", text, "question");
}

export function showStatus(
  state: "working" | "blocked",
  text: string,
  kind?: BlockedOn,
): void {
  hasReportedStatus = true;
  process.stderr.write(statusReport(state, text, kind));
  const title = state === "blocked" ? "Waiting for you" : oneLine(text, 2);
  if (isStyled()) process.stderr.write(setTitle(title));
}

function setTitle(title: string): string {
  return `\x1b]2;${Bun.stripANSI(title).replace(/\p{Cc}/gu, "")} · dynast\x07`;
}

/** What takes a question back before a person answers it. The result is then undefined. */
type TakenBackBy = {
  /** Aborted by the agent that asked, such as when the answer came from elsewhere. */
  signal?: AbortSignal;
  /** The signal of the step. */
  stop?: AbortSignal;
};

export function question<const T extends string>(
  text: string,
  choices: readonly T[],
  kind: BlockedOn,
  takenBackBy?: undefined,
  field?: string,
): Promise<T>;
export function question<const T extends string>(
  text: string,
  choices: readonly T[],
  kind: BlockedOn,
  takenBackBy: TakenBackBy,
  field?: string,
): Promise<T | undefined>;
export function question<T extends string>(
  text: string,
  choices: readonly T[],
  kind: BlockedOn,
  { signal, stop }: TakenBackBy = {},
  field?: string,
): Promise<T | undefined> {
  const release = holdForPerson();
  const takers = [signal, stop].filter((each) => each !== undefined);
  const takenBack = takers.length > 0 ? AbortSignal.any(takers) : undefined;
  let isShown = false;
  const answer = asking.then(() => {
    isShown = true;
    return read(text, choices, kind, takenBack, stop, field);
  });
  asking = answer.catch(() => {});
  if (!takenBack) {
    void asking.then(release);
    return answer;
  }
  const gone = Promise.withResolvers<undefined>();
  const leaveLine = () => {
    if (!isShown) gone.resolve(undefined);
  };
  takenBack.addEventListener("abort", leaveLine);
  if (takenBack.aborted) leaveLine();
  return Promise.race([answer, gone.promise]).finally(() => {
    takenBack.removeEventListener("abort", leaveLine);
    release();
  });
}

function startWait(
  text: string,
  choices: readonly string[],
  kind: BlockedOn,
  field?: string,
): void {
  wait = { step: currentStepId() };
  logEvent({ event: "wait start", ...wait, kind, text, choices, field });
}

function endWait(answer: string | undefined): void {
  if (!wait) return;
  logEvent({
    event: "wait end",
    ...wait,
    ...(answer === undefined ? { cancelled: true } : { answer }),
  });
  wait = undefined;
}

/** Logs that the question on screen, if there is one, gets no answer because Dynast exits. */
export function cancelWait(): void {
  endWait(undefined);
}

async function read<T extends string>(
  text: string,
  choices: readonly T[],
  kind: BlockedOn,
  signal?: AbortSignal,
  stop?: AbortSignal,
  field?: string,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  const cancelled = Promise.withResolvers<undefined>();
  const cancel = () => cancelled.resolve(undefined);
  signal?.addEventListener("abort", cancel);
  heldProgress = [];
  eraseLive();
  hasReportedStatus = true;
  process.stderr.write(statusReport("blocked", text, kind));
  const heading = isStyled()
    ? `\n${setTitle("Waiting for you")}\x07${paint(["bold", "yellow"], `? ${text}`)}`
    : `▶ ${text}`;
  startWait(text, choices, kind, field);
  let answer: T | undefined;
  try {
    answer = canPick()
      ? await pick(heading, choices, cancelled.promise, field)
      : await readAnswerLine(heading, text, choices, cancelled.promise, field);
    const noAnswer = stop?.aborted ? "(stopped)" : "(answered elsewhere)";
    if (answer === undefined) process.stderr.write(`${noAnswer}\n`);
    logText(`? ${text}\n❯ ${answer ?? noAnswer}`);
    return answer;
  } finally {
    endWait(answer);
    signal?.removeEventListener("abort", cancel);
    const rest = heldProgress.join("");
    heldProgress = undefined;
    writeAboveLive(statusReport("working", latestStep) + rest);
  }
}

function canPick(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

async function pick<T extends string>(
  heading: string,
  choices: readonly T[],
  cancelled: Promise<undefined>,
  field?: string,
): Promise<T | undefined> {
  const { CURSOR_MARKER, Input, renderFakeCursor, StdinBuffer } =
    await import("@earendil-works/pi-tui");
  // The component marks its cursor for its own screen. Here the real cursor shows it.
  const cursorMarks = [CURSOR_MARKER, ...renderFakeCursor("|").split("|")];
  const input = new Input({
    prompt: "",
    placeholder: field,
    placeholderStyle: (text) => paint("dim", text),
  });
  input.focused = true;
  const rows = choices.length + (field === undefined ? 0 : 1);
  let at = 0;
  let digits = "";
  const isWriting = () => at === choices.length;

  const row = (text: string, i: number) => {
    const label = `${i + 1}) ${oneLine(text, 5)}`;
    return i === at
      ? `${paint("cyan", "❯")} ${paint("bold", label)}`
      : `  ${paint("dim", label)}`;
  };
  const fieldRow = () => {
    const start = `${paint("cyan", "❯")} ${paint("bold", `${rows})`)} `;
    const width = process.stderr.columns - Bun.stringWidth(start) - 1;
    const [line = ""] = input.render(width);
    const [before = ""] = line.split(CURSOR_MARKER);
    return {
      line: cursorMarks.reduce(
        (rest, mark) => rest.replace(mark, ""),
        start + line,
      ),
      column: Bun.stringWidth(start + before) + 1,
    };
  };
  const hint = paint("dim", "↑↓ or a number to move, Enter to choose");
  // The cursor rests after the hint, or in the text, where an input method opens its window.
  let toHint = "";
  const draw = () => {
    const lines: string[] = choices.map(row);
    let toCursor = "\x1b[?25l";
    if (field !== undefined && isWriting()) {
      const { line, column } = fieldRow();
      lines.push(line);
      toCursor = `\x1b[1A\x1b[${column}G\x1b[?25h`;
    } else if (field !== undefined) {
      lines.push(row(input.getValue() || field, choices.length));
    }
    toHint = isWriting() ? "\x1b[1B" : "";
    const list = lines.map((line) => `\r\x1b[2K${line}\n`).join("");
    process.stderr.write(`${list}\r\x1b[2K${hint}${toCursor}`);
  };
  const toTop = () => `${toHint}\r\x1b[${rows}A`;
  const redraw = () => {
    process.stderr.write(`\x1b[?25l${toTop()}`);
    draw();
  };

  const chosen = Promise.withResolvers<T>();
  const press = (key: string) => {
    if (key === "\x03") return process.kill(process.pid, "SIGINT");
    if (key === "\r" || key === "\n") {
      const answer = isWriting() ? input.getValue().trim() : choices[at];
      if (answer) chosen.resolve(answer as T);
      return;
    }
    if (/^\d$/.test(key) && !isWriting()) {
      digits = Number(digits + key) <= rows ? digits + key : key;
      const n = Number(digits);
      if (n >= 1 && n <= rows) at = n - 1;
      return redraw();
    }
    digits = "";
    if (key === "\x1b[A" || key === "\x1bOA" || (key === "k" && !isWriting()))
      at = (at + rows - 1) % rows;
    else if (
      key === "\x1b[B" ||
      key === "\x1bOB" ||
      (key === "j" && !isWriting())
    )
      at = (at + 1) % rows;
    else if (isWriting()) input.handleInput(key);
    else return;
    redraw();
  };
  const keys = new StdinBuffer();
  keys.on("data", press);
  keys.on("paste", (text) => {
    if (!isWriting()) return;
    // The field holds one line, and a dropped line break would join two words.
    const line = text.replace(/\s*[\r\n]+\s*/g, " ");
    input.handleInput(`\x1b[200~${line}\x1b[201~`);
    redraw();
  });
  const decoder = new TextDecoder();
  // The composer leaves stdin decoding text by itself, so data can already be a string.
  const onData = (data: Buffer | string) =>
    keys.process(
      typeof data === "string" ? data : decoder.decode(data, { stream: true }),
    );

  const { stdin } = process;
  const restore = () => {
    stdin.setRawMode(false);
    process.stderr.write(`${toHint}\x1b[?2004l\x1b[?25h`);
  };
  process.once("exit", restore);
  stdin.setRawMode(true);
  stdin.on("data", onData);
  stdin.resume();
  process.stderr.write(`\x1b[?2004h${heading}\n`);
  draw();
  try {
    const answer = await Promise.race([chosen.promise, cancelled]);
    // Leave only the question and the answer on screen.
    process.stderr.write(`${toTop()}\x1b[J`);
    toHint = "";
    if (answer !== undefined) {
      const shown = isWriting() ? answer : oneLine(answer, 2);
      process.stderr.write(`${paint("cyan", "❯")} ${shown}\n`);
    }
    return answer;
  } finally {
    stdin.off("data", onData);
    keys.destroy();
    process.off("exit", restore);
    restore();
    stdin.pause();
  }
}

async function readAnswerLine<T extends string>(
  heading: string,
  text: string,
  choices: readonly T[],
  cancelled: Promise<undefined>,
  field?: string,
): Promise<T | undefined> {
  // Reuse one reader. Closing it after each question loses lines that have already arrived.
  lines ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const list = choices
    .map((choice, i) => `  ${paint("cyan", `${i + 1})`)} ${choice}\n`)
    .join("");
  const other = field === undefined ? "" : `  Or type: ${field}\n`;
  while (true) {
    process.stderr.write(`${heading}\n${list}${other}> `);
    unclaimedLine ??= lines.next();
    const line = await Promise.race([unclaimedLine, cancelled]);
    if (line === undefined) return undefined;
    unclaimedLine = undefined;
    if (line.done)
      throw new Error(`Cannot read an answer because stdin is closed: ${text}`);
    const input = line.value.trim();
    const found =
      choices.find((choice) => choice === input) ??
      choices[Number(input) - 1] ??
      choices.find((choice) => choice.toLowerCase() === input.toLowerCase());
    if (found !== undefined) return found;
    if (field !== undefined && input) return input as T;
    const problem =
      field === undefined
        ? `Type a number from 1 to ${choices.length}, or one of the answers.`
        : "Type an answer.";
    process.stderr.write(`${paint("red", problem)}\n`);
  }
}
