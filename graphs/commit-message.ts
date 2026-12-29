export function unfence(text: string): string {
  const lines = text.trim().split("\n");
  const opening = lines[0]?.match(/^ {0,3}(`{3,}|~{3,})[^`]*$/);
  if (!opening || lines.length < 2) return text.trim();
  const fence = opening[1] as string;
  const closes = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`);
  const end = lines.findIndex((line, i) => i > 0 && closes.test(line));
  if (end !== lines.length - 1) return text.trim();
  return lines.slice(1, -1).join("\n").trim();
}
