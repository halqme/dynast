import { agent, ask, git, type GitChanges, sh, step } from "dynast";

export const agents = {
  default: "env ANTHROPIC_MODEL=sonnet claude-agent-acp",
  strong: "env ANTHROPIC_MODEL=opus claude-agent-acp",
  fast: "env ANTHROPIC_MODEL=haiku claude-agent-acp",
};

// A person decides what to commit, so agents leave their work uncommitted.
const LEAVE_UNCOMMITTED =
  "\nDo not commit. A person reviews the changes first.";

export default async function change(request: string) {
  requireRequest(request);
  const start = await step("Which commit is checked out?", head, ["a commit"]);
  const before = await git.snapshot();
  await agent("Do the work", request + LEAVE_UNCOMMITTED, {
    role: "strong",
  });
  if (await hasCommitted(start)) await uncommit(start);
  return review(request, before);
}

/** The work is what changed since `before`. Run by itself, it is all uncommitted changes. */
export async function review(request?: string, before = "HEAD") {
  const done = await git.changesSince(before, { name: "Read the work so far" });
  if (await isLargeChange(done))
    await agent(
      "Clean up the comments",
      `/pstack:no-comments The scope is \`${diff(done)}\`, new files included. Remove or change only comments that this diff adds. Change nothing outside the lines it adds, not even to fix what a comment explains, and rename nothing that existed before. Give every subagent these limits too, and undo any edit that breaks them.${LEAVE_UNCOMMITTED}`,
    );
  await pass();
  const goal = request
    ? `\nAlso report anything this request asked for that the work does not do.\n${request}`
    : "";
  while (true) {
    const changes = await git.changesSince(before);
    if (changes.files.length === 0) return "There is no work left to commit";
    const next = await ask(
      "The checks pass. What next?",
      ["Commit", "Review", "Stop"],
      "Write what to change",
    );
    if (next === "Stop") return;
    if (next === "Commit") return commit(changes);
    if (next !== "Review") {
      await agent(
        "Make the requested change",
        `A person looked at the work, \`${diff(changes)}\`, and wants this changed. Do only that.${LEAVE_UNCOMMITTED}\n${next}`,
        { role: "strong" },
      );
      await pass();
      continue;
    }
    const findings = await agent(
      "Review the changes",
      `Review only \`${diff(changes)}\`, new files included. Other uncommitted changes are a person's unfinished work, so leave them out. Report only bugs and needless complexity, each with its evidence. Work alone, without subagents. Do not change files.${goal}`,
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
    );
    await pass();
  }
}

/** `dynast run <graph>` passes no request. */
function requireRequest(request: string | undefined) {
  if (!request?.trim()) throw new Error("Give a request after the graph name");
}

/** Shows the work without what a person had left unfinished. */
function diff({ from, to }: GitChanges) {
  return `git diff ${from} ${to}`;
}

async function head() {
  return (await Bun.$`git rev-parse HEAD`.text()).trim();
}

function hasCommitted(start: string) {
  return step("Did the agent commit?", async () => (await head()) !== start, [
    true,
    false,
  ]);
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

function isLargeChange({ files }: GitChanges) {
  return step(
    "Is this a large change?",
    async () => {
      let added = 0;
      for (const file of files)
        if (/^(src|test)\//.test(file.path)) added += file.added ?? 0;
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
    );
  }
}

async function commit(changes: GitChanges) {
  const whole = changes.files.some((file) => file.mixed);
  if (
    whole &&
    (await ask(
      "Some files are mixed with uncommitted lines. Commit them whole, with those lines?",
      ["Stop", "Commit whole"],
    )) === "Stop"
  )
    return "Nothing was committed";
  const paths = changes.files.map((file) => file.path).join("\n");
  const { title, details } = await agent(
    "Write the commit message",
    `Read git log and \`${diff(changes)}\`, and write one commit message for what this diff changes in the files below. Its other files are already committed, and other uncommitted changes are not part of the commit, so leave both out. Do not commit.\n${paths}`,
    {
      role: "fast",
      fields: {
        title: "The subject line, in the style of git log",
        details:
          "The body: what changed and why, without repeating the title. Leave it empty when the title says enough",
      },
    },
  );
  await git.commit(changes, { title, details, whole, sign: false });
}
