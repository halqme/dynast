import { expect, test } from "bun:test";
import { unfence } from "../graphs/commit-message.ts";

const message = "fix: a thing\n\nWhy it matters.";

test.each([
  ["a bare fence", "```\nfix: a thing\n\nWhy it matters.\n```"],
  [
    "a fence with a language",
    "```text\nfix: a thing\n\nWhy it matters.\n```\n",
  ],
  ["a longer fence", "````\nfix: a thing\n\nWhy it matters.\n````"],
  ["a tilde fence", "~~~\nfix: a thing\n\nWhy it matters.\n~~~"],
  ["no fence", `\n${message}\n`],
])("%s around the whole message comes off", (_, answer) => {
  expect(unfence(answer)).toBe(message);
});

test.each([
  ["a code block in the body", "fix: a thing\n\n```ts\nrun();\n```"],
  [
    "two blocks that only look like one",
    "```\nfix: a thing\n```\n\nbody\n\n```\ncode\n```",
  ],
  ["an unclosed fence", "```\nfix: a thing"],
])("%s stays", (_, answer) => {
  expect(unfence(answer)).toBe(answer.trim());
});

test("a fence around a message keeps the code blocks inside it", () => {
  const inner = "fix: a thing\n\n```ts\nrun();\n```";
  expect(unfence(`\`\`\`\`text\n${inner}\n\`\`\`\``)).toBe(inner);
});
