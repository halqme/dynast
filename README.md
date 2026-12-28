# Dynast

Dynast is a thin runtime for running graphs of agents. A graph is a plain TypeScript function: the code decides what happens next, and agents do the work inside each step. Loops and branches are ordinary `for` and `if`.

## Install

Dynast needs [Bun](https://bun.sh) and is not on npm yet. From a checkout of this repository:

```sh
bun install
bun run build:types
bun link
```

This puts the `dynast` command in Bun's global bin directory. For editor types, run `bun link dynast` in the project that holds your graph.

By default, Dynast runs Claude Code through ACP, the Agent Client Protocol:

```sh
npm install -g @agentclientprotocol/claude-agent-acp
```

To use another agent, set `DYNAST_AGENT` to a command that takes the request as its last argument, or to `acp:<command>` for one that speaks ACP.

## Example

Save this as `dynast.config.ts` in your project. It makes a change, gives the agent three tries to fix failing tests, then asks you what to do with the review.

```ts
import { agent, ask, sh } from "dynast";

export default async function change(request: string) {
  await agent("Do the work", request);

  for (let fixes = 0; ; fixes++) {
    const test = await sh("bun test");
    if (test.ok) break;
    if (fixes === 3) throw new Error("The tests still fail after 3 fixes");
    await agent("Fix the tests", `The tests fail. Fix the cause.\n${test.out}`);
  }

  const findings = await agent("Review", "Review the uncommitted changes");
  if ((await ask("Fix the findings?", ["Fix", "Leave"])) === "Fix") {
    await agent("Fix the findings", findings);
  }
}
```

Check the graph, then run it:

```sh
dynast check
dynast run "Add a --json flag to the list command"
```

`dynast check` follows every path without running any steps, prints a Mermaid flowchart, and reports mistakes such as loops that never end.

Run `dynast help` for all commands, or `dynast skill` for a guide to writing graphs that you can give to an agent.
