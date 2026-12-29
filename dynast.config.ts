import { acp, agent, ask, sh, step } from "dynast";

const opus = acp("env ANTHROPIC_MODEL=opus claude-agent-acp");
const sonnet = acp("env ANTHROPIC_MODEL=sonnet claude-agent-acp");
const haiku = acp("env ANTHROPIC_MODEL=haiku claude-agent-acp");

// A person decides what to commit, so agents leave their work uncommitted.
const LEAVE_UNCOMMITTED =
  "\nDo not commit. A person reviews the changes first.";

// Git ignores this folder, so a mockup never reaches the checks or a commit.
const MOCKUPS = ".dynast/proposal";
const PROPOSAL = `${MOCKUPS}/README.md`;

export default async function change(request: string) {
  requireRequest(request);
  const start = await head();
  await agent("Do the work", request + LEAVE_UNCOMMITTED, opus);
  return review(request, start);
}

/** For a request that is still vague: a person sees and approves the result's shape before the work. */
export async function propose(request: string) {
  requireRequest(request);
  await agreeOnProposal(request);
  const result = await change(
    `${request}\n\nA person approved ${PROPOSAL} and the mockups beside it as the shape of the result. Read them first, and build what they show. Where they differ from the request above, they win. The mockups are throwaway, so write the real code to the standard of this repository. Do not edit ${MOCKUPS}.`,
  );
  // A run that stopped earlier keeps its proposal, so that the next one can resume it.
  await clearProposal("Clear the finished proposal");
  return result;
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
        `Verify these findings and fix the ones that hold.${LEAVE_UNCOMMITTED}\n${findings}`,
        sonnet,
      );
      await pass();
    }
  }
}

/** `dynast run <graph>` passes no request. */
function requireRequest(request: string | undefined) {
  if (!request?.trim()) throw new Error("Give a request after the graph name");
}

async function agreeOnProposal(request: string) {
  const rules = `Write only inside ${MOCKUPS}. Do not start the real work. End your answer with how to see each mockup: the exact command to run or file to open.`;
  // Resume comes first, so that a hurried Enter deletes nothing.
  const resume =
    (await hasProposal()) &&
    (await ask(`${PROPOSAL} is left from an earlier run. Use it?`, [
      "Resume",
      "Start over",
    ])) === "Resume";
  if (!resume) await draftProposal(request, rules);
  while (true) {
    await step("Is there a proposal?", async () => {
      if (!(await readProposal()))
        throw new Error(`The agent did not write ${PROPOSAL}`);
    });
    // Revise comes first, so that a hurried Enter does not start the work.
    const answer = await ask(
      `Is this what you want? Write any changes into ${PROPOSAL}`,
      ["Revise", "Approve", "Stop"],
    );
    if (answer === "Approve") return;
    if (answer === "Stop") throw new Error("The proposal was not approved");
    await agent(
      "Revise the proposal",
      `A person looked at the proposal in ${MOCKUPS} and wrote notes and answers into ${PROPOSAL}. Work them into the text and the mockups, and remove the notes that are settled. If they chose one mockup, delete the others. Keep what they did not object to.
${rules}
The original request:
${request}`,
      opus,
    );
  }
}

async function draftProposal(request: string, rules: string) {
  await clearProposal("Clear the last proposal");
  await agent(
    "Propose the result",
    `Someone made the request below, and it may be vague. Before any real work, show them what they would get, so that they can correct it.
Read the code it touches. Then write ${PROPOSAL}, short and in the language of the request: what will be different for the person who uses it, what stays as it is, what you assumed, and what you need them to decide.
If the request changes anything people see or operate, also make a mockup beside it that they can open or run, with realistic content and the states that matter. It must look and behave like the real thing where that affects the decision, such as a script for a terminal screen or an HTML file for a web page. If the look is open, make two or three that differ in approach, and say which one you recommend.
${rules}
${request}`,
    opus,
  );
}

function clearProposal(name: string) {
  return step(name, async () => {
    await Bun.$`rm -rf ${MOCKUPS}`;
  });
}

function hasProposal() {
  return step("Is a proposal left from before?", readProposal, [false, true]);
}

async function readProposal() {
  const proposal = Bun.file(PROPOSAL);
  return (await proposal.exists()) && (await proposal.text()).trim() !== "";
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
