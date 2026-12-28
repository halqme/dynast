import { createInterface } from "node:readline";
import { formatDuration, isStyled, oneLine, paint } from "./style.ts";

let lines: AsyncIterator<string> | undefined;
let unclaimedLine: Promise<IteratorResult<string>> | undefined;
let asking: Promise<unknown> = Promise.resolve();
let heldProgress: string[] | undefined;

export function showProgress(text: string): void {
  if (heldProgress) heldProgress.push(text);
  else process.stderr.write(text);
}

export function showStepStart(name: string): void {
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

function setTitle(title: string): string {
  return `\x1b]2;${Bun.stripANSI(title).replace(/\p{Cc}/gu, "")} · dynast\x07`;
}

export function question<const T extends string>(
  text: string,
  choices: readonly T[],
): Promise<T>;
export function question<const T extends string>(
  text: string,
  choices: readonly T[],
  signal: AbortSignal,
): Promise<T | undefined>;
export function question<T extends string>(
  text: string,
  choices: readonly T[],
  signal?: AbortSignal,
): Promise<T | undefined> {
  const answer = asking.then(() => read(text, choices, signal));
  asking = answer.catch(() => {});
  return answer;
}

async function read<T extends string>(
  text: string,
  choices: readonly T[],
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  const cancelled = Promise.withResolvers<undefined>();
  const cancel = () => cancelled.resolve(undefined);
  signal?.addEventListener("abort", cancel);
  // Reuse one reader. Closing it after each question loses lines that have already arrived.
  lines ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  heldProgress = [];
  const heading = isStyled()
    ? `\n${setTitle("Waiting for you")}\x07${paint(["bold", "yellow"], `? ${text}`)}`
    : `▶ ${text}`;
  try {
    const list = choices
      .map((choice, i) => `  ${paint("cyan", `${i + 1})`)} ${choice}\n`)
      .join("");
    while (true) {
      process.stderr.write(`${heading}\n${list}> `);
      unclaimedLine ??= lines.next();
      const line = await Promise.race([unclaimedLine, cancelled.promise]);
      if (line === undefined) {
        process.stderr.write("(answered elsewhere)\n");
        return undefined;
      }
      unclaimedLine = undefined;
      if (line.done)
        throw new Error(
          `Cannot read an answer because stdin is closed: ${text}`,
        );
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
  } finally {
    signal?.removeEventListener("abort", cancel);
    const rest = heldProgress.join("");
    heldProgress = undefined;
    process.stderr.write(rest);
  }
}
