import { createInterface } from "node:readline";

let lines: AsyncIterator<string> | undefined;
let unclaimedLine: Promise<IteratorResult<string>> | undefined;
let asking: Promise<unknown> = Promise.resolve();
let heldProgress: string[] | undefined;

export function showProgress(text: string): void {
  if (heldProgress) heldProgress.push(text);
  else process.stderr.write(text);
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
  // 読み取り口は使い回す。質問のたびに閉じると、先に届いた行を失う。
  lines ??= createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  heldProgress = [];
  try {
    const list = choices.map((choice, i) => `  ${i + 1}) ${choice}\n`).join("");
    while (true) {
      process.stderr.write(`▶ ${text}\n${list}> `);
      unclaimedLine ??= lines.next();
      const line = await Promise.race([unclaimedLine, cancelled.promise]);
      if (line === undefined) {
        process.stderr.write("(ほかで答えが決まった)\n");
        return undefined;
      }
      unclaimedLine = undefined;
      if (line.done)
        throw new Error(`答えを読めない。標準入力が閉じている: ${text}`);
      const input = line.value.trim();
      const found =
        choices.find((choice) => choice === input) ??
        choices[Number(input) - 1];
      if (found !== undefined) return found;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    const rest = heldProgress.join("");
    heldProgress = undefined;
    process.stderr.write(rest);
  }
}
