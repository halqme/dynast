---
name: dynast-workflows
description: Turn a written way of working into a Dynast graph - pstack's poteto-mode and playbooks, spec-driven development such as GitHub Spec Kit, a team checklist, or any workflow skill. Use when someone wants pstack, spec-driven development, TDD, or their own process to run in Dynast, or asks which skills belong inside a step.
---

# Turn a workflow into a Dynast graph

Workflow skills and methods mix two things: the order of work, and how to do each piece. The order becomes code. How to do a piece stays with the agent.

## Method

1. Read the source itself, as installed now, and follow the files it points to. Do not work from memory or from the examples below. These tools change often.
2. List its phases, the file or result each one hands over, its loops, its gates, and the points where a person decides.
3. Translate:

   | In the source                         | In the graph                                                       |
   | ------------------------------------- | ------------------------------------------------------------------ |
   | "First … then …"                      | The order of the calls                                             |
   | "Must pass", "never skip", "STOP if"  | `sh` or `step`, then `if` and `throw`                              |
   | "At most N times"                     | A counter                                                          |
   | "Ask the user", "wait for approval"   | `ask`                                                              |
   | "In parallel"                         | `Promise.all`, with a separate place for each writer               |
   | "First one wins", "give up after …"   | A `signal`, from an `AbortController` or `AbortSignal.timeout(ms)` |
   | "For each task"                       | A `step` that reads a list, then `for`                             |
   | "Use model X for this role"           | A role in `agents`, such as `{ role: "strong" }`                   |
   | Advice on how to do one piece         | The request to that agent, or a skill named in the request         |
   | Rules for managing subagents or todos | Nothing. The graph does this now                                   |

4. Drop what this project does not need. Ask the person when the source leaves a real choice open.
5. Run `dynast check`, and compare the chart with your list, phase by phase. Tell the person what you left out and why.

A rule that the code enforces needs no reminder in a prompt.

## One conductor

The workflow skill is the blueprint you read now, not something the graph loads later. A step that loads an orchestrating skill has two conductors: both decide what comes next, and the inner one is invisible to the gates.

A skill fits in a step when it does one operation and returns: review this diff, clean these comments, sketch this design. A skill that picks its own playbook, or runs work from start to finish, does not.

Start the request with the skill's slash command if the agent supports it, with its plugin prefix if it has one, such as `/pstack:no-comments`. This also reaches skills that agents may not invoke on their own. A skill in `.agents/skills`, `.claude/skills`, or `.gemini/skills` can instead go in `agent(name, request, { skills: ["design"] })`: Dynast reads it into the request, so any agent can follow it, even one that does not have it installed.

## pstack

Checked against pstack 0.15.48. Read the installed files, because names and steps move.

`poteto-mode` is a conductor: it matches the task to a playbook in `playbooks/`, and the playbook lists the steps. Choose the playbooks that the person really uses, and make each one an exported graph. Do not load `poteto-mode` in a step.

| pstack skill                                | In Dynast                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------ |
| `poteto-mode`, `figure-it-out`              | Conductors. Read them, and write the graph instead                                   |
| `architect`, `no-comments`, `unslop`, `tdd` | One operation. Name it in a step                                                     |
| `interrogate`                               | One operation that starts several agents. Offer it with `ask`                        |
| `arena`                                     | The same, or `Promise.all` over worktrees when you want to see each candidate        |
| `swarm`                                     | `Promise.all`, unless the workers need the cloud                                     |
| `principle-*`                               | Name one in a request where it changes the work. Turn the checkable part into a gate |
| Role lines in the `pstack-models` rule      | One entry per role in `export const agents`, used with `{ role: … }`                 |

Its autonomy rules carry over as they are: reversible work goes on without a question, and `ask` comes before an irreversible write.

The heart of the Bug fix playbook is evidence: reproduce the bug first, and accept only a fix that makes the same reproduction pass. In a graph, the reproduction becomes a gate that no agent can talk its way past:

```ts
import { agent, ask, sh } from "dynast";

const REPRO = "sh repro.sh";

export default async function bugFix(report: string) {
  await reproduce(report);
  const cause = await agent(
    "Find the cause",
    `Find the cause of this bug. \`${REPRO}\` reproduces it. List the possible causes, and rule them out with evidence from running code until one is left. Do not fix it. Answer with the cause and its evidence.\n${report}`,
  );
  await agent(
    "Fix the cause",
    `Fix this bug at its cause with the smallest change. Do not edit repro.sh.\nBug: ${report}\nCause: ${cause}`,
  );
  await pass(report);
  if (
    (await ask("How deep should the review be?", ["Skip", "Interrogate"])) ===
    "Interrogate"
  ) {
    const findings = await agent(
      "Interrogate the fix",
      `/pstack:interrogate the uncommitted changes. They should fix this bug.\n${report}`,
    );
    if ((await ask("Fix the findings?", ["Fix", "Leave"])) === "Fix") {
      await agent("Fix the findings", findings);
      await pass(report);
    }
  }
}

async function reproduce(report: string) {
  let last = "";
  for (let tries = 0; tries < 3; tries++) {
    await agent(
      "Reproduce the bug",
      `Write repro.sh. It must exit with an error while this bug exists, and exit 0 once it is fixed. Do not fix the bug.\n${report}\n${last}`,
    );
    const repro = await sh(REPRO);
    if (repro.ok) {
      last = "The last repro.sh exited 0, so it does not show the bug.";
      continue;
    }
    const answer = await ask("Is this failure the reported bug?", [
      "No",
      "Yes",
    ]);
    if (answer === "Yes") return;
    last = `The last repro.sh failed for another reason:\n${repro.out.slice(-5_000)}`;
  }
  throw new Error("Could not reproduce the bug in 3 tries");
}

async function pass(report: string) {
  for (let fixes = 0; ; fixes++) {
    const result = await sh(`${REPRO} && make test`);
    if (result.ok) return;
    if (fixes === 3) throw new Error("The checks still fail after 3 fixes");
    await agent(
      "Correct the fix",
      `The checks fail after a fix for this bug. Correct the fix. Do not edit repro.sh or weaken a test.\nBug: ${report}\nOutput:\n${result.out.slice(-20_000)}`,
    );
  }
}
```

A failing script alone does not prove that the bug was reproduced, since a typo fails too. That is why a person looks once.

## Spec-driven development

Checked against GitHub Spec Kit 1.5.1. Other kits use other names for much the same flow.

The method is a chain of files, each approved before the next one is made from it: a spec (what and why, with testable criteria), a plan (how), tasks, and then the code. The chain suits a graph well, because files are the state that fresh agents need.

| Spec Kit command | In the graph                                                                          |
| ---------------- | ------------------------------------------------------------------------------------- |
| `constitution`   | A file in the repository that requests point to. Rules a tool can check become checks |
| `specify`        | An agent writes the spec. At most 3 open questions stay marked in it                  |
| `clarify`        | A `step` finds the marks, and a person settles them                                   |
| `plan`, `tasks`  | An agent writes each file. A `step` validates the tasks                               |
| `analyze`        | A read-only agent compares the files before any code is written                       |
| `implement`      | `for` over the tasks, with the checks after each one                                  |

When Spec Kit is installed, a step can call one of its commands, such as `/speckit.plan`, since each one makes its files and returns. Look up the exact command names in the project, because they differ between agents. Do not call one that asks questions in the chat, such as `clarify`: an agent in a step has nobody to answer it. `implement` works through every task by itself, so use the loop instead.

```ts
import { agent, ask, sh, step } from "dynast";

const SPEC = "specs/spec.md";
const PLAN = "specs/plan.md";
const TASKS = "specs/tasks.json";

type Task = { title: string; done: boolean };

export default async function feature(request: string) {
  await agent(
    "Write the spec",
    `Write ${SPEC} for the request below: what to build, why, and acceptance criteria that can be tested. Leave out how. Decide small things yourself and list them as assumptions. Mark at most 3 questions that change the scope as [NEEDS CLARIFICATION: question, with options].\n${request}`,
  );
  await approve(SPEC);
  return plan();
}

export async function plan() {
  await agent(
    "Write the plan",
    `Read ${SPEC} and the code it touches. Write ${PLAN}: the design, the files to change, and how each acceptance criterion will be tested.`,
  );
  await approve(PLAN);
  await agent(
    "Split the plan into tasks",
    `Read ${SPEC} and ${PLAN}. Write ${TASKS}, a JSON array of {"title": string, "done": false} with unique titles, in the order to do them. Every task must leave the checks passing, and every acceptance criterion needs a task.`,
  );
  return implement();
}

export async function implement() {
  for (const task of await unfinishedTasks()) {
    await agent(
      "Do the task",
      `Read ${SPEC} and ${PLAN}. Do only this task, with its tests. Do not edit the files in specs/.\n${task.title}`,
    );
    await pass();
    await markDone(task);
  }
  return agent(
    "Compare the result with the spec",
    `For each acceptance criterion in ${SPEC}, say whether the code meets it, and name the test that proves it. Do not change files.`,
  );
}

async function approve(file: string) {
  while (true) {
    const isOpen = await step(
      `Does ${file} have open questions?`,
      async () => (await Bun.file(file).text()).includes("[NEEDS"),
      [false, true],
    );
    const answer = await ask(
      isOpen
        ? `Answer the open questions in ${file}. Then?`
        : `Read ${file}. Then?`,
      isOpen ? ["Revise", "Stop"] : ["Revise", "Approve", "Stop"],
    );
    if (answer === "Approve") return;
    if (answer === "Stop") throw new Error(`${file} was not approved`);
    await agent(
      `Revise ${file}`,
      `A person wrote answers and notes into ${file}. Work them into the text, and remove the marks and notes that are settled.`,
    );
  }
}

function unfinishedTasks() {
  return step(
    "Read the unfinished tasks",
    async () => (await readTasks()).filter((task) => !task.done),
    [[{ title: "a task", done: false }], []],
  );
}

async function readTasks(): Promise<Task[]> {
  const tasks: unknown = await Bun.file(TASKS).json();
  const isTask = (task: Partial<Task> | null) =>
    typeof task?.title === "string" && typeof task.done === "boolean";
  if (!Array.isArray(tasks) || tasks.length === 0 || !tasks.every(isTask))
    throw new Error(`${TASKS} must hold a list of {title, done}`);
  return tasks;
}

function markDone(done: Task) {
  return step("Mark the task as done", async () => {
    const tasks = (await readTasks()).map((task) =>
      task.title === done.title ? { ...task, done: true } : task,
    );
    await Bun.write(TASKS, JSON.stringify(tasks, null, 2));
  });
}

async function pass() {
  for (let fixes = 0; ; fixes++) {
    const test = await sh("make test");
    if (test.ok) return;
    if (fixes === 3) throw new Error("The tests still fail after 3 fixes");
    await agent(
      "Fix the tests",
      `The tests fail. Fix the cause without weakening a test.\n${test.out.slice(-20_000)}`,
    );
  }
}
```

What to take from it:

- A person writes answers and notes into the file, next to the text they are about, and then chooses "Revise". For a short remark, the third argument of `ask` gives them a field instead. Nothing is approved while a question is open, because the graph does not offer it.
- The code marks a task as done, after the checks pass. An agent would mark it when it believes so.
- `plan` and `implement` are graphs of their own. After a stop, `dynast run implement` goes on with the unfinished tasks.
- The tasks run one after another. Run some of them together only when they touch different files and each has its own worktree.

Do not send every change through this. A spec for a one-line fix costs more than the fix. Keep a short graph beside it, or let the person choose the path at the start.
