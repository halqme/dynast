import { acp, agent, ask, sh, step } from "dynast";

const opus = acp("env ANTHROPIC_MODEL=opus claude-agent-acp");
const sonnet = acp("env ANTHROPIC_MODEL=sonnet claude-agent-acp");
const haiku = acp("env ANTHROPIC_MODEL=haiku claude-agent-acp");

// A person decides what to commit, so agents leave their work uncommitted.
const LEAVE_UNCOMMITTED =
  "\nDo not commit. A person reviews the changes first.";

export default async function change(request: string) {
  requireRequest(request);
  const start = await head();
  await agent("Do the work", request + LEAVE_UNCOMMITTED, opus);
  return review(request, start);
}

export async function review(request?: string, start?: string) {
  if (start !== undefined && (await head()) !== start) await uncommit(start);
  if (await isLargeChange())
    await agent("Clean up the comments", "/pstack:no-comments", sonnet);
  await pass();
  const goal = request
    ? `\nAlso report anything this request asked for that the changes do not do.\n${request}`
    : "";
  while (true) {
    if (!(await hasChanges())) return "There are no uncommitted changes left";
    const next = await ask(
      "The checks pass. What next?",
      ["Commit", "Review", "Stop"],
      "Write what to change",
    );
    if (next === "Stop") return;
    if (next === "Commit") return commit();
    if (next !== "Review") {
      await agent(
        "Make the requested change",
        `A person looked at the uncommitted changes and wants this changed. Do only that.${LEAVE_UNCOMMITTED}\n${next}`,
        opus,
      );
      await pass();
      continue;
    }
    const findings = await agent(
      "Review the changes",
      `Read the uncommitted changes, including new files. Report only bugs and needless complexity, each with its evidence. Work alone, without subagents. Do not change files.${goal}`,
      sonnet,
    );
    const fix = await ask(
      "Fix the findings?",
      ["Fix", "Leave"],
      "Write which ones to fix, or how",
    );
    if (fix === "Leave") continue;
    const wish = fix === "Fix" ? "" : `\nA person says how:\n${fix}`;
    await agent(
      "Fix the findings",
      `Verify these findings and fix the ones that hold.${LEAVE_UNCOMMITTED}${wish}\n${findings}`,
      sonnet,
    );
    await pass();
  }
}

/** `dynast run <graph>` passes no request. */
function requireRequest(request: string | undefined) {
  if (!request?.trim()) throw new Error("Give a request after the graph name");
}

function head() {
  return step(
    "Which commit is checked out?",
    async () => (await Bun.$`git rev-parse HEAD`.text()).trim(),
    ["a commit", "a newer commit"],
  );
}

/** An agent committed anyway. Its work goes back to uncommitted changes, for a person to judge. */
async function uncommit(start: string) {
  if (
    (await ask(
      "An agent committed its work. Undo the commit, keeping the changes?",
      ["Undo", "Keep"],
    )) === "Keep"
  )
    return;
  await step("Undo the agent's commits", async () => {
    await Bun.$`git reset --soft ${start}`;
  });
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
      `The checks fail. Fix the cause.${LEAVE_UNCOMMITTED}\n${result.out.slice(-20_000)}`,
      sonnet,
    );
  }
}

async function commit() {
  let correction = "";
  while (true) {
    const { title, details } = await agent(
      "Write the commit message",
      `Read git log and git diff HEAD, and write one commit message for all uncommitted changes, including new files. Do not commit.${correction}`,
      {
        launch: haiku,
        fields: {
          title: "The subject line, in the style of git log",
          details:
            "The body: what changed and why, without repeating the title. Leave it empty when the title says enough",
        },
      },
    );
    const answer = await ask(
      "Commit everything with this message?",
      ["Yes", "No"],
      "Write what to change in the message",
    );
    if (answer === "No") return;
    if (answer === "Yes")
      return step("Commit", async () => {
        await Bun.$`git add -A`;
        await Bun.$`git -c commit.gpgSign=false commit --no-gpg-sign -m ${title} -m ${details}`;
      });
    correction = `\nA person read this message:\n${title}\n\n${details}\n\nThey want this changed:\n${answer}`;
  }
}
