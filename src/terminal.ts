import { createInterface } from "node:readline";
import { type BlockedOn, statusReport } from "./status.ts";
import { formatDuration, isStyled, oneLine, paint } from "./style.ts";

let lines: AsyncIterator<string> | undefined;
let unclaimedLine: Promise<IteratorResult<string>> | undefined;
let asking: Promise<unknown> = Promise.resolve();
let heldProgress: string[] | undefined;
let latestStep: string | undefined;
let hasReportedStatus = false;

export function showProgress(text: string): void {
  if (heldProgress) heldProgress.push(text);
  else process.stderr.write(text);
}

export function showStepStart(name: string): void {
  latestStep = name;
  hasReportedStatus = true;
  // Every step reports again, because an agent in the same terminal may have replaced the status.
  showProgress(statusReport("working", name));
  if (!isStyled()) return showProgress(`▶ ${name}\n`);
  const title = oneLine(name, 2);
  showProgress(
    `\n${setTitle(title)}${paint(["bold", "cyan"], `▶ ${title}`)}\n`,
  );
}

export function showStepEnd(name: string, ms: number, ok: boolean): void {
  const time = formatDuration(ms);
  const title = oneLine(name, time.length + 3);
  const result = ok ? paint("green", `✓ ${title}`) : paint("red", `✗ ${title}`);
  showProgress(`${result} ${paint("dim", time)}\n`);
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
  hasReportedStatus = true;
  process.stderr.write(statusReport("blocked", text, "question"));
  if (isStyled()) process.stderr.write(setTitle("Waiting for you"));
}

function setTitle(title: string): string {
  return `\x1b]2;${Bun.stripANSI(title).replace(/\p{Cc}/gu, "")} · dynast\x07`;
}

export function question<const T extends string>(
  text: string,
  choices: readonly T[],
  kind: BlockedOn,
): Promise<T>;
export function question<const T extends string>(
  text: string,
  choices: readonly T[],
  kind: BlockedOn,
  signal: AbortSignal,
): Promise<T | undefined>;
export function question<T extends string>(
  text: string,
  choices: readonly T[],
  kind: BlockedOn,
  signal?: AbortSignal,
): Promise<T | undefined> {
  const answer = asking.then(() => read(text, choices, kind, signal));
  asking = answer.catch(() => {});
  return answer;
}

async function read<T extends string>(
  text: string,
  choices: readonly T[],
  kind: BlockedOn,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  const cancelled = Promise.withResolvers<undefined>();
  const cancel = () => cancelled.resolve(undefined);
  signal?.addEventListener("abort", cancel);
  heldProgress = [];
  hasReportedStatus = true;
  process.stderr.write(statusReport("blocked", text, kind));
  const heading = isStyled()
    ? `\n${setTitle("Waiting for you")}\x07${paint(["bold", "yellow"], `? ${text}`)}`
    : `▶ ${text}`;
  try {
    const answer = canPick()
      ? await pick(heading, choices, cancelled.promise)
      : await type(heading, text, choices, cancelled.promise);
    if (answer === undefined) process.stderr.write("(answered elsewhere)\n");
    return answer;
  } finally {
    signal?.removeEventListener("abort", cancel);
    const rest = heldProgress.join("");
    heldProgress = undefined;
    process.stderr.write(statusReport("working", latestStep) + rest);
  }
}

function canPick(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/** Splits terminal input into keys. An escape sequence such as an arrow key is one key. */
function* keysIn(input: string): Generator<string> {
  for (let start = 0, end = 1; start < input.length; start = end, end++) {
    if (input[start] === "\x1b" && "[O".includes(input[start + 1] || " ")) {
      end = start + 2;
      while (end < input.length && !/[A-Za-z~]/.test(input[end] ?? "")) end++;
      end++;
    }
    yield input.slice(start, end);
  }
}

/** Moves through the answers with arrow keys or j and k, or jumps by number. Enter chooses. */
async function pick<T extends string>(
  heading: string,
  choices: readonly T[],
  cancelled: Promise<undefined>,
): Promise<T | undefined> {
  let at = 0;
  let digits = "";
  const lines = () =>
    choices
      .map((choice, i) => {
        const label = `${i + 1}) ${oneLine(choice, 5)}`;
        return i === at
          ? `${paint("cyan", "❯")} ${paint("bold", label)}`
          : `  ${paint("dim", label)}`;
      })
      .map((line) => `\r\x1b[2K${line}\n`)
      .join("");
  const hint = paint("dim", "↑↓ or a number to move, Enter to choose");
  process.stderr.write(`\x1b[?25l${heading}\n${lines()}${hint}`);
  const redraw = () =>
    process.stderr.write(`\r\x1b[${choices.length}A${lines()}${hint}`);

  const chosen = Promise.withResolvers<T>();
  const press = (key: string) => {
    if (/^\d$/.test(key)) {
      digits = Number(digits + key) <= choices.length ? digits + key : key;
      const n = Number(digits);
      if (n >= 1 && n <= choices.length) at = n - 1;
      return redraw();
    }
    digits = "";
    if (key === "\r" || key === "\n") return chosen.resolve(choices[at] as T);
    if (key === "\x03") return process.kill(process.pid, "SIGINT");
    if (key === "\x1b[A" || key === "\x1bOA" || key === "k")
      at = (at + choices.length - 1) % choices.length;
    else if (key === "\x1b[B" || key === "\x1bOB" || key === "j")
      at = (at + 1) % choices.length;
    else return;
    redraw();
  };
  const onData = (data: Buffer) => {
    for (const key of keysIn(data.toString())) press(key);
  };

  const { stdin } = process;
  stdin.setRawMode(true);
  stdin.on("data", onData);
  stdin.resume();
  try {
    const answer = await Promise.race([chosen.promise, cancelled]);
    // Leave only the question and the answer on screen.
    process.stderr.write(`\r\x1b[${choices.length}A\x1b[J`);
    if (answer !== undefined)
      process.stderr.write(`${paint("cyan", "❯")} ${oneLine(answer, 2)}\n`);
    return answer;
  } finally {
    stdin.off("data", onData);
    stdin.setRawMode(false);
    stdin.pause();
    process.stderr.write("\x1b[?25h");
  }
}

/** Reads a line, for when stdin is not a terminal. Accepts an answer, its number, or the answer in any case. */
async function type<T extends string>(
  heading: string,
  text: string,
  choices: readonly T[],
  cancelled: Promise<undefined>,
): Promise<T | undefined> {
  // Reuse one reader. Closing it after each question loses lines that have already arrived.
  lines ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const list = choices
    .map((choice, i) => `  ${paint("cyan", `${i + 1})`)} ${choice}\n`)
    .join("");
  while (true) {
    process.stderr.write(`${heading}\n${list}> `);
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
    process.stderr.write(
      `${paint("red", `Type a number from 1 to ${choices.length}, or one of the answers.`)}\n`,
    );
  }
}
