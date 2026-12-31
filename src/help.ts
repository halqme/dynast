import { skillList } from "./skills.ts";

export const overview = `Dynast runs graphs of agents. A graph is a TypeScript function in dynast.config.ts:
the code decides what happens next, and agents do the work inside each step.

Usage:
  dynast chat                    Talk with an agent to settle a request, then hand it to a graph
  dynast run "request"           Run the default graph
  dynast run <name> [args...]    Run a named graph
  dynast run                     Write requests in the terminal, and pick graphs with Tab or /
  dynast resume [session]        Go on with a run that was cut off, keeping what its steps did
  dynast check [files...]        Follow every path without running steps, and print a chart and mistakes
  dynast view [files...]         Do the same as check, but draw the chart as text
  dynast once ["request"]        Ask an agent once, without a graph
  dynast skill [name]            Print a guide for agents
  dynast help <command>          Explain one command

Agents: before you write or change a graph, read the output of \`dynast skill\`.
Then prove the graph with \`dynast check\`, which starts no agents and costs nothing.`;

const run = `dynast run "request"           Run the default graph
dynast run <name> [args...]    Run a named graph
dynast run                     Write requests in the terminal, and pick graphs with Tab or /

Finds dynast.config.ts in this folder or the nearest one above it, and runs there.
This starts real agents, which cost money and can change files.

  dynast run "Add a --json flag"   The request goes to \`export default\`. Keep it in quotes
  dynast run review 12             Calls \`export function review\` with "12". Arguments are strings

Without a dynast.config.ts, a request goes to an agent once.

Without a request, a box opens for writing one over several lines, as in a chat.
Enter starts a new line, and Meta+Enter or Cmd+Enter sends it. Tab moves it to the next graph,
which gets the whole request as its one argument. Above the box are the steps that graph takes.
A / at the start of any line lists the graphs and /chat. Choosing one takes away only that word,
and keeps what you wrote. Sent with /<name> at the start of a line, the rest goes to that graph.
A / word that is not on the list, such as /pstack:no-comments, stays in the request.
When the graph ends, or fails with its reason left on screen, a new box opens for the next request.
Ctrl+C, or Ctrl+D in an empty box, pressed twice, leaves.
The box opens only when stdin, stdout, and stderr are all a terminal.

Options come before the request or the name:
  --verbose   Keep all output of agents and commands on screen
  --quiet     Print only the start, the end, and the result of each step, and change no line in place

Output: what the graph returns, if it is a string, goes to stdout. Progress and questions go to stderr.
In a terminal, a running step shows its last lines in place. When it ends, one line stays, with the
answer of an agent or the last lines of a command that failed. Elsewhere, such as in a pipe, all output stays.
Log: each start of run, resume, chat, or once keeps a session folder, also in a pipe and with --verbose or
--quiet. It is ~/.local/state/dynast/<project>/<time>-<id>/, or under XDG_STATE_HOME if that is set,
where <project> is the folder of dynast.config.ts, or else this folder. It holds:
  events.jsonl       The session and its Git commit, each step's start and end,
                     waits for a person, silences, and changes of refs
  chat.md            The conversation, when there was a chat
  output.log         All output of agents and commands
  results.jsonl      What each step of a graph returned, the files after it, and the session of its
                     agent, for dynast resume
  dynast.config.ts   A copy, when it differs from the last commit
The files are recorded as git.snapshot does, so every run stores untracked files in the
repository's object database. Files that hold secrets belong in .gitignore.
Silence: an agent or sh step with no sign of life for 5 minutes is shown once and logged, and keeps
running. DYNAST_SILENT_AFTER sets the seconds, and 0 turns it off.
Stopped: ■ marks a step that the graph stopped through its signal, such as AbortSignal.timeout(ms).
It did not fail, and nothing that it started still runs.
When output is shortened, the first step prints the path of output.log. Dynast does not delete old logs.
Exit code: 0 when the graph ends, 1 when it throws. From the box, 0 when you leave it.
Questions: a person answers them. Without a terminal, each one reads a line from stdin that holds
an answer or its number, and a closed stdin stops the graph.
Agents: each is the command that starts it over ACP, such as "agy acp". \`export const agents\` in
dynast.config.ts names them by role, such as { default: "agy acp", strong: "…" }, and a step picks
one with \`role\`. dynast.local.ts beside it, kept out of Git, can replace roles with its own
\`agents\`, and only that is read from it. A step's agent comes from the first that has it:
  With launch       That launcher, always
  "default"         dynast.local.ts, then DYNAST_AGENT, then dynast.config.ts
  Any other role    dynast.local.ts, then dynast.config.ts
Without one, the step stops and lists the ACP agents installed.`;

const resume = `dynast resume              Go on with the newest run in this project
dynast resume <session>    Go on with another, named by its session folder

For a run that was cut off: a crash, Ctrl+C, a closed terminal, or a step that failed.
Runs the same graph again from its start, with the same arguments, but each step that had finished
gives its kept result instead of running. Each shows one line: ↺ <step> · result kept.
A failure that the graph went on from, with later steps after it, is thrown again as it was.
So is the stop of a step by its signal: ↺ <step> · stop kept. Results come back in the order the
steps ended, so a race has the same winner. signal.aborted may differ, so do not branch on it.
These run for real: the step that was cut off, the failures that stopped the graph (each that no
step came after, also inside another step or thrown again by the graph as its own error), a step
whose result or failure does not come back exactly as it was (such as an instance of a class, a
subclass of Error, or a Buffer), and, once the graph takes another way, every step after that.
A step is new to the run when it was added, its name or the source of its function changed, or
it was given something else, such as another request or other arguments of a graph inside.
An agent may be another command for its role now, and its step then begins again.

An agent or decide step that was cut off, or whose failure stopped the graph, such as at a usage
limit, goes on with its agent's own ACP conversation: by session/resume, else session/load. It is
given the request again, told to look at what is really there and do nothing twice, and asked for
its whole answer again. One line says so: ↻ <step> · goes on with its conversation. When it
cannot go on, because the agent lost or refuses the session, offers neither method, or the role
now has another command, one line says why, and the step begins again in a new conversation.

Before the first step that runs, the files are compared with those after the last finished step.
When they differ, they are listed with their line counts, and you choose:
  Stop      Change nothing, and end. dynast resume can go on later
  Go on     Go on with the files as they are. An agent cut off goes on with its conversation
            and its half-done work
  Restore   Put the files back, and go on. First prints the ID of a Git tree that holds the files
            as they were, and the commands that bring them back. Changes only the working tree:
            not what is staged, not ignored files, and not HEAD. An agent cut off begins again
            in a new conversation, as its work was taken away
When only HEAD has moved, such as by a commit of yours, you choose Stop or Go on. HEAD is never
moved. Outside Git nothing can be compared, so you are asked Stop or Go on.

It refuses while the run still goes on, or another resume of it, and while a process that the run
started, one that such a process started, or one still in the process group of a command or agent
(such as a command left in the background), still runs, and names it. After kill -9 they keep
running and writing. A resume is a session of its own, and can itself be cut off and resumed.
Once a run or any resume of it ended well, none of them is resumed again, and the one that
finished it is named.
Takes --verbose and --quiet before the session.

Limits:
  Only the repository of dynast.config.ts is compared, not another worktree that a step worked
  in through cwd.
  A step cut off while parallel steps finished may have left unfinished work in the files recorded
  after them. It cannot be told apart, so Restore cannot take it out, and Dynast names the step.
  Give steps that write in parallel a git worktree each, through cwd.
  A process that leaves the group of its command, such as by setsid or as a daemon does, is not
  found. Commands and agents have no terminal, so one cannot ask for a password through it.
  Outside effects of a step that was cut off, such as a push, are not undone, and may happen twice.
  Only an ACP agent with session/resume or session/load goes on with its conversation. A Launch
  of your own that acp did not make, and a decision model, begin again. So does an agent that lost
  the session, as some do when it was cut off before its first prompt reached them. The agent is
  asked to check its own half-done work, but nothing makes sure that it does.
  Code between steps runs again, and a graph that ended by its own throw between steps ends there again.
  A failure that a step came after is given again by every resume, also when the graph caught it,
  ran a step, and threw its own error. When no step ran for real, the step is named. To have it
  run again, throw the graph's own error with { cause: error }. For a run recorded before that,
  the next resume still gives the failure, and the one after runs the step.
  Ignored files are not compared or restored.
  A step is known by the source of its function, not by the values that it reads from around it.
Exit code: as for run, and 1 when you choose Stop or nobody can answer.`;

const check = `dynast check [files...]    Print the chart as Mermaid source
dynast view [files...]     Draw the chart as text

Follows every path of every graph with example results, and with failures that the graph catches.
Steps do not run, so no agent starts, but code between steps does. Without files, finds
dynast.config.ts as \`dynast run\` does.

Output: the chart goes to stdout, and messages to stderr.
  error: …   The graph is broken
  note: …    Worth a look, such as a loop that may never end
Exit code: 1 when there is an error, 0 otherwise.

A clean result does not prove that every branch was followed. When one is missing from the chart,
or a message is unclear, see "How the checker works" in \`dynast skill dynast-reference\`.`;

const chat = `dynast chat    Talk with an agent to settle a request, then hand it to a graph

For the time before a graph runs, such as settling the requirements or a design. The agent
remembers the conversation until you leave, and nothing is kept after that.
The agent reads files freely, and is told to change files only when you ask. Dynast allows each
of its tool calls once without asking you, so only that instruction holds it back. A request that
offers no way to allow only once is still asked.

Enter starts a new line, and Meta+Enter or Cmd+Enter sends. Esc stops an answer.
When an answer fails, the conversation stays, and your message goes back to the box.
Ctrl+C, or Ctrl+D in an empty box, pressed twice, leaves.

Tab turns the conversation into one request, and shows it. Then choose:
  Run <graph> (default)   \`export default\` gets the request
  Run another graph       Type part of a name to find it
  Ask an agent once       Without a dynast.config.ts, in place of the graphs
  Edit it in <editor>     Opens $VISUAL, or $EDITOR, or vi. Save and close it to come back
  Keep talking            Say what to change, and press Tab again. Your edits are kept

A / at the start of a line lists the graphs. Choosing one opens the box for it, as for
\`dynast run\`. After talking, the request that Tab would write goes into the box, followed by
what you were writing. Before talking, only what you were writing goes.
After a graph runs, a new box opens, and the conversation is gone.

Agent: the "default" one. See Agents in \`dynast help run\`.
The chat opens only when stdin, stdout, and stderr are all a terminal.`;

const once = `dynast once ["request"]    Ask an agent once, without a graph

Uses the "default" agent, as steps without a role do. See Agents in \`dynast help run\`.
Without a request, a box opens for writing one, as for \`dynast run\`.
Takes --verbose and --quiet before the request, and shortens output and keeps a log as \`dynast run\` does.

Output: the answer goes to stdout, and progress to stderr.
Exit code: 1 when the agent fails, 0 otherwise.

  until make test; do dynast once "Fix the failing tests"; done

\`dynast agent\` is the old name of this command. It still works, and goes away in a later version.`;

const ask = `dynast ask "question" [answers...]    Ask a person, for shell scripts

The answers are Yes and No unless you give others.
Exit code: 0 for the first answer, 1 for any other, or when stdin is closed.

  dynast ask "Push?" && git push`;

const skill = `dynast skill [name]    Print a guide for agents. Without a name, prints "dynast"

${skillList}

Start with "dynast". It says when to read the others.
Each one is a complete SKILL.md, so to keep one, send the output to a file of your own.`;

export const commandHelp = new Map([
  ["run", run],
  ["resume", resume],
  ["check", check],
  ["view", check],
  ["chat", chat],
  ["once", once],
  ["agent", once],
  ["ask", ask],
  ["skill", skill],
]);
