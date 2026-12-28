---
name: dynast-reference
description: Exact specification of Dynast for agents - what step, agent, sh, ask, fresh, acp, and cli take, return, and throw, how dynast check rehearses a graph, what its errors mean, and how each command behaves. Use when writing or debugging a dynast.config.ts needs a precise answer, such as why a branch is missing from the chart, what an agent step returns, or how a graph receives arguments.
---

# Dynast reference

The source of the parts, for this exact version, is at the end. It wins over this text if they differ.

## The graph file

- Dynast looks for `dynast.config.ts` in the current folder, and then in each parent folder. The graph, its commands, and its agents all run in the folder that holds the file.
- Every exported function is a graph. `export default` is the one that a plain request runs. Do not export helpers.
- `import … from "dynast"` always gives the parts of the running Dynast, even when another version is installed in the project. That installed package only supplies types to the editor.
- The file runs on Bun, so `Bun.$`, `Bun.file`, and Node's modules are available.
- A string that the graph returns is printed to stdout. Any other result is ignored. Progress and questions go to stderr.
- An uncaught error stops the graph with exit code 1. A plain `Error` prints only its message, so write messages for the person. Others, such as a `TypeError`, print a stack.
- Nothing is saved between runs, and a stopped graph cannot resume.

## Parts

| Call                            | Returns                 | Throws                              | Results in `dynast check`                       |
| ------------------------------- | ----------------------- | ----------------------------------- | ----------------------------------------------- |
| `step(name, run, cases?)`       | What `run` returns      | What `run` throws                   | Each of `cases`, or `undefined` without them    |
| `agent(name, request, launch?)` | The answer, as a string | When the agent fails or stops early | `""`                                            |
| `sh(command)`                   | `{ ok, out }`           | Never for a failing command         | `ok: true` and `ok: false`, with an empty `out` |
| `ask(question, answers)`        | The chosen answer       | When stdin is closed                | Each answer                                     |

**`step`** is one box in the chart, and steps with the same name share it. The checker clones the examples with `structuredClone`, so they must be plain data. Steps inside a `step` run normally but do not appear in the chart.

**`agent`** starts a new session each time. There is no way to continue an earlier one. There is no option for structured output: have the agent write a file, and validate it in a `step`.

**`sh`** runs `sh -c`, with stdout and stderr together in `out`, without the newlines at the end. The command gets no input, so one that waits for an answer does not work. The command text is the name of the box. A command built from changing values gives a new box each time, so run that one with `Bun.$` inside a named `step`.

**`ask`** takes fixed answers, not free text. In a terminal a person picks one with the arrow keys, and the first is selected at the start. Otherwise Dynast reads a line that holds an answer or its number. Questions from parallel steps come one at a time.

**`fresh(load)`** imports a file again and returns its exports: `const { round } = await fresh(() => import("./round.ts"))`. It is not a step and has no box, but the checker follows the steps in the code it loads.

- Each call takes up edits to that file and to the files it imports, except packages in `node_modules`. Their variables start over, so pass in what a loop must remember.
- The code around the call stays as it was when the run started.
- When the new version cannot be loaded, `fresh` prints why and returns the last one that could. When the first version cannot be loaded, it throws.
- An error while the loaded code runs stops the graph as usual. New versions do not go through the checker first.

### Launchers

A launcher is a function that takes the request and returns a promise of the answer. Without one, `agent` uses `DYNAST_AGENT`, and then `claude-agent-acp`.

- `acp(command)` starts an agent that speaks the Agent Client Protocol. The answer is the text after its last tool call. When the agent asks for permission, the person gets the question, so a run without a person needs an agent that is already allowed to do its work. Dynast passes no MCP servers.
- `cli(command)` adds the request as the last argument. The answer is stdout. The command gets no input, so it cannot ask for permission.
- Both split `command` on spaces and know no quotes. Set variables with `env`: `acp("env ANTHROPIC_MODEL=haiku claude-agent-acp")`. For anything else, write a function.
- `DYNAST_AGENT` holds `acp:<command>`, or a command as for `cli`.

### Parallel steps

`Promise.all` runs steps at the same time and draws a fork and a join. When one throws and nothing catches it, the graph ends, and Dynast stops every process it started. When something catches it, the others keep running. Use `Promise.allSettled` to wait for all of them and look at each result.

## How the checker works

`dynast check` calls each graph many times. It replaces every step with one of its example results, until each result of each step has been followed. No step body runs. It then draws what it saw.

What follows from that:

- Code between steps, and at the top level of the file, runs for real.
- Every parameter without a default gets the string `"argument"`, including an optional one such as `request?`. A parameter with a default gets the default. A branch on a parameter is therefore followed on one side only.
- A branch on an agent's answer is followed only for the empty string.
- `catch` blocks are not followed, because steps never throw here.
- One path holds at most 60 steps. A longer one is treated as a loop.
- `console` is silent, and the clock and random numbers are fixed. Each path runs under two different clocks, to find graphs that depend on them.

So a clean result means that the followed paths run. When a branch is missing from the chart, look for a decision that was made outside a step, or for missing `cases`.

| Message                                            | Usual cause                                                                                |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `TypeError: undefined is not an object`            | The result of a `step` without `cases` is used                                             |
| `The steps change with the time or random numbers` | `Date` or `Math.random` outside a step, or a variable at the top level that keeps changing |
| `Waits for something outside step`                 | Something slow, such as a file, a process, or a timer, is awaited between steps            |
| `No path reaches the end`                          | Every path throws, for example `JSON.parse` on an agent's answer                           |
| `note: A path may never end`                       | A loop without a bound, or with one so high that a path passes 60 steps                    |
| `note: Ends without waiting for "…"`               | A missing `await`                                                                          |

Errors give exit code 1. Notes do not.

In the chart, a label such as `ok: false (visit 4)` means that the edge is first taken on the fourth visit to that box. That is how a retry limit shows. `Stops: …` is a `throw` with its message.

## Commands

| Command                              | Behavior                                                                                            |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `dynast run "request"`               | Runs the default graph. Without a graph file, asks an agent once                                    |
| `dynast run <name> [args...]`        | Runs a graph by name. The words become its arguments, all strings, and missing ones are `undefined` |
| `dynast check [files...]`            | Follows every path, and prints Mermaid to stdout and messages to stderr                             |
| `dynast view [files...]`             | The same, with the chart drawn as text                                                              |
| `dynast agent "request"`             | Asks an agent once, and prints the answer                                                           |
| `dynast ask "question" [answers...]` | Exits 0 for the first answer, and 1 for any other. The answers are Yes and No unless you give some  |
| `dynast skill [name]`                | Prints a skill. Without a name, prints `dynast`                                                     |
| `dynast help [command]`              | Explains one command, or lists them all. `dynast <command> --help` does the same                    |

A single word after `run` that matches a graph runs that graph. Anything else is the request for the default graph, and must be in quotes.

## Source of the parts
