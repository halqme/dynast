import { styleText } from "node:util";

const NEWLINES = /\r?\n/;

export function isStyled(): boolean {
  return Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
}

export function paint(
  format: Parameters<typeof styleText>[0],
  text: string,
): string {
  return isStyled() ? styleText(format, text, { validateStream: false }) : text;
}

export function oneLine(text: string, indent = 0): string {
  const [first = "", ...rest] = text.trim().split(NEWLINES);
  const line = rest.length > 0 ? `${first} …` : first;
  if (!process.stderr.isTTY) return line;
  const width = Math.max(process.stderr.columns - indent, 20);
  if (Bun.stringWidth(line) <= width) return line;
  const cut = Bun.sliceAnsi(line, 0, width - 1);
  // A wide character at the edge is kept whole, which is one column too many.
  const fits = Bun.stringWidth(cut) < width;
  return `${fits ? cut : Bun.sliceAnsi(line, 0, width - 2)}…`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const whole = ms === seconds * 1000;
  if (seconds < 60) return whole ? `${seconds}s` : `${(ms / 1000).toFixed(1)}s`;
  const rest = seconds % 60;
  const minutes = `${Math.floor(seconds / 60)}m`;
  return whole && rest === 0 ? minutes : `${minutes} ${rest}s`;
}

/** Shows streamed Markdown. In a styled terminal, each block appears when it is complete. */
export function markdownWriter(write: (text: string) => void) {
  let pending = "";
  let lineOpen = false;
  let separator = "";
  const render = (block: string) => {
    if (!block.trim()) return;
    const columns = process.stderr.columns;
    write(`${separator}${Bun.markdown.ansi(block, { columns }).trimEnd()}\n`);
    separator = "\n";
  };
  return {
    write(text: string) {
      if (!isStyled()) {
        write(text);
        if (text) lineOpen = !text.endsWith("\n");
        return;
      }
      pending += text;
      const end = endOfCompleteBlocks(pending);
      render(pending.slice(0, end));
      pending = pending.slice(end);
    },
    end() {
      render(pending);
      pending = "";
      separator = "";
      if (lineOpen) write("\n");
      lineOpen = false;
    },
  };
}

function endOfCompleteBlocks(text: string): number {
  let fenced = false;
  let end = 0;
  let position = 0;
  for (const line of text.split("\n").slice(0, -1)) {
    position += line.length + 1;
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && line.trim() === "") end = position;
  }
  return end;
}
