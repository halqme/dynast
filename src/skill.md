---
name: dynast
description: Write or change a dynast.config.ts, the graph that runs agents, commands, and questions to a person in a fixed order. Use when asked to create a Dynast graph, or to turn a workflow skill, a playbook, or a method such as spec-driven development into one.
---

# Write a Dynast graph

A graph is a TypeScript function in `dynast.config.ts`. The code decides what happens next. Agents do the work inside each step.

## Turn a workflow into a graph

Workflow skills, such as pstack's `poteto-mode` and its playbooks, spec-driven development kits, or someone's own notes, mix two things: the order of work, and how to do each piece. Split them.

1. Read the source itself, as installed now. Do not work from memory or from its summary. Follow the files it points to.
2. List its phases, loops, gates, and the points where a person decides. Those become code: `for`, `if`, `throw`, `Promise.all`, `ask`.
3. Turn every "must pass", "never skip", and "at most N times" into a command result or a counter. A rule that the code enforces needs no reminder in a prompt.
4. Leave judgment to the agent. Give a step one job, and name a skill for it only when the skill covers that one job.
5. Drop what this project does not need. Ask the person when the source leaves a real choice open.

The workflow skill is the blueprint you read now, not something the graph loads later. Once the graph exists, it replaces that skill. A step that loads an orchestrating skill has two conductors. To customize the workflow, change the graph.

A skill fits in a step when it does one operation and returns: review this diff, clean these comments, sketch this design. A skill that picks its own playbook, or runs work from start to finish, does not.

Start the request with the skill's slash command if the agent supports it. This also reaches skills that agents may not invoke on their own.

## Keep in mind

- Each `agent` call starts with no memory of earlier steps. Pass what it needs: an earlier answer, or a file to read. Specs and plans that several steps share belong in files.
- Do not branch on an agent's prose. Branch on a command's result, a person's answer, or a `step` that returns a checked value and lists its example results.
- Put outside effects and changing values, such as the time, inside `step`. Keep step names constant.
- Bound every loop that an agent drives.
- Steps in `Promise.all` share the working directory. Give writers separate places.
- Ask a person before anything that is hard to undo.
- Mind the cost. Every step pays for a fresh context, and a skill that fans out to several models multiplies it. Give routine steps a cheaper launcher, such as `acp("env ANTHROPIC_MODEL=haiku claude-agent-acp")`, and let a person choose the expensive ones.
- Keep the chart small enough to read at a glance. Start with the phases that matter and add more after real runs. Put housekeeping commands inside one named `step`, because each `sh` is a box labeled with its whole command.

## Example

```ts
import { agent, ask, sh } from "dynast";

export default async function change(request: string) {
  await agent("Do the work", request);
  for (let fixes = 0; ; fixes++) {
    const test = await sh("make test");
    if (test.ok) break;
    if (fixes === 3) throw new Error("Tests still fail after 3 fixes");
    await agent("Fix the tests", `The tests fail. Fix the cause.\n${test.out}`);
  }
  const findings = await agent(
    "Review",
    "/some-review-skill the uncommitted changes",
  );
  if ((await ask("Fix the findings?", ["Fix", "Leave"])) === "Fix") {
    await agent("Fix the findings", findings);
  }
}
```

## Finish

Run `dynast check`. It follows every path without running step bodies, draws the flowchart, and reports mistakes. Compare the chart with the source workflow, phase by phase, and show it to the person. A clean check does not prove that this is the flow they wanted.

`dynast help` lists the commands. The parts, straight from the source of this version:
