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

To use the built-in runner, set the provider’s key (here `ANTHROPIC_API_KEY`) and add a role to your graph:

```ts
import { model } from "dynast";

export const agents = { default: model("anthropic/claude-sonnet-4-6") };
```

You can also run an external agent through [ACP](https://agentclientprotocol.com), the Agent Client Protocol. Name the one that steps use in `DYNAST_AGENT`, as the command that starts it:

```sh
export DYNAST_AGENT="agy acp"            # Antigravity
export DYNAST_AGENT="opencode acp"       # OpenCode
export DYNAST_AGENT="claude-agent-acp"   # Claude Code, after npm install -g @agentclientprotocol/claude-agent-acp
```

A project can name its agents instead, as described in [Agents and roles](#agents-and-roles). A step that finds none stops and lists the ACP agents that are installed.

Use `model("local-model", { baseUrl: "http://127.0.0.1:1234/v1" })` for an OpenAI Chat Completions server that needs no key. Otherwise pass a `provider/model` ID from the [Pi catalog](https://github.com/earendil-works/pi/tree/main/packages/ai) and set the provider’s API key in the environment. The built-in runner gives the model no shell by default. Setting `shell: true` lets the model run arbitrary shell commands in the step’s working directory without asking for permission. The built-in runner supports `fields` and `decide` through a local answer tool. A `conversation()` replays earlier requests and answers. External MCP servers and `dynast chat` require ACP.

## Use

Save the graph above as `dynast.config.ts` at the root of your project. Then draw it, and run it:

```sh
dynast view
dynast run "Add a --json flag to the list command"
```

A long request is easier to write in the terminal. Run `dynast run` without one, and a box opens as in a chat: Enter starts a new line, Meta+Enter or Cmd+Enter sends the request, and Tab gives it to another graph. Above the box are the steps the chosen graph takes. A `/` at the start of a line lists the graphs and `/chat`, even after you wrote the request: choosing one takes away only that word. A `/` word that is not on the list, such as `/pstack:no-comments`, stays in the request. When the graph ends, or fails with its reason left on screen, a new box opens. Press Ctrl+C or Ctrl+D twice to leave.

Before a graph runs, `dynast chat` helps settle what to ask for, such as the requirements or a design. It opens a conversation with the `default` agent, which remembers what you said until you leave. The agent reads files freely, and is told to change files only when you ask. Dynast allows each of its tool calls once without asking you, so nothing but that instruction holds it back. When you are ready, press Tab: the agent writes the conversation up as one request, and you give it to the default graph, pick another graph by name, edit it in your editor, or keep talking. Or write `/` and a graph's name: the request goes into the box for that graph, to read before you send it. After the graph, a new box opens, and the conversation is gone.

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
      <  Fix the  >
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

In a terminal, a running step shows its last few lines. When it ends, one line stays with how long it took, followed by the answer of an agent or the last lines of a command that failed. The rest is in the log, whose path is printed at the first step. `dynast run --verbose "request"` keeps everything on screen instead. In a pipe or CI, all output is printed, and `--quiet` shortens it. Options come before the request.

When the graph asks you something, pick an answer with the arrow keys or its number, and press Enter. Some questions end with a row where you can write your own answer, and some take only text. In the chart, a question to a person is a hexagon, which `dynast view` draws with `<` and `>` at its sides.

Dynast runs in any terminal. In one that supports the [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status) (OSC 7501), such as [Rex](https://www.superlogical.com/rex), it also reports whether it is working, waiting for you, done, or failed, so you can see from outside the tab when a graph needs an answer. Nothing is reported when stderr is not a terminal.

### Agents and roles

Write the graphs in `dynast.config.ts`, and share it. It can also name the agents for the project, by role:

```ts
// dynast.config.ts
export const agents = {
  default: "claude-agent-acp",
  strong: "env ANTHROPIC_MODEL=opus claude-agent-acp",
  fast: "env ANTHROPIC_MODEL=haiku claude-agent-acp",
};

await agent("Do the work", request, { role: "strong" });
```

A role can name an ACP command or use `model(name, options)`. The project chooses the role names. `default` is for steps without a role, `dynast chat`, and `dynast once`.

Someone who uses another agent replaces roles in `dynast.local.ts` beside it. Keep that file out of Git. Of `dynast.local.ts` only `agents` is read, so graphs belong in `dynast.config.ts`. It replaces only the roles it names, and a role that `dynast.config.ts` does not have is an error, so that a mistyped name shows:

```ts
// dynast.local.ts
export const agents = { strong: "opencode acp" };
```

A step's agent comes from the first of these that has it:

| Role                 | Where its agent comes from                                                                                        |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| A step with `launch` | That launcher, always. Nothing outside the graph changes it                                                       |
| `default`            | `dynast.local.ts`, then `DYNAST_AGENT`, then `dynast.config.ts`                                                   |
| Any other role       | `dynast.local.ts`, then `dynast.config.ts`. `DYNAST_AGENT` does not apply, as every role would get the same agent |

`dynast view` and `dynast check` report a step whose role `dynast.config.ts` does not have.

### Logs

Each start of `dynast run`, `dynast resume`, `dynast chat`, or `dynast once` is a session, with a folder of its own, also in a pipe and with `--verbose` or `--quiet`. A chat and the graphs it hands over to, and every graph that one start runs, share the folder. `dynast view` and `dynast check` keep none.

```text
~/.local/state/dynast/<project>/<time>-<id>/
  events.jsonl       The session, each graph's and step's start and end, waits for a person, silences, and changes of refs
  chat.md            The whole conversation, when there was a chat
  output.log         Everything that agents and commands wrote
  results.jsonl      What each step of a graph returned, and the files after it, for dynast resume
  dynast.config.ts   A copy, when it differs from the last commit
```

The folder is under `XDG_STATE_HOME` instead, when it is set. `<project>` is the path of the folder that holds `dynast.config.ts`, or else of the folder where Dynast started. Each step's start is written as it starts, so a run that crashed shows where it stopped. When a question or an agent's permission request is shown, and when that wait ends, is written too, so a program that follows the file can tell that the run waits for a person. A step that talks to an agent, `sh`, or `git.commit` that gives no sign of life for 5 minutes is written as a silence and shown once, and it keeps running. `DYNAST_SILENT_AFTER` sets the seconds, and `0` turns it off. A step's end has whether it failed, how long it took, the answer of a question, and for an agent, the role, the command, and where that came from. Steps have numbers, so ones with the same name, or that run in parallel, stay apart. In a Git repository the session also holds HEAD, the last commit that changed `dynast.config.ts`, and whether anything is uncommitted. A log that cannot be written does not stop the run, and old logs are not deleted.

To see in the log how a graph went, such as how often a loop ran, keep the value in a `ref`:

```ts
import { ref } from "dynast";

const fixes = ref("fixes", 0); // The name for the log
fixes.value++; // 0 → 1 goes to events.jsonl
```

Setting `.value` logs the change at once. A change inside the value, such as `list.value.push(x)`, is logged at the start or end of the next step. In `dynast view` and `dynast check` a ref works the same, and logs nothing.

### Resume

When a run is cut off, by a crash, Ctrl+C, a closed terminal, or a step that failed, `dynast resume` goes on with the newest run in the project, and `dynast resume <session>` with another, named by its session folder. It runs the same graph again from its start, with the same arguments, but each step that had finished gives its kept result instead of running, and shows one line for it: `↺ <step> · result kept`. A failure that the graph went on from, with later steps after it, is thrown again as it was, and so is the stop of a step by its `signal`. Results come back in the order in which the steps ended, so a race has the same winner. The step that was cut off runs again, and so does the failure that stopped the graph: every failure that no step came after, also one inside another step, or one that the graph caught and threw again as an error of its own. So does a step whose result or failure does not come back exactly as it was, such as an instance of a class, a subclass of `Error`, a `Buffer`, or an object without a prototype; `undefined`, a `Date`, and a `Map` come back. A step is known by where it is in the graph, its name and kind, what it was given, such as its request, role, skills, the source of its function, or the arguments of a graph inside a graph, and how many times that came up before. It is not known by the command of its role, so you may give a role another agent before you resume, and its step then begins again. Once the graph takes another way, because a step is new or runs again, no later result is used, though steps that ran beside it in parallel keep theirs. Graphs need nothing for this.

Before the first step that runs, Dynast compares the files with those after the last finished step. A step cut off halfway leaves files that the steps after it do not expect, and so do your own edits since. When they differ, it lists them with their line counts, and you choose:

| Choice    | What happens                                                                                                                                                                                        |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Stop`    | Nothing changes, and Dynast ends. It is first, so a hurried Enter changes nothing. `dynast resume` can go on later                                                                                  |
| `Go on`   | The graph goes on with the files as they are                                                                                                                                                        |
| `Restore` | Dynast prints the ID of a Git tree that holds the files as they were, and the commands that bring them back. Then it puts the files back, and goes on. What is staged, ignored files, and HEAD stay |

When only HEAD has moved, such as by a commit you made, you choose between `Stop` and `Go on`, and HEAD stays where it is. Outside Git nothing can be compared, so Dynast says so and asks the same.

An `agent` or `decide` step that runs again because it was cut off, or because its failure stopped the graph, such as at a usage limit, goes on with its agent's own conversation instead of beginning a new one. Dynast copies nothing of it: as soon as the agent opens the session, Dynast records its ID, the command that started the agent, and the name the agent gives for itself. On resume it starts the same command and asks the agent, over ACP, to go on with that session, by `session/resume` when the agent offers it, else by `session/load`. It sends the request again, tells the agent that its work stopped partway, to look at what is really there and do nothing twice, and asks for its whole answer again, also in `fields`, since an answer given before was lost. What `session/load` sends again of the old conversation is not shown and is not the answer. One line says how it went: `↻ <step> · goes on with its conversation`, or `↻ <step> · begins again: <why>`, and then the step begins in a new conversation, as it did before. It never ends the resume. Steps side by side each go on with their own conversation, and a resume that is cut off goes on with the same one when it is resumed. `Go on` keeps the half-done work, and the conversation goes on with it. `Restore` takes that work away, so the conversation would no longer be true, and the step begins again.

After `kill -9`, the commands and agents that Dynast started keep running, and keep changing files. So Dynast records the processes that a run starts, and refuses to resume while one of them, or one that it started, still runs, and names each with its ID. Each command and agent runs in a process group of its own, so this also finds a command that a step left in the background, after it was handed to process 1. It also refuses while the run itself still goes on, or another resume of it. A resume is a session of its own, which says in its log which run it goes on with, and it can be cut off and resumed in turn. Once a run or any resume of it ends well, none of them is resumed again, also not another resume of the same run, and Dynast names the one that finished it.

The limits:

- Only the repository of `dynast.config.ts` is compared, not another worktree that a step worked in through `cwd`.
- A step cut off while steps beside it in parallel finished may have left unfinished work in the files that those steps recorded. In one folder that work cannot be told apart, so `Restore` cannot take it out, and when the files do not differ nothing is asked. Dynast names such a step before the first step that runs. Give steps that write in parallel a git worktree each, through `cwd`.
- A process that leaves the group of its command, such as by `setsid` or as a daemon does, is not found, as nothing tells it apart from the processes of other programs. Commands and agents run without the terminal, as a group of their own, so one cannot ask for a password through it.
- Outside effects of a step that was cut off, such as a push, are not undone, and may happen twice.
- An agent step goes on with its conversation only with an ACP agent that offers `session/resume` or `session/load`, and only when its role still has the same command and the agent gives the same name. A `Launch` of your own, unless `acp` made it, and a decision model have no such conversation, and begin again. So does a step whose agent lost or refuses the session, which some agents do for a session cut off before its first request reached them, and every agent step after `Restore`. The agent is asked to check its half-done work and do nothing twice, but nothing can make sure that it does.
- Code between steps runs again. A graph that ended by its own `throw` between steps ends there again.
- A failure that a step came after is given again by every resume, also when the graph caught it, ran a step, and then threw an error of its own, so the step that failed never runs again. When a resume ends in failure and no step ran for real in it, Dynast names the step and says how to have it run again: throw the graph's own error with `{ cause: error }`. For a run recorded before that change, the next resume still gives the failure, and the one after runs the step.
- Ignored files are not compared or restored.
- A step is known by the source of its function, not by the values it reads from around it.
- Every run records the files after each step as `git.snapshot` does, so it stores untracked files in the repository's object database. Files that hold secrets belong in `.gitignore`.

### Graphs and arguments

`export default` is the graph that `dynast run "request"` uses. Every other exported function is a graph you run by name, with the rest of the words as its arguments: `dynast run review 12`. Without a `dynast.config.ts`, `dynast run "request"` asks an agent once.

## Commands

| Command                       | What it does                                                  |
| ----------------------------- | ------------------------------------------------------------- |
| `dynast chat`                 | Talk with an agent to settle a request, then hand it over     |
| `dynast run "request"`        | Run the default graph                                         |
| `dynast run <name> [args...]` | Run a named graph                                             |
| `dynast run`                  | Write requests in the terminal, and pick graphs with Tab or / |
| `dynast resume [session]`     | Go on with a run that was cut off, keeping what its steps did |
| `dynast view [files...]`      | Follow every path without running steps, and draw the chart   |
| `dynast check [files...]`     | The same, but print the chart as Mermaid source               |
| `dynast once ["request"]`     | Ask an agent once, without a graph                            |
| `dynast skill [name]`         | Print a guide for agents                                      |
| `dynast help [command]`       | Explain one command, or list them all                         |

Because `once` exits with a status, small jobs need no graph at all:

```sh
until bun test; do dynast once "Fix the failing tests"; done
```

`dynast agent` is the old name of `dynast once`, and goes away in a later version.

## Parts

| Part                                           | What it does                                                                            |
| ---------------------------------------------- | --------------------------------------------------------------------------------------- |
| `step(name, run, cases?)`                      | Runs a function and returns its result. One box in the chart                            |
| `agent(name, request, options?)`               | Asks an agent and returns its answer. Throws on failure                                 |
| `conversation(options?)`                       | Gives several steps one agent that remembers, through its `agent(name, request)`        |
| `decide(question, request, choices, options?)` | Has an agent choose one of `choices`, and returns it                                    |
| `sh(command, options?)`                        | Runs a shell command and returns `{ ok, out }`. Does not throw                          |
| `ask(question, answers, field?, options?)`     | Asks a person and returns the chosen answer. `field` adds a row for writing another one |
| `git.snapshot(options?)`                       | Records the working tree before agents change it                                        |
| `git.changesSince(before, options?)`           | Reads what changed since a snapshot, or since `"HEAD"`                                  |
| `git.commit(changes, options)`                 | Commits those changes, and nothing a person had left unfinished                         |
| `model(name, options?)`                        | Runs a model in-process with Pi                                                         |
| `acp(command)`                                 | Makes a `launch` for an agent that speaks ACP, such as `acp("agy acp")`                 |
| `decisionModel({ url, model, key? })`          | Makes a decision model for `decide`, from any server with a Jev-compatible API          |
| `graph(name, run)`                             | Makes a part that a larger graph can hold. Exported, it also runs alone                 |
| `ref(name, value)`                             | Holds a value in `.value`, and logs each change                                         |

The options of `agent` are a `launch`, or an object that can hold a role or a `launch`, the MCP servers the agent may use, skills for it to follow, and the folder it works in:

```ts
await agent("Make the design", request, {
  role: "strong", // Without it, "default". A launch, such as acp("agy acp"), wins over it
  mcp: {
    figma: {
      url: "https://mcp.example.com/figma",
      headers: { Authorization: `Bearer ${process.env.FIGMA_TOKEN}` },
    },
    files: { command: "files-mcp", args: ["--root", "."] },
  },
  skills: ["design"],
  cwd: "../design-tree", // The folder it works in, such as a git worktree the graph made
});
```

Read keys and other secrets from `process.env`, as above, so that they stay out of the file. Dynast reads each skill's `SKILL.md` into the request, with the path of its folder, so the agent need not have the skill installed. A skill name is looked up in `.agents/skills`, `.claude/skills`, and `.gemini/skills`, of the project and then of your home folder. A path, such as `./skills/design`, works too, and is how to reach a plugin's skill. `dynast view` reports a skill that is not there. An agent that has a server or a skill may still not use it, so check what it made in the next `step`.

When the graph needs the answer in parts, name them in `fields`. The agent fills them in through a tool call, so nothing has to be cut out of its prose, and the result is an object:

```ts
const { title, details } = await agent("Write the commit message", request, {
  fields: {
    title: "The subject line",
    details: "The body: what changed and why",
  },
});
```

Each `agent` begins knowing nothing. When one agent should do several steps, such as look into a request and then do it, open a conversation, so that it need not read everything again. It takes the options of `agent`, and each step takes only `fields` and `signal`:

```ts
const worker = conversation({ role: "strong" });
await worker.agent(
  "Look into it",
  `Do not do this yet. See what it takes:\n${request}`,
);
await worker.agent("Do the work", "Now do it");
```

Await each step before the next. A built-in model receives the previous requests and final answers. An ACP agent continues its session when possible and receives the earlier conversation otherwise. Give a step that judges the work an `agent` of its own.

When an agent should choose where the graph goes next, use `decide`. It returns one of the choices, and `dynast view` follows each of them. The agent also gives a short reason, which is shown and logged, but not returned:

```ts
const next = await decide("Where next?", findings, [
  "Fix",
  "Back to design",
  "Finish",
]);
```

`decide` takes the options of `agent`, except `fields`. Its agent can also be a decision model, which picks a choice without writing text: give a role `decisionModel({ url, model, key })` in `agents`, and `decide` that role.

To stop a step that takes too long, or that is no longer needed, give it a `signal`, a plain `AbortSignal`. `agent`, the `agent` of a conversation, `decide`, `sh`, and `ask` take one. Leaving a `Promise.race` alone stops nothing: the step that lost goes on changing files.

```ts
const { ok, stopped, out } = await sh("bun test", {
  signal: AbortSignal.timeout(10 * 60_000),
});
if (stopped) throw new Error("The tests took over 10 minutes");
```

A stopped `sh` returns `ok: false` with `stopped: true`. The others throw the reason of the signal, a `TimeoutError` after `AbortSignal.timeout` and an `AbortError` after `abort()`, unless you gave `abort` another reason. To take the first of two and stop the other, use an `AbortController`:

```ts
const rest = new AbortController();
const { signal } = rest;
const tries = [
  agent("Try one way", request, { cwd: one, signal }),
  agent("Try another way", request, { cwd: other, signal }),
];
const first = await Promise.any(tries);
rest.abort();
await Promise.allSettled(tries); // Until nothing of the other one runs
```

When a stopped step ends, the processes it started have ended too, with those that they started. They get a moment to end by themselves, and are then killed. What the step had already written stays. The screen and the log show it as `■ … stopped`, not as failed. Go by what a step returned or threw, not by `signal.aborted`, which may be another value in `dynast resume`.

To commit exactly what the agents changed, record the working tree before they start. What you had left unfinished stays out of the commit, even in the same file:

```ts
const before = await git.snapshot();
await agent("Do the work", request);
const changes = await git.changesSince(before);
await git.commit(changes, { title: "Add a --json flag" });
```

Work that builds on lines you had not committed cannot be committed alone. Those files are `mixed` in `changes.files`, and `commit` stops and names them, unless `whole: true` commits them with your lines. Ignored files are not recorded, and the repository needs a commit first. `dynast skill dynast-reference` has the other limits. For branches, pushes, and worktrees, use `sh`.

A graph can hold another one. Wrap a part in `graph`, and call it like the function it wraps. `dynast view` draws it as one box, and its steps once in a chart of their own. Export it, and it also runs alone, as `dynast run commit`:

```ts
export const commit = graph("Commit", async () => {
  /* steps */
});
```

`agent`, `decide`, `sh`, `ask`, and the parts of `git` are built on `step`. Build what else you need on it too. Put anything with outside effects, or that changes from run to run such as the time, inside a `step`, because `dynast view` runs the code between steps for real.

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
