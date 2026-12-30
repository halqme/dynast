import { agent, ask, git, type GitChanges, sh, step } from "dynast";

// The person's claude.ai connectors cost each agent thousands of tokens. Only "strong" keeps them,
// since it reads the person's rules in Linear.
export const agents = {
  default:
    "env ANTHROPIC_MODEL=sonnet ENABLE_CLAUDEAI_MCP_SERVERS=false claude-agent-acp",
  strong: "env ANTHROPIC_MODEL=opus claude-agent-acp",
  fast: "env ANTHROPIC_MODEL=haiku ENABLE_CLAUDEAI_MCP_SERVERS=false claude-agent-acp",
};

// A person decides what to commit, so agents leave their work uncommitted.
const LEAVE_UNCOMMITTED =
  "\nDo not commit. A person reviews the changes first.";

export default async function change(request: string) {
  requireRequest(request);
  const start = await step("Which commit is checked out?", head, ["a commit"]);
  const before = await git.snapshot();
  const { brief, questions } = await agent(
    "Look into the request",
    lookInto(request),
    {
      role: "strong",
      fields: {
        brief:
          "For the agent that does the work: what to reach, what you saw and tried with what came out, the way to take, and how to see in use that it is done",
        questions:
          "For the person, in the language of the request: the choices that only they can make, each with its options and your recommendation. Empty when there are none",
      },
    },
  );
  const settled = await settle(questions);
  if (settled === undefined) return "Nothing was changed";
  await agent(
    "Do the work",
    `${request}\nAnother agent looked into it first and found this. Depart from it where you see that something in it does not hold:\n${brief}${settled}${LEAVE_UNCOMMITTED}`,
    { role: "strong" },
  );
  if (await hasCommitted(start)) await uncommit(start);
  // The brief stays out, so that the work is not tried through the same eyes.
  return review(request + settled, before);
}

/** Requests prepared outside the graph went well: how things are now seen in use, ways tried, and the person's choices settled. */
function lookInto(request: string) {
  return [
    "A person asked for this in this repository. Another agent will do it after you, and knows only the request and what you write. Do not do it. Find out what that agent would otherwise get wrong.",
    "- Work out what the person wants to be different when they use it. A way of doing it that they name may be a guess: see whether it holds, and say so when it does not.",
    "- Look at how it is now by using it, not only by reading: make the trouble happen, or do by hand what they want, in a throwaway folder outside this repository.",
    "- When there are several ways and trying can settle it, try them in small and go by what came out.",
    "- A choice that only the person can make, because it depends on what they want and no trial settles it, is a question for them. Ask only what changes the work, with the options and the one you would take. Most requests have none.",
    "Keep it as short as the request allows: a small, clear request needs a line or two, and no trials. Work alone, without subagents. Change no file in this repository. Stop every process you start by its ID, and remove your throwaway folders.",
    "",
    request,
  ].join("\n");
}

/**
 * The questions and the person's answer, for the agents that follow, or undefined when they stop.
 * A small request has no questions, and goes on without waiting for anyone.
 */
async function settle(questions: string) {
  const asked = await step(
    "Are there questions for the person?",
    async () => questions.trim() !== "",
    [true, false],
  );
  if (!asked) return "";
  const answer = await ask(
    "Answer the questions above",
    ["As recommended", "Stop"],
    "Write your answers",
  );
  if (answer === "Stop") return undefined;
  const given =
    answer === "As recommended"
      ? "Take the recommended option for each."
      : answer;
  return `\nA person was asked these questions:\n${questions}\nTheir answer, which the work must follow:\n${given}`;
}

/** The work is what changed since `before`. Run by itself, it is all uncommitted changes. */
export async function review(request?: string, before = "HEAD") {
  const done = await git.changesSince(before, { name: "Read the work so far" });
  const large = await isLargeChange(done);
  if (large)
    await agent(
      "Clean up the comments",
      `/pstack:no-comments The scope is \`${diff(done)}\`, new files included. Remove or change only comments that this diff adds. Change nothing outside the lines it adds, not even to fix what a comment explains, and rename nothing that existed before. Give every subagent these limits too, and undo any edit that breaks them.${LEAVE_UNCOMMITTED}`,
    );
  await pass();
  // A large change is tried before the first question, since its bugs were found by using it.
  let breakFirst = large;
  while (true) {
    const changes = await git.changesSince(before);
    if (changes.files.length === 0) return "There is no work left to commit";
    const next = breakFirst
      ? "Try to break it"
      : await ask(
          "The checks pass. What next?",
          ["Commit", "Try to break it", "Stop"],
          "Write what to change",
        );
    breakFirst = false;
    if (next === "Stop") return;
    if (next === "Commit") return commit(changes);
    if (next !== "Try to break it") {
      await agent(
        "Make the requested change",
        `A person looked at the work, \`${diff(changes)}\`, and wants this changed. Do only that.${LEAVE_UNCOMMITTED}\n${next}`,
        { role: "strong" },
      );
      await pass();
      continue;
    }
    const findings = await agent(
      "Try to break the work",
      tryToBreak(changes, request),
      { role: "strong" },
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
      `Make each of these findings happen yourself. Look for the cause behind those that hold, as several may share one, and fix that rather than each symptom. Then do the same again, and see that it no longer happens. Add a test only for behavior that a later change could break without anyone noticing, not one for each finding. Say which findings you did not fix, and why.${LEAVE_UNCOMMITTED}${wish}\n${findings}`,
      { role: "strong" },
    );
    await pass();
  }
}

/** Tests passing missed every bug found so far. Using the work, and trying to break it, found them. */
function tryToBreak(changes: GitChanges, request?: string) {
  const goal = request
    ? `\nAlso report anything this request asked for that the work does not do.\n${request}`
    : "";
  return [
    `The work is \`${diff(changes)}\`, new files included, by another agent, and its tests pass. So look for what they miss: use it as a person would, and try to break it. Other uncommitted changes are a person's unfinished work, so leave them out.`,
    `From ${request ? "the request" : "the work"} and from how the code works, list situations that no test covers, such as other orders and timings, the same thing done again or combined with another, every other way in, and what an earlier failure leaves behind. Then make the most likely ones happen, in throwaway folders outside this repository, and look at what comes out.`,
    `Report only failures that you saw happen, worst first, each with the commands that show it, what came out, and what ${request ? "the request asks for" : "should have come out"}. Reading code is for choosing what to try, and is no evidence. When nothing fails, say in short what you tried.`,
    `Work alone, without subagents. Change no file in this repository. Stop every process you start by its ID, never by a name or pattern, and remove your throwaway folders.${goal}`,
  ].join("\n");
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
    const result = await checks();
    if (result.ok) return;
    if (fixes === 3) throw new Error("The checks still fail after 3 fixes");
    await agent(
      "Fix the checks",
      `The checks fail. Fix the cause.${LEAVE_UNCOMMITTED}\n${result.out.slice(-20_000)}`,
    );
  }
}

/**
 * The quick checks first, then the tests from the source and with the built program, side by side.
 * Both stay: the built program once failed alone.
 */
async function checks() {
  const quick = await sh(
    "bun run lint && bun fmt --check . && bun check --no-script",
  );
  if (!quick.ok) return quick;
  const runs = await Promise.all([
    sh("bun test"),
    sh("bun run build && DYNAST_BIN=$PWD/dist/dynast bun test"),
  ]);
  return runs.find((run) => !run.ok) ?? { ok: true, out: "" };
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
