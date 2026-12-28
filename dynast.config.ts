import { acp, agent, ask, sh, step } from "dynast";

const opus = acp("env ANTHROPIC_MODEL=opus claude-agent-acp");
const sonnet = acp("env ANTHROPIC_MODEL=sonnet claude-agent-acp");
const haiku = acp("env ANTHROPIC_MODEL=haiku claude-agent-acp");

export default async function change(request: string) {
  await agent("Do the work", request, opus);
  return review(request);
}

export async function review(request?: string) {
  if (await isLargeChange())
    await agent("Clean up the comments", "/pstack:no-comments", sonnet);
  await pass();
  const goal = request
    ? `\nAlso report anything this request asked for that the changes do not do.\n${request}`
    : "";
  while (true) {
    if (!(await hasChanges())) return "There are no uncommitted changes left";
    const next = await ask("The checks pass. What next?", [
      "Commit",
      "Review",
      "Stop",
    ]);
    if (next === "Stop") return;
    if (next === "Commit") return commit();
    const findings = await agent(
      "Review the changes",
      `Read the uncommitted changes, including new files. Report only bugs and needless complexity, each with its evidence. Work alone, without subagents. Do not change files.${goal}`,
      sonnet,
    );
    if ((await ask("Fix the findings?", ["Fix", "Leave"])) === "Fix") {
      await agent(
        "Fix the findings",
        `Verify these findings and fix the ones that hold.\n${findings}`,
        sonnet,
      );
      await pass();
    }
  }
}

function hasChanges() {
  return step(
    "Are there uncommitted changes?",
    async () => (await Bun.$`git status --porcelain`.text()).trim() !== "",
    [true, false],
  );
}

function isLargeChange() {
  return step(
    "Is this a large change?",
    async () => {
      const edits = await Bun.$`git diff HEAD --numstat -- src test`.text();
      const created =
        await Bun.$`git ls-files --others --exclude-standard -z -- src test`.text();
      let added = 0;
      for (const line of edits.split("\n")) added += Number.parseInt(line) || 0;
      for (const path of created.split("\0").filter(Boolean))
        added += (await Bun.file(path).text()).split("\n").length;
      return added >= 200;
    },
    [true, false],
  );
}

async function pass() {
  for (let fixes = 0; ; fixes++) {
    const source = await sh("bun run check");
    const result = source.ok
      ? await sh("bun run build && DYNAST_BIN=$PWD/dist/dynast bun test")
      : source;
    if (result.ok) return;
    if (fixes === 3) throw new Error("The checks still fail after 3 fixes");
    await agent(
      "Fix the checks",
      `The checks fail. Fix the cause.\n${result.out.slice(-20_000)}`,
      sonnet,
    );
  }
}

async function commit() {
  const message = await agent(
    "Write the commit message",
    "Read git log and git diff HEAD, and write one commit message for all uncommitted changes, including new files. Do not commit. Answer with only the message.",
    haiku,
  );
  if (
    (await ask("Commit everything with this message?", ["Yes", "No"])) === "No"
  )
    return;
  await step("Commit", async () => {
    await Bun.$`git add -A`;
    await Bun.$`git -c commit.gpgSign=false commit --no-gpg-sign -m ${message}`;
  });
}
