---
name: dynast-reference
description: Exact specification of Dynast for agents - what step, agent, sh, ask, and acp take, return, and throw, how a step gets skills and MCP servers, how dynast check rehearses a graph, what its errors mean, and how each command behaves. Use when writing or debugging a dynast.config.ts needs a precise answer, such as why a branch is missing from the chart, what an agent step returns, or how a graph receives arguments.
---

# Dynast reference

The source of the parts, for this exact version, is at the end. It wins over this text if they differ.

## The graph file

- Dynast looks for `dynast.config.ts` in the current folder, and then in each parent folder. The graph, its commands, and its agents all run in the folder that holds the file.
- Every exported function is a graph. `export default` is the one that a plain request runs. Do not export helpers.
- `export const agents` names the project's agents by role. See [Agents and roles](#agents-and-roles).
- `dynast.local.ts` in the same folder is a person's own file, kept out of Git. Dynast reads only its `agents` from it, and ignores the rest without a word, so graphs in it never run. It is imported, so its top-level code runs.
- `import … from "dynast"` always gives the parts of the running Dynast, even when another version is installed in the project. That installed package only supplies types to the editor.
- The file runs on Bun, so `Bun.$`, `Bun.file`, and Node's modules are available.
- A string that the graph returns is printed to stdout. Any other result is ignored. Progress and questions go to stderr.
- An uncaught error stops the graph with exit code 1. A plain `Error` prints only its message, so write messages for the person. Others, such as a `TypeError`, print a stack.
- A stopped graph cannot resume. The session log records what happened, and nothing reads it back. See [Session logs](#session-logs).

## Parts

| Call                             | Returns                                             | Throws                              | Results in `dynast check`                       |
| -------------------------------- | --------------------------------------------------- | ----------------------------------- | ----------------------------------------------- |
| `step(name, run, cases?)`        | What `run` returns                                  | What `run` throws                   | Each of `cases`, or `undefined` without them    |
| `agent(name, request, options?)` | The answer, as a string                             | When the agent fails or stops early | `""`, or an empty string in each of `fields`    |
| `sh(command)`                    | `{ ok, out }`                                       | Never for a failing command         | `ok: true` and `ok: false`, with an empty `out` |
| `ask(question, answers, field?)` | The chosen answer, or the text written in the field | When stdin is closed                | Each answer, and `field`                        |
| `ref(name, value)`               | An object whose `.value` holds the value            | When `name` is empty                | Not a step. It works as in a run                |

**`step`** is one box in the chart, and steps with the same name share it. The checker clones the examples with `structuredClone`, so they must be plain data. Steps inside a `step` run normally but do not appear in the chart.

**`agent`** starts a new session each time. There is no way to continue an earlier one. With `fields`, such as `{ fields: { title: "The subject line", details: "The body" } }`, the result is an object that holds a text for each field, instead of the answer as a string.

**`sh`** runs `sh -c`, with stdout and stderr together in `out`, without the newlines at the end. The command gets no input, so one that waits for an answer does not work. The command text is the name of the box. A command built from changing values gives a new box each time, so run that one with `Bun.$` inside a named `step`.

**`ask`** offers fixed answers. In a terminal a person picks one with the arrow keys, and the first is selected at the start. Otherwise Dynast reads a line that holds an answer or its number. With `field`, such as `ask("Is this right?", ["Approve", "Stop"], "Write what to change")`, a last row takes one line of free text, and `field` tells the person what to write there. The result is then any string that is not empty, so compare it with each fixed answer first and treat the rest as their text. Text that equals an answer counts as that answer. Give no answers, `ask("What should change?", [], "Write it here")`, to only take text. Questions from parallel steps come one at a time.

The third argument of `agent` is a launcher, or an object with any of `role`, `launch`, `mcp`, `skills`, and `fields`:

```ts
await agent("Make the design", request, {
  role: "strong",
  mcp: {
    figma: {
      url: "https://mcp.example.com/figma",
      headers: { Authorization: `Bearer ${process.env.FIGMA_TOKEN}` },
    },
    files: { command: "files-mcp", args: ["--root", "."], env: { LEVEL: "2" } },
  },
  skills: ["design", "./skills/review"],
});
```

### Agents and roles

`agents` in `dynast.config.ts` maps a role to the command that starts its agent over ACP. The project chooses the names. `default` is the role of a step without `role`, and of `dynast chat` and `dynast once`.

```ts
export const agents = {
  default: "claude-agent-acp",
  strong: "env ANTHROPIC_MODEL=opus claude-agent-acp",
  fast: "env ANTHROPIC_MODEL=haiku claude-agent-acp",
};
```

A step's agent comes from the first of these that has it:

| The step has   | Its agent                                                                             |
| -------------- | ------------------------------------------------------------------------------------- |
| `launch`       | That launcher, always. `role` is then only checked and logged                         |
| No role        | `agents.default` of `dynast.local.ts`, then `DYNAST_AGENT`, then `dynast.config.ts`   |
| Any other role | `agents` of `dynast.local.ts`, then of `dynast.config.ts`. `DYNAST_AGENT` is not read |

- `DYNAST_AGENT` applies to `default` alone. Were it read for every role, all of them would get the same agent.
- `agents` of `dynast.local.ts` replaces only the roles it names. A role that `dynast.config.ts` does not have stops every command, with the roles it has, so a mistyped role does not go unnoticed. `default` is always allowed.
- A step whose `role` is not in `agents` of `dynast.config.ts` is an error in `dynast check` and `dynast view`, and stops `dynast run` before the step starts.
- When nothing names the agent of a step, the step throws, and lists the ACP agents that are installed. `dynast check` and `dynast view` do not need any agent.
- Name roles for what the step needs, such as `strong` or `fast`, not after a model. Then a person who uses another agent can replace each one in `dynast.local.ts`, and the graph stays as it is.

### Launchers

A launcher is a function that takes the request, and the step's MCP servers as `{ mcp }`, and returns a promise of the answer. A step with one ignores every setting outside the graph, so give one only when the step must use that agent.

- `acp(command)` starts an agent that speaks the Agent Client Protocol. The answer is the text after its last tool call. When the agent asks for permission, the person gets the question, so a run without a person needs an agent that is already allowed to do its work.
- `acp` splits `command` on spaces and knows no quotes. Set variables with `env`: `acp("env ANTHROPIC_MODEL=haiku claude-agent-acp")`. For anything else, write a function.
- A launcher you write may ignore the MCP servers. Then the agent does not get them.

### Skills and MCP servers

**`skills`** are names or paths. Dynast reads each `SKILL.md` and puts it before the request, with the absolute path of its folder, so the agent can read the files it mentions. It works with any agent, whether or not that agent has the skill installed.

- A name is looked up in `.agents/skills/<name>`, `.claude/skills/<name>`, and `.gemini/skills/<name>`, first in the folder of `dynast.config.ts` and then in the home folder. The first one found wins.
- A path holds `/`, or starts with `.` or `~`. It is the skill's folder or its `SKILL.md`, relative to the folder of `dynast.config.ts`.
- A plugin's skill, such as `pstack:no-comments`, is not looked up by name. Give the path of its folder, or start the request with `/pstack:no-comments` for an agent that has the plugin.
- A skill that is not there is an error in `dynast check` and `dynast view`, and stops `dynast run` before the agent starts.

**`mcp`** maps a name to a server. One with `url` is reached over HTTP, with `headers`. One with `command` is started by the agent with `args` and `env`. `acp` passes them when the session starts. An agent that does not say it takes HTTP servers stops the step with an error.

- Read secrets from `process.env`, as above, so that they stay out of the file and out of the chart.
- Checked with `agy acp` 1.6.4, `claude-agent-acp` 0.120.1, and `opencode acp` 2.4.5: each called a tool of an HTTP server with a header, and of a stdio server.
- An agent that has a server or a skill may still not use it. Check what it made in the next `step`, such as a file that must exist.

### Fields

**`fields`** maps the name of each field to what the agent should write there. Dynast gives the agent an MCP server named `dynast` with one tool, `submit_answer`, and the call's input becomes the result. Quotes, code blocks, and backticks arrive as written.

- Every field is a string without spaces at its ends, and can be empty. The server turns down a call that misses one, and the agent can call again. The last call counts.
- An agent that ends without the call stops the step with an error. A launcher you write must therefore pass on the MCP servers.
- Dynast allows that call without asking a person, when it knows how the agent titles it.
- In `dynast check`, every field is an empty string. To branch on a field, validate it in a `step` with `cases`.
- The name `dynast` is taken in `mcp` of such a step.
- Checked with `claude-agent-acp`, `agy acp`, and `opencode acp`.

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
| `There is no agent role "…"`                       | `role` names a role that `agents` in `dynast.config.ts` does not have                      |

Errors give exit code 1. Notes do not.

In the chart, a question to a person is a hexagon, `{{"…"}}` in Mermaid, and `dynast view` draws it with `<` and `>` at its sides. A label such as `ok: false (visit 4)` means that the edge is first taken on the fourth visit to that box. That is how a retry limit shows. `Stops: …` is a `throw` with its message.

## Commands

| Command                              | Behavior                                                                                            |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `dynast run "request"`               | Runs the default graph. Without a graph file, asks an agent once                                    |
| `dynast run <name> [args...]`        | Runs a graph by name. The words become its arguments, all strings, and missing ones are `undefined` |
| `dynast run`                         | In a terminal, a box for a request. After each graph, a new box. `/` switches graphs or to `/chat`  |
| `dynast check [files...]`            | Follows every path, and prints Mermaid to stdout and messages to stderr                             |
| `dynast view [files...]`             | The same, with the chart drawn as text                                                              |
| `dynast once "request"`              | Asks an agent once, and prints the answer. `dynast agent` is its old name                           |
| `dynast chat`                        | Talks with an ACP agent that remembers the conversation, then hands one request to a graph          |
| `dynast ask "question" [answers...]` | Exits 0 for the first answer, and 1 for any other. The answers are Yes and No unless you give some  |
| `dynast skill [name]`                | Prints a skill. Without a name, prints `dynast`                                                     |
| `dynast help [command]`              | Explains one command, or lists them all. `dynast <command> --help` does the same                    |

`run` and `once` take `--verbose` or `--quiet` before their other words. In a terminal, only the last lines of a running step are shown, and what stays is one line for each step, the answers of agents, and the last 12 lines of a failed `sh`. `--verbose` keeps all output. Outside a terminal all output is printed, and `--quiet` shortens it. When output is shortened, the first step prints the path of the log that holds all of it. What a step returns is never shortened.

A single word after `run` that matches a graph runs that graph. Anything else is the request for the default graph, and must be in quotes.

## Session logs

Each start of `dynast run`, `dynast chat`, or `dynast once` is one session, logged whatever the options and whether or not output goes to a terminal. A chat, the graphs it hands over to, and every graph of one start share it. `dynast check`, `dynast view`, and the rehearsal behind the steps shown in the request box log nothing.

The folder is `~/.local/state/dynast/<project>/<time>-<id>/`, or the same under `XDG_STATE_HOME`. `<project>` is the absolute path of the folder of `dynast.config.ts`, or of the folder Dynast started in when there is none. `<time>` is the real time of the start, in UTC, and `<id>` is random. Writing is synchronous, and a folder or file that cannot be written prints `Cannot write a log` once without stopping the run. Old sessions are never deleted.

| File               | What it holds                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| `events.jsonl`     | One JSON object per line, each with `time` and `event`                                                         |
| `output.log`       | Everything agents and commands printed, under `▶ <step name>`, and each question with its answer               |
| `chat.md`          | Every chat of the session in Markdown: the messages, the agent's answers, tool calls, and the request it wrote |
| `dynast.config.ts` | A copy of the graph file, when Git shows it as changed or new                                                  |

The events:

| `event`       | Fields                                                                                                                                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session`     | `started`, `dynast` (its version), `words`, `cwd` (where it started), `project`, `config`, `pid`, and `git` in a repository: `head`, `configCommit` (the last commit that changed the graph file), `uncommittedChanges`, `configChanged` |
| `graph start` | `graph`, `args`                                                                                                                                                                                                                          |
| `step start`  | `step` (a number for this run of the step), `name`, `kind` (`step`, `agent`, `sh`, or `ask`), and `parent` for a step inside a step                                                                                                      |
| `agent`       | `step`, `role` (null for a `launch` without one), `agent` (the command, or null for a launcher not made by `acp`), `from` (`launch`, `dynast.local.ts`, `DYNAST_AGENT`, or `dynast.config.ts`)                                           |
| `step end`    | `step`, `name`, `ok` (false when it threw or returned `ok: false`), `ms`, `answer` for `ask`, `error` when it threw, and the fields of `agent`                                                                                           |
| `ref`         | `ref` (a number for the ref), `name`, `from`, `to`, and `seen`: `creation`, `assignment`, `step start`, `step end`, or `graph end`, with `step` for the two at a step                                                                    |
| `graph end`   | `graph`, `ok`, `ms`                                                                                                                                                                                                                      |
| `chat`        | `agent`, `from`, when a chat opens                                                                                                                                                                                                       |
| `error`       | `message`, the reason a graph or the command stopped                                                                                                                                                                                     |
| `end`         | `code`, the exit code. Missing when the process was killed                                                                                                                                                                               |

A step start without its end is where a run stopped. Steps that share a name, or run in parallel, differ in `step`.

**`ref(name, value)`** holds a value in `.value`, and logs its changes as `ref` events. Setting `.value` logs at once, when the new value differs. A change inside the value, such as `list.value.push(x)`, is found by comparing a copy at the start and end of every step and at the end of the graph. Plain data is logged as JSON, and anything else, such as a `Map`, as Bun prints it. Use it for what the log should show about the path a graph took, such as how many times a loop ran. In `dynast check` it works the same and logs nothing, so a branch on `.value` is followed as on any variable.

## Source of the parts
