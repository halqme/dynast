# Dynast

Dynast runs graphs of agents. A graph is a plain TypeScript function: the code decides what happens next, and agents do the work inside each step. Loops are `for`, branches are `if`, parallel work is `Promise.all`, and stopping is `throw`.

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

## Install

Dynast runs on [Bun](https://bun.sh) 1.5 or later.

```sh
npm install -g dynast
```

`bun add -g dynast` works too. For editor types in the project that holds your graph, also add it there:

```sh
npm install -D dynast
```

By default, each `agent` step runs Claude Code through [ACP](https://agentclientprotocol.com), the Agent Client Protocol, which needs its adapter:

```sh
npm install -g @agentclientprotocol/claude-agent-acp
```

To use another agent, set `DYNAST_AGENT` to `acp:<command>` for one that speaks ACP, such as `acp:codex-acp`, or to a command that takes the request as its last argument. A single step can pick its own agent with `acp(...)` or `cli(...)`.

## Use

Save the graph above as `dynast.config.ts` at the root of your project. Then draw it, and run it:

```sh
dynast view
dynast run "Add a --json flag to the list command"
```

A long request is easier to write in the terminal. Run `dynast run` without one, and a box opens as in a chat: Enter starts a new line, Meta+Enter or Cmd+Enter sends the request, and Tab gives it to another graph. Above the box are the steps the chosen graph takes. Press Ctrl+C or Ctrl+D twice to leave.

Before a graph runs, `dynast chat` helps settle what to ask for, such as the requirements or a design. It opens a conversation with the same agent, which remembers what you said until you leave. The agent reads files freely, and asks you before it changes anything, with "Don't allow" chosen first. When you are ready, press Tab: the agent writes the conversation up as one request, and you give it to the default graph, pick another graph by name, edit it in your editor, or keep talking. The chat needs an agent that speaks ACP.

`dynast view` follows every path without running any step, draws the chart in the terminal, and reports mistakes such as loops that never end or code that throws a `TypeError`.

<details>
<summary>The chart for the graph above</summary>

```text
                        ╭───────────╮
                        │  change   │
                        │ (default) │
                        ╰─────┬─────╯
                              │
                              │
                              │
                              ▼
                       ┌─────────────┐
                       │ Do the work │
                       └──────┬──────┘
                              │
                              │
                              │
                              ▼
                         ┌──────────┐
                         │ bun test │
                         └──┬─┬───┬─┘
                            │ │ ▲ │
                            │ │ │ │
            ┌───────────────┘ │ │ └───────────────────┐
            │                 │ └───┐                 │
            │                 │     │                 │
         ok: true         ok: false │        ok: false (visit 4)
            │                 │     │                 │
            │                 │     │                 ▼
            ▼                 ▼     │         ╭──────────────╮
       ┌────────┐      ┌────────────┴──┐      │  Stops: The  │
       │ Review │      │ Fix the tests │      │ tests still  │
       └────┬───┘      └───────────────┘      │ fail after 3 │
            │                                 │    fixes     │
            │                                 ╰──────────────╯
            │
            │
            │
            ▼
      ┌───────────┐
      │  Fix the  │
      │ findings? │
      └────┬─┬────┘
           │ │
           │ │
     ┌─────┘ └────┐
     │            │
    Fix           │
     │            │
     ▼            │
┌──────────┐      │
│ Fix the  │    Leave
│ findings │      │
└────┬─────┘      │
     │            │
     │            │
     └─────┐ ┌────┘
           │ │
           ▼ ▼
         ╭─────╮
         │ End │
         ╰─────╯
```

</details>

In a terminal, a running step shows its last few lines. When it ends, one line stays with how long it took, followed by the answer of an agent or the last lines of a command that failed. The rest goes to a log file, whose path is printed at the first step. `dynast run --verbose "request"` keeps everything on screen instead. In a pipe or CI, all output is printed, and `--quiet` shortens it. Options come before the request.

When the graph asks you something, pick an answer with the arrow keys or its number, and press Enter. Some questions end with a row where you can write your own answer.

Dynast runs in any terminal. In one that supports the [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status) (OSC 7501), such as [Rex](https://www.superlogical.com/rex), it also reports whether it is working, waiting for you, done, or failed, so you can see from outside the tab when a graph needs an answer. Nothing is reported when stderr is not a terminal.

`export default` is the graph that `dynast run "request"` uses. Every other exported function is a graph you run by name, with the rest of the words as its arguments: `dynast run review 12`. Without a `dynast.config.ts`, `dynast run "request"` asks an agent once.

## Commands

| Command                       | What it does                                                 |
| ----------------------------- | ------------------------------------------------------------ |
| `dynast chat`                 | Talk with an agent to settle a request, then hand it over    |
| `dynast run "request"`        | Run the default graph                                        |
| `dynast run <name> [args...]` | Run a named graph                                            |
| `dynast run`                  | Write a request in the terminal, and pick the graph with Tab |
| `dynast view [files...]`      | Follow every path without running steps, and draw the chart  |
| `dynast check [files...]`     | The same, but print the chart as Mermaid source              |
| `dynast once ["request"]`     | Ask an agent once, without a graph                           |
| `dynast skill [name]`         | Print a guide for agents                                     |
| `dynast help [command]`       | Explain one command, or list them all                        |

Because `once` exits with a status, small jobs need no graph at all:

```sh
until bun test; do dynast once "Fix the failing tests"; done
```

`dynast agent` is the old name of `dynast once`, and goes away in a later version.

## Parts

| Part                             | What it does                                                                            |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| `step(name, run, cases?)`        | Runs a function and returns its result. One box in the chart                            |
| `agent(name, request, launch?)`  | Asks an agent and returns its answer. Throws on failure                                 |
| `sh(command)`                    | Runs a shell command and returns `{ ok, out }`. Does not throw                          |
| `ask(question, answers, field?)` | Asks a person and returns the chosen answer. `field` adds a row for writing another one |
| `acp(command)`, `cli(command)`   | Make a `launch` for an agent that speaks ACP, or for a plain command                    |

`agent`, `sh`, and `ask` are built on `step`. Build what else you need on it too. Put anything with outside effects, or that changes from run to run such as the time, inside a `step`, because `dynast view` runs the code between steps for real.

## Let an agent write the graph

An agent can learn Dynast from the command line. Ask it for a graph, and point it at the help:

```text
Turn our release checklist into a dynast.config.ts. Start with `dynast help`.
```

The help leads it to `dynast skill`, which prints these guides for the version you have:

| Skill               | What it teaches                                                                 |
| ------------------- | ------------------------------------------------------------------------------- |
| `dynast`            | Writing a graph, and the mistakes to avoid                                      |
| `graph-engineering` | Whether work needs a graph, and how to divide it into steps, gates, and loops   |
| `dynast-workflows`  | Turning pstack, spec-driven development, or your own process into a graph       |
| `dynast-reference`  | The exact behavior of the parts, the checker, and the commands, with the source |

Each guide is a complete `SKILL.md`. To have your agent find one by itself, save the output of `dynast skill <name>` where it looks for skills.

## License

MIT
