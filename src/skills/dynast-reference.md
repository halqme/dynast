---
name: dynast-reference
description: Exact specification of Dynast for agents - what step, agent, decide, sh, ask, git, graph, acp, and decisionModel take, return, and throw, how a step gets skills and MCP servers, how dynast check rehearses a graph, what its errors mean, and how each command behaves. Use when writing or debugging a dynast.config.ts needs a precise answer, such as why a branch is missing from the chart, what an agent step returns, or how a graph receives arguments.
---

# Dynast reference

The source of the parts, for this exact version, is at the end. It wins over this text if they differ.

## The graph file

- Dynast looks for `dynast.config.ts` in the current folder, and then in each parent folder. The graph, its commands, and its agents all run in the folder that holds the file.
- Every exported function is a graph. `export default` is the one that a plain request runs. Do not export helpers. A part made with `graph` may be exported, so that it also runs alone.
- `export const agents` names the project's agents by role. See [Agents and roles](#agents-and-roles).
- `dynast.local.ts` in the same folder is a person's own file, kept out of Git. Dynast reads only its `agents` from it, and ignores the rest without a word, so graphs in it never run. It is imported, so its top-level code runs.
- `import … from "dynast"` always gives the parts of the running Dynast, even when another version is installed in the project. That installed package only supplies types to the editor.
- The file runs on Bun, so `Bun.$`, `Bun.file`, and Node's modules are available.
- A string that the graph returns is printed to stdout. Any other result is ignored. Progress and questions go to stderr.
- An uncaught error stops the graph with exit code 1. A plain `Error` prints only its message, so write messages for the person. So does the reason of a stopped step. Others, such as a `TypeError`, print a stack.
- A run that was cut off, or that a failure stopped, can go on with `dynast resume`. See [Session logs](#session-logs) for what is recorded.

## Parts

| Call                                                               | Returns                                             | Throws                                                    | Results in `dynast check`                                                             |
| ------------------------------------------------------------------ | --------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `step(name, run, cases?)`                                          | What `run` returns                                  | What `run` throws                                         | Each of `cases`, or `undefined` without them                                          |
| `agent(name, request, options?)`                                   | The answer, as a string                             | When the agent fails or stops early, or `signal` stops it | `""`, or an empty string in each of `fields`                                          |
| `conversation(options?).agent(name, request, { fields, signal }?)` | As `agent`, from an agent that remembers            | As `agent`                                                | As `agent`                                                                            |
| `decide(question, request, choices, options?)`                     | One of `choices`                                    | As `agent`                                                | Each of `choices`                                                                     |
| `sh(command, { signal }?)`                                         | `{ ok, out }`, and `stopped: true` after a stop     | Never for a failing or stopped command                    | `ok: true` and `ok: false`, with an empty `out`, and with a `signal`, `stopped: true` |
| `ask(question, answers, field?, { signal }?)`                      | The chosen answer, or the text written in the field | When stdin is closed, or `signal` stops it                | Each answer, and `field`                                                              |
| `git.snapshot(options?)`                                           | An ID for the working tree as it is                 | Outside a repository, or before its first commit          | `""`                                                                                  |
| `git.changesSince(before, options?)`                               | `{ from, to, files, head, cwd }`                    | As above, or when `before` is unknown                     | Separate work, mixed work, and no files                                               |
| `git.commit(changes, options)`                                     | The new commit's ID                                 | See [Git](#git)                                           | `""`                                                                                  |
| `graph(name, run)`                                                 | A function that takes and returns what `run` does   | What `run` throws                                         | One box, and its steps in a chart of their own                                        |
| `ref(name, value)`                                                 | An object whose `.value` holds the value            | When `name` is empty                                      | Not a step. It works as in a run                                                      |

**`step`** is one box in the chart, and steps with the same name share it. The checker clones the examples with `structuredClone`, so they must be plain data. Steps inside a `step` run normally but do not appear in the chart.

**`agent`** starts a new session each time. To go on with one, use `conversation`. With `fields`, such as `{ fields: { title: "The subject line", details: "The body" } }`, the result is an object that holds a text for each field, instead of the answer as a string.

**`conversation`** gives several steps one agent, which remembers what was said and read before: `const talk = conversation({ role: "strong" })`, then `await talk.agent(name, request)`, as often as needed. Each call is a step and a box of its own, and takes only `fields` and `signal`. The other options of `agent` belong to the conversation, and its skills go with the first request that reaches the agent.

- A built-in model receives earlier requests and final answers, without the intermediate tool calls. With ACP, each step starts the agent again and goes on with its session, by `session/resume` or `session/load`. When the agent offers neither or lost the session, one line says so, and a new session is told what was asked and answered before. So does `dynast resume`, which also begins a new session after `Restore`, and when a request that the session already held has changed.
- With ACP, after a request that its `signal` stopped, the next one goes on in the same session, after words that say what was stopped, that its answer is no longer wanted, and that its work may be half done. Each stop is told once in a session, so after several in a row, only those that the session has not heard of yet. A new session is told everything that was asked, answered, and stopped. A request stopped before it reached the agent is not part of the conversation, and is told nowhere.
- Two requests at the same time are an error. So are a call outside a graph, a call in another `step` than the one that uses it, and a `launch` made by neither `acp` nor `model`.
- An earlier answer that changes makes every later request in the conversation a new step for `dynast resume`.

**`decide`** has an agent choose one of `choices`, and returns it, typed as their union. It is a step whose name is the question. The agent answers through the same tool as `fields`, which turns down anything that is not exactly one of the choices, or that has no reason. The reason is shown, and logged in `step end`, but not returned. Nothing is added to the choices: when the agent may be unable to choose, offer a way out such as `"Ask a person"`. Its options are those of `agent` without `fields`, and `launch` may also be a decision model. An empty list, or a choice given twice, is an error in `dynast check`.

**`graph`** wraps a function as a graph that a larger graph can hold: `export const commit = graph("Commit", async (message: string) => { … })`. Call the result as you would call the function. Exported, it is also a graph of its own, run by its exported name, such as `dynast run commit "fix: …"`.

- In the chart it is one box, and its steps are drawn apart, so a step inside it never shares a box with a step of the same name outside. See [How the checker works](#how-the-checker-works).
- Graphs with the same name share a box and one chart of steps, as steps do: the checker cannot tell a graph that came round again in a loop from one used in another place. Give different parts different names.
- It keeps the parameters of the function, and its `length`, which the checker reads to fill them in.
- A plain function that is not wrapped works as before: its steps belong to the graph that calls it.
- An empty name is an error when the file loads.

**`sh`** runs `sh -c`, with stdout and stderr together in `out`, without the newlines at the end. The command gets no input, so one that waits for an answer does not work. The command text is the name of the box. A command built from changing values gives a new box each time, so run that one with `Bun.$` inside a named `step`.

**`ask`** offers fixed answers. In a terminal a person picks one with the arrow keys, and the first is selected at the start. Otherwise Dynast reads a line that holds an answer or its number. With `field`, such as `ask("Is this right?", ["Approve", "Stop"], "Write what to change")`, a last row takes one line of free text, and `field` tells the person what to write there. The result is then any string that is not empty, so compare it with each fixed answer first and treat the rest as their text. Text that equals an answer counts as that answer. Give no answers, `ask("What should change?", [], "Write it here")`, to only take text. Questions from parallel steps come one at a time. The options come last, so they are the third argument when there is no `field`.

The third argument of `agent` is a launcher, or an object with any of `role`, `launch`, `mcp`, `skills`, `cwd`, `fields`, and `signal`:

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

`agents` in `dynast.config.ts` maps a role to an ACP command or a launcher made with `model`. The project chooses the names. `default` is the role of a step without `role`, and of `dynast chat` and `dynast once`.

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

### Decision models

A decision model picks one of the choices without writing text. No graph needs one: `decide` works with a built-in model or an ACP agent. `decisionModel({ url, model, key })` makes one from any server that speaks a Jev-compatible API, whether a service, a gateway, or one of your own. Give it to `decide` as `launch`, or put it in `agents` as a role, which `dynast.local.ts` can then replace with an ACP agent, or the other way round.

```ts
export const agents = {
  default: "claude-agent-acp",
  judge: decisionModel({
    url: "https://decisions.example.com/v1/decide",
    model: "small-judge",
    key: process.env.DECISION_API_KEY,
  }),
};
const next = await decide("Where next?", findings, ["Fix", "Finish"], {
  role: "judge",
});
```

- `url` is the full address that takes the questions, and `model` is the name that server knows. Neither has a default, and leaving one out is an error when the file loads.
- `key` is sent as `Authorization: Bearer <key>`. Without it, no such header is sent, for a server that needs none.
- The request is a `POST` of `{ model, state, questions: { decision: { type: "choice", instructions, criteria } } }`: `state` is the request, `instructions` the question, and `criteria` has each choice as a key, with `null` for its description.
- The response must hold the choice in `answers.decision.choice`. `confidence` and `probabilities` beside it are optional. Any other response stops the step with an error.
- It gives no reason, so `reason` is null in the log, and `confidence` and `probabilities` are logged when the server gives them. The screen shows the choice, and its confidence.
- It does not use `mcp`, `skills`, or `cwd`. Only `decide` can use a role whose agent is a decision model, and any other step that names it is an error in `dynast check`.

### Launchers

Use `model("local-model", { baseUrl: "http://127.0.0.1:1234/v1" })` for an OpenAI Chat Completions server that needs no key. Otherwise pass a `provider/model` ID from the [Pi catalog](https://github.com/earendil-works/pi/tree/main/packages/ai) and set the provider’s API key in the environment. The built-in runner gives the model no shell by default. Setting `shell: true` lets the model run arbitrary shell commands in the step’s working directory without asking for permission. The built-in runner supports `fields` and `decide` through a local answer tool. A `conversation()` replays earlier requests and answers. External MCP servers and `dynast chat` require ACP.

A launcher is a function that takes the request, and the step's MCP servers and folder as `{ mcp, cwd }`, and returns a promise of the answer. `cwd` is always an absolute path. A step with one ignores every setting outside the graph, so give one only when the step must use that agent.

- `acp(command)` starts an agent that speaks the Agent Client Protocol. The answer is the text after its last tool call. When the agent asks for permission, the person gets the question, so a run without a person needs an agent that is already allowed to do its work. When the question cannot be answered, such as when stdin is closed, the agent is stopped and the step fails with that reason, even if the agent would carry on without the tool.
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

### The agent's folder

**`cwd`** is the folder the agent works in, such as a git worktree that the graph made. `acp` gives it to the agent as the folder of its session. The agent's own process still starts in the folder of `dynast.config.ts`, so a relative command in `agents` keeps working.

- A relative path is relative to the folder the graph runs in, which is the folder of `dynast.config.ts`. A path that starts with `~` is in the home folder.
- Without `cwd`, the agent works in the folder the graph runs in.
- A folder that is not there stops the step before the agent starts. `dynast check` does not look for it, because the graph usually makes it in an earlier step.
- Dynast neither makes nor removes the folder. Do both in the graph, such as with `sh("git worktree add ../left")` before and `sh("git worktree remove ../left")` after.
- `sh` has no `cwd`. Write `cd ../left && bun test`.

### Fields

**`fields`** maps the name of each field to what the agent should write there. Dynast gives a built-in model the `submit_answer` tool directly. For ACP, Dynast provides it through an MCP server named `dynast`, and the call's input becomes the result. Quotes, code blocks, and backticks arrive as written.

- Every field is a string without spaces at its ends, and can be empty. The server turns down a call that misses one, and the agent can call again. The last call counts.
- An agent that ends without the call stops the step with an error. A launcher you write must therefore pass on the MCP servers.
- Dynast allows that call without asking a person, when it knows how the agent titles it.
- In `dynast check`, every field is an empty string. To branch on a field, validate it in a `step` with `cases`.
- The name `dynast` is taken in `mcp` of such a step.
- Checked with `claude-agent-acp`, `agy acp`, and `opencode acp`.

### Git

`git` commits what the graph's agents changed, and nothing that a person had left unfinished. Record the working tree before the agents start, read what changed since, and commit that:

```ts
const before = await git.snapshot();
await agent("Do the work", request);
const changes = await git.changesSince(before);
if (changes.files.length === 0) return "There is nothing to commit";
if (changes.files.some((file) => file.mixed))
  throw new Error("The work builds on uncommitted changes");
await git.commit(changes, { title: "Add a --json flag" });
```

**`git.snapshot({ name, cwd })`** records the working tree, untracked files included. It changes no file and nothing that is staged.

**`git.changesSince(before, { name, cwd })`** takes a snapshot, or `"HEAD"` for all uncommitted changes. In a terminal, the files and their line counts stay on screen.

- `from` and `to` are what to give `git diff`, such as in a request to a reviewer: `` `Review \`git diff ${from} ${to}\`.` `` New files are in it.
- `files` has the changed files that HEAD does not hold yet, so work that an agent committed itself is left out of it, though not out of `from` and `to`. Each has its `path` from the top of the repository, the lines `added` and `removed`, which are null for a binary file, and `mixed`.
- `mixed` is true when the work builds on lines that a person had changed but not committed, so it cannot be committed alone. This includes any work in a file that the person had not added to Git yet. It is also true for work on lines that were committed after the snapshot, such as by the agent. Separate changes to one file are not mixed, and only the work is committed.
- `head` and `cwd` are the commit that was checked out and the top folder of the worktree. `git.commit` uses them.

**`git.commit(changes, { title, details, whole, sign, name, cwd })`** commits the files as they were when the changes were read, not what was written after. Without `cwd`, it uses the folder the changes came from.

- It throws, and commits nothing, when a file is mixed, and names those files. `whole: true` commits them as they were when the changes were read, with the person's lines.
- It also throws, and commits nothing, when there is nothing to commit, when `title` is empty, when HEAD has moved since the changes were read, and while a merge, cherry-pick, or revert is unfinished.
- Hooks run as usual. One that turns the commit down stops the step with what it said. A file that a hook stages goes into the commit.
- The person's Git settings decide whether the commit is signed. `sign: false` makes it unsigned.

All three are steps. Their boxes are named "Record the working tree", "Read the changes", and "Commit", unless `name` gives another. Steps with the same name share a box, so name each one when a graph reads the changes in several places. `cwd` has the same meaning as for `agent`, and a folder inside a repository stands for the whole worktree it is in.

The limits:

- Ignored files are not recorded, so changes to them are not seen or committed.
- A snapshot stores untracked files in the repository's object database, where they stay until Git cleans them up. Reading the changes does the same. Ignore files that hold secrets.
- The repository needs a commit first.
- When a person had staged part of a file that the commit includes, that file is unstaged afterwards. Their edits stay on disk.
- A worktree or other repository made inside this one counts as a changed file, as with `git add -A`. Make it outside, or in an ignored folder.

There is no part for branches, pushes, merges, or worktrees. Use `sh`, such as `sh("git push")`.

### Parallel steps

`Promise.all` runs steps at the same time and draws a fork and a join. Agents that edit files at the same time need a folder each: give each one a git worktree in `cwd`. When one throws and nothing catches it, the graph ends, and Dynast stops every process it started. When something catches it, the others keep running, until you stop them through their `signal`. Use `Promise.allSettled` to wait for all of them and look at each result.

### Stopping a step

`agent`, the `agent` of a conversation, `decide`, `sh`, and `ask` take `signal`, any `AbortSignal`: `AbortSignal.timeout(ms)` for a time limit, the `signal` of an `AbortController` to call a step off, or `AbortSignal.any([…])` for both. There is no such option for `step`, whose function is yours to stop, nor for `conversation` and the `git` parts.

- `sh` returns `{ ok: false, out, stopped: true }`, with what was printed until then. The others throw `signal.reason`: a `DOMException` named `"TimeoutError"` or `"AbortError"`, or what was given to `abort`.
- The step ends once no process that it started is left, with those that these started, also in process groups of their own. An agent is first asked to end its turn, for up to 2 seconds. Then the processes get SIGTERM, and those still there 2 seconds later get SIGKILL. The processes of other steps are left alone, and so are files: what was written stays. The end of the graph waits for the steps being stopped.
- Dynast looks for processes every second and at the stop. One that has cut itself off from its parent, with a session of its own, before Dynast saw it, as some daemons do, is not found, and goes on.
- With a signal that is aborted before the step begins, nothing starts, and the step ends as a stopped one.
- A question leaves the screen, or its place in line, and the next one is shown. So does an agent's question for permission. The time a question waits counts toward `AbortSignal.timeout`.
- A `launch` of your own gets the signal in `tools.signal`. The step ends as soon as it is aborted, and stopping what the launcher started is up to the launcher.
- Go by the result or the error of the step, not by `signal.aborted`. `dynast resume` gives the result and the error again, but makes the signals anew, so `signal.aborted` may be another value there and take the graph another way.

## Resume

`dynast resume` goes on with the newest run in the project that did not end, and `dynast resume <session>` with the one in that session folder. It runs the same graph again from its start, with the same arguments, and each step that had finished gives its kept result instead of running. It shows one line for each, `↺ <step> · result kept`, in every output mode, and logs it. Graphs need nothing for this.

- Every graph run, from `run`, the request box, or `chat`, keeps `results.jsonl` in its session folder. In a chat, the last graph of the session is the one resumed. Failing to keep something prints `Cannot keep results for dynast resume` once, and changes nothing in the run.
- A step is known by the graphs and steps around it, its name and kind, what it was given, and how many times all of that came up before. What it was given is the request with its skills, role, skills, `mcp`, `cwd`, and `fields` of `agent`, the same and the choices of `decide`, the command of `sh`, the choices and field of `ask`, never a `signal`, the arguments of a `git` part, the source of the function of `step`, and the arguments of a graph inside a graph. The command of a role is not part of it, so a role may have another agent when you resume, and an agent step then begins again.
- A result is kept only when it comes back exactly as it was, down to the prototype of each object in it. Plain data, `undefined`, `Date`, `Map`, `Set`, and `BigInt` do. An instance of a class, a `Buffer`, which comes back as a `Uint8Array`, and an object without a prototype do not, and a function cannot, so such a step runs again.
- A failure that the graph went on from, with a later step after it, is thrown again as it was, in the same way as a result: an `Error`, a `TypeError`, a `RangeError`, or another built-in error that holds only its message comes back, and so does a thrown string. An error with more on it does not, such as a `cause`, a `code`, or another `name`, and so no error of Node's `fs` does, as each has a `code`. Nor does an `AggregateError` or an instance of a subclass of `Error`. Such a step runs again. The stop of a step by its `signal` comes back too, whatever the reason was, and the step shows `↺ <step> · stop kept`. When the reason does not come back from the record, it is taken from the signal once the graph aborts that again. A step that the graph called off runs again when a step that ended before it runs again, as the graph may not call it off this time. The failures that stopped the graph are not given again, and those steps run again: the failures that its error came from, through `cause`, and every failure that no step started or gave its kept result after, such as one inside another step, or one that the graph caught and threw again as an error of its own. So does the step that was cut off.
- Kept results come back in the order in which the graph got them, so `Promise.race` has the same winner. One waits for those that came before it, but no longer than about half a second without any step, for a graph that no longer asks for them.
- Once a step that ran for real has ended, no result is used of a step that, in the old run, started after that step had ended. When the old run never started that step, because it is new or was given something else, no result is used after it at all. What the graph asks for while it still runs, as in parallel, cannot rest on it, and comes back. A step that was still running at the cut changed no result of the others, so parallel steps that finished keep theirs.

Before the first step that runs for real, the working tree and HEAD of the repository of `dynast.config.ts` are compared with those after the last finished step. When files differ, they are listed with their line counts, and the person chooses `Stop`, `Go on` with the files as they are, or `Restore`. `Stop` is first and changes nothing, and stdin that closes stops the same way, with exit code 1. `Restore` prints the ID of a tree that holds the present files and the commands that bring them back, `git restore` and `rm` for the files that `Restore` makes again, then makes the working tree as it was, with files that were added, deleted, or changed since. It changes nothing that is staged, no ignored file, and not HEAD. When only HEAD has moved, the choice is `Stop` or `Go on`, and HEAD stays. Outside Git the files cannot be compared, and the choice is the same.

An `agent` or `decide` step that runs again because it was cut off, or because its failure stopped the graph, goes on with the ACP session of its agent. No step goes on that finished, that gives its kept result, or whose result may rest on one made again.

- As soon as `session/new` answers, `results.jsonl` gets a `session` entry with the session ID, the command, and the name from the agent's `agentInfo`, and again after the session went on. A resume cut off before that entry keeps the session from the run it resumed.
- On resume, when the command and the name are the same, Dynast asks with `session/resume` when `agentCapabilities.sessionCapabilities.resume` is set, else with `session/load` when `agentCapabilities.loadSession` is true. It gives the step's `cwd` and its MCP servers as they are now, with a new server for `fields` and `decide`. What arrives before `session/load` answers, the old conversation sent again, is neither shown, logged as prose, nor part of the answer.
- The prompt holds the request in full, after words that say the work stopped partway, that the agent is to look at what is really there and do nothing twice, and that an answer given before, also through a tool, was lost, so it gives the whole answer again. The answer is the text after the last tool call of this turn, or the fields given in it.
- One line says how it went, in every output mode, and is logged: `↻ <step> · goes on with its conversation`, or `↻ <step> · begins again: <why>`. It begins again, in a new session, when the role has another command, the agent another name, the agent offers neither method, or the agent answers either one with any error. The resume goes on in each case.
- With changed files, `Go on` goes on with the conversation and the half-done work. `Restore` takes the work away, also that of a step cut off beside others, so every such step begins again. Without a question, the conversation goes on.
- Records from before conversations were kept have no `session` entry, and their agent steps begin again, without a line.

`dynast resume` refuses while the run still goes on, and while a process that the run started, or one that such a process started, still runs. Each command and agent leads a process group of its own, and a process still in it counts too, such as a command left in the background that was handed to process 1. It names each by its ID and command. A process is recognized by its ID and the time it started, so an ID that another program got since does not count. It also refuses while another resume of the same run, or of a resume of it, goes on, and holds a lock that the system lets go of however the resume ends. A resume is a session of its own, whose `resume` event names the run it goes on with, and it can be cut off and resumed in turn. Resuming a resume that ended early, even at its question, still uses every result of the run that it resumed. Once a run or any resume of it ended well, none of them is resumed or offered, also not another resume of the same run, and Dynast names the one that finished it.

The limits:

- Only the repository of `dynast.config.ts` is compared, not another worktree that a step worked in through `cwd`.
- A step cut off while steps beside it in parallel finished may have left unfinished work in the files recorded after those steps. In one folder that work cannot be told apart, so `Restore` cannot take it out, and when the files do not differ nothing is asked. Before the first step that runs for real, before any question, one line names such steps, leaving out those that touch no files, such as `ask`. Give steps that write in parallel a git worktree each, through `cwd`.
- A process that leaves the group of its command, such as by `setsid` or as a daemon does, is not found. Nothing tells it apart from the processes of other programs, which are not named or stopped.
- Commands and agents have no terminal, as each leads a session of its own, so one cannot ask for a password through `/dev/tty`.
- Outside effects of a step that was cut off, such as a push, are not undone, and may happen twice.
- Only an ACP agent with `session/resume` or `session/load` goes on with its conversation. A `Launch` that `acp` did not make, and a decision model, begin again. An agent that lost the session or refuses it begins again: claude-agent-acp does for a session cut off before its first prompt reached it. The agent is asked to check its own half-done work and do nothing twice, which no one can make sure of.
- Code between steps runs again. A graph that ended by its own `throw` between steps ends there again, unless no step came after a failure, which then runs again.
- A failure that a step came after is given again by every resume, also when the graph caught it, ran a step, and then threw an error of its own, so the step that failed never runs again. When a resume ends in failure and no step ran for real in it, Dynast names the step whose kept failure it gave last, and says how to have it run again: throw the graph's own error with `{ cause: error }`. For a run recorded before that change, the next resume still gives the failure, and sees that the error came from it, and the one after runs the step.
- Ignored files are not compared or restored.
- A `step` is known by the source of its function, not by the values it reads from around it.
- Every run takes a snapshot as `git.snapshot` does after each step, and so stores untracked files in the repository's object database. Files that hold secrets belong in `.gitignore`.

## How the checker works

`dynast check` calls each graph many times. It replaces every step with one of its example results, until each result of each step has been followed. No step body runs. It then draws what it saw.

What follows from that:

- Code between steps, and at the top level of the file, runs for real.
- Every parameter without a default gets the string `"argument"`, including an optional one such as `request?`. A parameter with a default gets the default. A branch on a parameter is therefore followed on one side only.
- A branch on an agent's answer is followed only for the empty string. A branch on `decide` is followed for each choice.
- Each step but `sh` is also made to fail, once at each place and, when the graph catches it, at every visit, as a retry needs. A path is drawn only where the graph catches the failure: through `try`, `.catch()`, `Promise.allSettled`, or around a `graph`. When the failure leaves the graph as it was thrown, such as from `Promise.all` or a `catch` that throws it again, the path is dropped, unless steps ran before it left, such as in a `catch` or a `finally`. Those steps then end at `Fails`. A `catch` that throws an error of its own ends in its `Stops: …`. The failure is an `Error` whose message names the step, such as `"Work" failed`. A step with a `signal` is also made to throw as a stop does, once a `TimeoutError` and once an `AbortError`, or the reason that the graph gave `abort` by then. An arrow that only a stop takes is labeled `stopped`. The checker itself never aborts a signal, so a branch on `signal.aborted` is not followed.
- One path holds at most 60 steps. A longer one is treated as a loop. A graph made with `graph` counts as one step of the graph that holds it, and each time it runs, its own steps are counted apart. The runs of a graph that calls itself, directly or through another, are counted together.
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

In the chart, a question to a person is a hexagon, `{{"…"}}` in Mermaid, and `dynast view` draws it with `<` and `>` at its sides. A `decide` is a diamond, `{"…"}`, drawn with `◇` at its corners. A label such as `ok: false (visit 4)` means that the edge is first taken on the fourth visit to that box. That is how a retry limit shows. `Stops: …` is a `throw` with its message. A dotted arrow labeled `fails` is taken when the step throws and the graph catches it.

A graph made with `graph` is drawn in two ways. `dynast view` draws it as one box, `[["…"]]` in Mermaid and `║` at its sides, and then draws each such graph once, in a chart of its own below, from its name to `Return`. `dynast check` prints one Mermaid chart, in which each such graph is a `subgraph` frame around its steps. The frame starts at the graph's name, as its chart in `dynast view` does. A graph inside a graph is a frame of its own beside the first one, with an arrow to it. One that calls itself is a box in its own frame. The arrows that leave the box are labeled with what the graph returned, when that differs between them, as the arrows of a `step` are labeled with its cases. A `throw` inside it is drawn both inside, and as an arrow from its box. A failure of a step inside it that only a catch outside it takes ends inside at `Fails`, and goes on as a dotted arrow from its box.

## Commands

| Command                              | Behavior                                                                                            |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `dynast run "request"`               | Runs the default graph. Without a graph file, asks an agent once                                    |
| `dynast run <name> [args...]`        | Runs a graph by name. The words become its arguments, all strings, and missing ones are `undefined` |
| `dynast run`                         | In a terminal, a box for a request. After each graph, a new box. `/` switches graphs or to `/chat`  |
| `dynast resume [session]`            | Goes on with the newest run, or the one in that session folder. See [Resume](#resume)               |
| `dynast check [files...]`            | Follows every path, and prints Mermaid to stdout and messages to stderr                             |
| `dynast view [files...]`             | The same, with the chart drawn as text                                                              |
| `dynast once "request"`              | Asks an agent once, and prints the answer. `dynast agent` is its old name                           |
| `dynast chat`                        | Talks with an ACP agent that remembers the conversation, then hands one request to a graph          |
| `dynast ask "question" [answers...]` | Exits 0 for the first answer, and 1 for any other. The answers are Yes and No unless you give some  |
| `dynast skill [name]`                | Prints a skill. Without a name, prints `dynast`                                                     |
| `dynast help [command]`              | Explains one command, or lists them all. `dynast <command> --help` does the same                    |

`run`, `resume`, and `once` take `--verbose` or `--quiet` before their other words. In a terminal, only the last lines of a running step are shown, and what stays is one line for each step, the answers of agents, and the last 12 lines of a failed `sh`. `--verbose` keeps all output. Outside a terminal all output is printed, and `--quiet` shortens it. When output is shortened, the first step prints the path of the log that holds all of it. What a step returns is never shortened.

A single word after `run` that matches a graph runs that graph. Anything else is the request for the default graph, and must be in quotes.

## Session logs

Each start of `dynast run`, `dynast resume`, `dynast chat`, or `dynast once` is one session, logged whatever the options and whether or not output goes to a terminal. A chat, the graphs it hands over to, and every graph of one start share it. `dynast check`, `dynast view`, and the rehearsal behind the steps shown in the request box log nothing.

The folder is `~/.local/state/dynast/<project>/<time>-<id>/`, or the same under `XDG_STATE_HOME`. `<project>` is the absolute path of the folder of `dynast.config.ts`, or of the folder Dynast started in when there is none. `<time>` is the real time of the start, in UTC, and `<id>` is random. Writing is synchronous, and a folder or file that cannot be written prints `Cannot write a log` once without stopping the run. Old sessions are never deleted.

| File               | What it holds                                                                                                                                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `events.jsonl`     | One JSON object per line, each with `time` and `event`                                                                                                                                                     |
| `output.log`       | Everything agents and commands printed, under `▶ <step name>`, and each question with its answer                                                                                                           |
| `chat.md`          | Every chat of the session in Markdown: the messages, the agent's answers, tool calls, and the request it wrote                                                                                             |
| `results.jsonl`    | For `dynast resume`, readable only by you: each graph's arguments, each step's start, and its end with what it returned or threw and the working tree and HEAD after it, and the processes the run started |
| `dynast.config.ts` | A copy of the graph file, when Git shows it as changed or new                                                                                                                                              |

The events:

| `event`             | Fields                                                                                                                                                                                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `session`           | `started`, `dynast` (its version), `words`, `cwd` (where it started), `project`, `config`, `pid`, and `git` in a repository: `head`, `configCommit` (the last commit that changed the graph file), `uncommittedChanges`, `configChanged`                                                               |
| `graph start`       | `graph` (its exported name, or the name given to `graph`), `id` (a number for this run of the graph), `parent` for a graph inside another, `args`                                                                                                                                                      |
| `step start`        | `step` (a number for this run of the step), `name`, `kind` (`step`, `agent`, `decide`, `sh`, or `ask`), and `parent`, the `id` of the graph or the `step` of the step that holds it                                                                                                                    |
| `agent`             | `step`, `role` (null for a `launch` without one), `agent` (the command, or null for a launcher not made by `acp` and for a decision model), `model` for a decision model, `from` (`launch`, `dynast.local.ts`, `DYNAST_AGENT`, or `dynast.config.ts`), `cwd` (the absolute path of the agent's folder) |
| `decision`          | `step`, `choice`, `reason` (null from a decision model), and `confidence` and `probabilities` from a decision model                                                                                                                                                                                    |
| `wait start`        | `step`, `kind` (`question` or `permission`), `text`, `choices` (as shown, in order), and `field`, the text of the free field, when there is one                                                                                                                                                        |
| `wait end`          | `step`, and `answer` (the choice, or the text written in the field), or `cancelled: true` when the wait ended without one                                                                                                                                                                              |
| `silence start`     | `step`, when a step that talks to an agent over ACP, `sh`, or `git.commit` gave no sign of life for `DYNAST_SILENT_AFTER` seconds                                                                                                                                                                      |
| `silence end`       | `step`, and `ms`, the whole length of the silence, when a sign came or the step ended                                                                                                                                                                                                                  |
| `step end`          | `step`, `name`, `ok` (false when it threw or returned `ok: false`), `ms`, `answer` for `ask`, `error` when it threw, `stopped`, the reason, when its `signal` stopped it, and the fields of `agent` and `decision`                                                                                     |
| `ref`               | `ref` (a number for the ref), `name`, `from`, `to`, and `seen`: `creation`, `assignment`, `step start`, `step end`, or `graph end`, with `step` for the two at a step                                                                                                                                  |
| `graph end`         | `graph`, `id`, `ok`, `ms`                                                                                                                                                                                                                                                                              |
| `chat`              | `agent`, `from`, when a chat opens                                                                                                                                                                                                                                                                     |
| `resume`            | `run`, the session folder of the run that this session goes on with                                                                                                                                                                                                                                    |
| `step kept`         | `name`, for a step that gave its kept result instead of running                                                                                                                                                                                                                                        |
| `step goes on`      | `name`, for an agent step that a resume runs again in its earlier conversation                                                                                                                                                                                                                         |
| `step begins again` | `name` and `reason`, for an agent step that had a conversation and begins a new one                                                                                                                                                                                                                    |
| `keep failed`       | `message`, when something for `dynast resume` could not be kept. The run goes on                                                                                                                                                                                                                       |
| `error`             | `message`, the reason a graph or the command stopped                                                                                                                                                                                                                                                   |
| `end`               | `code`, the exit code. Missing when the process was killed                                                                                                                                                                                                                                             |

A step start without its end is where a run stopped. Steps that share a name, or run in parallel, differ in `step`. Graphs and steps take their numbers from one count, so `parent` always names one thing, and following it gives the path of graphs that led to a step.

A `wait start` without its `wait end` means that the run waits for a person now, unless the process is gone. It is written when the question is shown, for `ask` and for a permission that an agent of a step asks for. Questions from parallel steps are shown one at a time, so at most one wait is open, and a question still in line has no event. A question asked again after an answer that does not match is the same wait. A wait is cancelled when the agent withdraws its request, the `signal` of the step stops it, stdin closes, or Dynast exits, such as on Ctrl+C. Permissions that Dynast answers itself are not logged, and neither are those asked for in the conversation of `dynast chat`, which belongs to no step.

A `silence start` without its `silence end` means that a step gives no sign of life now. Every message from the agent is a sign, also one that shows nothing, such as the `tool_call_update` without a title that Claude Code sends every 30 seconds while a command of its own runs, and so is any output of the command of `sh`, or of the hooks of `git.commit`. After 5 minutes without one, Dynast writes the event and shows once `No sign of life from “<step name>” for 5m`. The next sign ends the silence, and a later one is reported again. Time in which a question or permission waits for a person, or stands in line for one, is not silence, and the clock starts again after it. `DYNAST_SILENT_AFTER` sets the seconds, and `0` turns it off. Any other value that is not a number of 0 or more stops `run`, `chat`, and `once` before any step runs.

Silence is only reported, and nothing stops the step, because it does not prove that a step hangs. Measured with `claude-agent-acp`, a healthy Opus turn sent nothing for 235 seconds while it thought, and `bun test` printed nothing for 37 seconds. A limit that stopped steps would stop such healthy work. Stop a run yourself, such as with Ctrl+C, or give a step its own time limit with `signal`.

**`ref(name, value)`** holds a value in `.value`, and logs its changes as `ref` events. Setting `.value` logs at once, when the new value differs. A change inside the value, such as `list.value.push(x)`, is found by comparing a copy at the start and end of every step and at the end of the graph. Plain data is logged as JSON, and anything else, such as a `Map`, as Bun prints it. Use it for what the log should show about the path a graph took, such as how many times a loop ran. In `dynast check` it works the same and logs nothing, so a branch on `.value` is followed as on any variable.

## Source of the parts
