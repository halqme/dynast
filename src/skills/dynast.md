---
name: dynast
description: Write, change, review, or debug a dynast.config.ts, the TypeScript graph that runs agents, commands, and questions to a person in a fixed order. Use whenever someone mentions Dynast or dynast.config.ts, wants agent work to follow the same steps every time, or gets an error or a surprising chart from dynast check, view, or run.
---

# Write a Dynast graph

A graph is a TypeScript function in `dynast.config.ts`. The code decides what happens next. Agents do the work inside each step.

Three more guides go deeper. Print one with `dynast skill <name>` when you need it:

- `graph-engineering`: whether the work needs a graph at all, and how to divide it into steps, gates, and loops.
- `dynast-workflows`: turning pstack, spec-driven development, or another written method into a graph.
- `dynast-reference`: the exact behavior of every part, of the checker, and of the commands. `dynast help <command>` explains a single command. Read the reference before you rely on a detail that is not on this page.

## Steps

1. Read the project: its existing `dynast.config.ts`, and the commands that build, test, and lint it. Gates call these commands, so run them once to see that they work.
2. Write down the phases, what proves that each one is done, and where a person decides. Ask the person when a choice is theirs.
3. Write the smallest graph that covers those phases.
4. Run `dynast check` and fix what it reports. Then read the chart against the list from step 2, because a clean check only proves that the graph can run, not that it is the right flow.
5. Show the person the chart, with `dynast view`, and say what each question will ask them.

Do not start `dynast run` yourself to try the graph out unless the person agrees. It starts real agents, which cost money and change files.

## Example

```ts
import { agent, ask, sh } from "dynast";

export default async function change(request: string) {
  await agent("Do the work", request);
  await pass();
  const findings = await agent(
    "Review",
    `Review the uncommitted changes, including new files. Report bugs, and anything this request asked for that is missing. Do not change files.\n${request}`,
  );
  if ((await ask("Fix the findings?", ["Fix", "Leave"])) === "Fix") {
    await agent(
      "Fix the findings",
      `Verify these findings and fix the ones that hold.\n${findings}`,
    );
    await pass();
  }
}

async function pass() {
  for (let fixes = 0; ; fixes++) {
    const test = await sh("make test");
    if (test.ok) return;
    if (fixes === 3) throw new Error("The tests still fail after 3 fixes");
    await agent(
      "Fix the tests",
      `The tests fail. Fix the cause.\n${test.out.slice(-20_000)}`,
    );
  }
}
```

The reviewer gets the original request, or it could not notice missing work. The checks run again after the last edit, or a fix could break them unseen. `pass` is not exported, because every exported function becomes a graph that people can run by name.

## What goes wrong

### Requests to agents

- **An agent remembers nothing from earlier steps.** Each `agent` call is a new session. Put what it needs in the request: the original request, an earlier answer, or the path of a file to read.
- **Handing work from agent to agent is paid for each time.** The next one reads the code again. When the same agent can go on, such as from looking into a request to doing it and mending it, use `const talk = conversation({ role })` and `talk.agent(name, request)`. Give an agent that judges the work a session of its own.
- **An ignored answer hides a refusal.** An agent that answers "this is unclear, so I stopped" has not failed, and the graph moves on. Follow the step with a gate that sees the difference, such as a test, a check that files changed, or a question to the person.
- **Long output crowds out the request.** Cut command output with `.slice(-20_000)`. The end usually holds the error.
- **A reviewer that edits is no longer a reviewer.** Say "Do not change files", and fix in a separate step.
- **A tool on offer is not a tool used.** `agent(name, request, { mcp, skills })` gives the agent MCP servers and skills, but it decides whether to use them. Check the result in the next step, such as a file that must exist, rather than trusting the answer.

### Branches

- **Do not branch on an agent's prose.** `answer.includes("LGTM")` breaks when the wording changes. The checker cannot warn you either: it sees an empty answer, follows one side only, and still reports no mistakes. Branch on a command, on `ask`, on `decide`, or on a `step` that returns a checked value.
- **Do not cut values out of an agent's prose either.** When code needs parts of the answer, such as a commit title and body, name them in `fields`: `const { title, details } = await agent(name, request, { fields: { title: "The subject line", details: "The body" } })`.
- **When an agent must choose where the graph goes, use `decide`.** It returns one of the choices, typed as their union, and the checker follows each one:

  ```ts
  const next = await decide("Where next?", findings, [
    "Fix",
    "Back to design",
    "Finish",
  ]);
  ```

  The agent cannot answer anything else, and its short reason goes to the screen and the log, not to the graph. Nothing is added to the choices, so when it may be unable to choose, offer a way out such as `"Ask a person"`, and follow it with `ask`.

- **List the example results of every `step` whose result you use.** The checker does not run step bodies. Without `cases` the result is `undefined` there, and only one side of a branch is drawn. For a list, give one with an item and an empty one: `[["a task"], []]`.

### Between steps

- **`dynast check` runs the code between steps for real,** and so does anything at the top level of the file. Reading files, calling the network, and changing things belong inside `step`. So do the time and random numbers.
- **Keep state inside the graph function.** A counter at the top level of the file survives from one rehearsed path to the next, and the check fails with a misleading message about time or random numbers.
- **Keep step names constant.** Steps that share a name share a box. A name built from a task title gives each run a different chart. Put the title in the request.

### Parts

- **Make a part that you reuse, or that runs alone, a `graph`.** `export const commit = graph("Commit", async () => { … })` is one box in the chart of every graph that calls it, with its steps drawn once on their own, and `dynast run commit` runs it alone. A plain helper function such as `pass` above is fine when its steps belong in the chart of the graph that calls it.
- **Name each part once.** Graphs with the same name share a box, as steps do.

### Commits

- **Do not commit with `sh("git add -A && git commit …")`.** It takes in what the person had left unfinished. Call `git.snapshot()` before the agents start, and commit only what changed since:

  ```ts
  const before = await git.snapshot();
  await agent("Do the work", `${request}\nDo not commit.`);
  const changes = await git.changesSince(before);
  if (changes.files.length === 0) return "There is nothing to commit";
  const whole = changes.files.some((file) => file.mixed);
  if (whole) {
    const answer = await ask(
      "Some of the work builds on your uncommitted lines. Commit those files whole?",
      ["Stop", "Commit whole"],
    );
    if (answer === "Stop") return;
  }
  await git.commit(changes, { title: "Add a --json flag", whole });
  ```

- **Commit what was checked.** `git.commit` holds the files as they were when `git.changesSince` read them, so read the changes again after a later step edits files. Give a reviewer the same changes: `` `git diff ${changes.from} ${changes.to}` ``.
- **Give repeated Git steps a `name`.** Two calls of `git.changesSince` share the box "Read the changes" otherwise. For branches, pushes, and worktrees, use `sh`. `dynast-reference` lists the limits.

### Loops and failures

- **Bound every loop that an agent drives,** and throw a message that says what still fails. Two to five attempts is usual, because an agent that failed three times on the same output rarely succeeds on the tenth. A loop that a person can leave needs no bound.
- **`dynast resume` goes on with a run that was cut off,** and the graph needs nothing for it. It runs the graph again from the start, and each step that had finished gives its kept result instead of running. The code between steps runs again, so keep outside effects inside steps. A step is known by its name, kind, place, and what it was given, and for `step` by the source of its function, not by the values that function reads from around it. A result that does not come back exactly, such as an instance of a class or a `Buffer`, is made again, so return plain data, `Date`s, and `Map`s. An `agent` or `decide` step that was cut off, or whose failure stopped the graph, goes on with its agent's own conversation when the agent can, and is asked to check its half-done work. Before the first step that runs, the person is asked about files that are not as the last finished step left them. `dynast-reference` lists the limits.
- **A failure that the graph catches is a dotted arrow labeled `fails`.** The checker makes each step but `sh` throw, and follows the graph wherever it goes on, through `try`, `.catch()`, or `Promise.allSettled`, so the steps after it are checked too. A way that only a stop by a `signal` takes is labeled `stopped`. A failure that nothing catches is not drawn, except from steps that ran before it left, such as in a `finally`, which end at `Fails`. Often it is better not to catch: stopping is the right end for a graph that cannot continue.

### Parallel work

- **Steps in `Promise.all` share the working directory.** Reading together is safe. Writers need separate places, such as a git worktree each, given to each agent as `cwd`, and a step that joins the results. The graph makes and removes the worktrees, and `sh` reaches one with `cd`.
- **One failure ends all of them.** When a step in `Promise.all` throws and nothing catches it, Dynast stops the other steps and exits. When something catches it, the others go on, changing files and using tokens, until you stop them through their `signal`.
- **Stop what is no longer wanted.** A `Promise.race` against a timer moves the graph on, but the step that lost goes on. Give the step a `signal` instead, which `agent`, `talk.agent`, `decide`, `sh`, and `ask` take. A time limit is `sh("bun test", { signal: AbortSignal.timeout(600_000) })`. To take the first and stop the rest:

  ```ts
  const rest = new AbortController();
  const { signal } = rest;
  const tries = [
    agent("Try one way", request, { cwd: one, signal }),
    agent("Try another way", request, { cwd: other, signal }),
  ];
  const first = await Promise.any(tries);
  rest.abort();
  await Promise.allSettled(tries);
  ```

  Wait for the stopped steps, as above, before you touch their files: only then has everything they started ended. Their half-done work stays in the files.

- **Branch on what the stopped step gave, not on `signal.aborted`.** A stopped `sh` returns `stopped: true`, and the others throw, with the `name` `"TimeoutError"` or `"AbortError"`. `dynast resume` gives those again, and the checker follows both. `signal.aborted` may be another value in a resume, which then takes another way, and in the checker it shows no branch.

### People and cost

- **Ask before anything that is hard to undo:** pushing, publishing, deleting, sending. Put the safe answer where a hurried Enter does no harm, since the first answer is selected at the start.
- **Let the person say what is wrong.** `ask("Is this right?", ["Approve", "Stop"], "Write what to change")` adds a field for their own words. Handle each fixed answer first, and pass anything else to the next agent. `ask("What should change?", [], "Write it here")` takes only text.
- **Do not ask about what a command can answer.** People stop reading questions that always get the same answer.
- **Every step pays for a fresh context.** Give routine steps a cheaper role, such as `{ role: "fast" }` with `fast: "env ANTHROPIC_MODEL=haiku claude-agent-acp"` in `export const agents`. Use roles rather than `launch`, so a person can replace each one in `dynast.local.ts`. A skill that starts several agents multiplies the cost, so let a person choose it.
- **Keep the chart small enough to read at a glance.** Each `sh` is a box labeled with its whole command, so put housekeeping commands together inside one named `step`.
