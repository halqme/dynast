export type Status = "working" | "blocked" | "done" | "error" | "idle";
export type BlockedOn = "question" | "permission";

const MAX_MESSAGE_CHARACTERS = 200;

/**
 * Builds a Program Status Protocol (OSC 7501) report, so that a terminal such as Rex can show
 * what Dynast is doing. Terminals that do not know the sequence ignore it.
 * Empty when stderr is not a terminal.
 *
 * https://www.superlogical.com/rex/docs/build/program-status
 */
export function statusReport(
  state: Status,
  message = "",
  blockedOn?: BlockedOn,
): string {
  if (!process.stderr.isTTY || process.env.TERM === "dumb") return "";
  const fields = [`state=${state}`, "app=dynast"];
  if (blockedOn) fields.push(`kind=${blockedOn}`);
  const text = [
    ...Bun.stripANSI(message)
      .replace(/[\p{Cc}\s]+/gu, " ")
      .trim(),
  ]
    .slice(0, MAX_MESSAGE_CHARACTERS)
    .join("");
  if (text) fields.push(`msg=${Buffer.from(text).toString("base64")}`);
  return `\x1b]7501;${fields.join(":")}\x1b\\`;
}
