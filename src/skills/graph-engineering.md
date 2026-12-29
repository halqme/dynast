---
name: graph-engineering
description: Design how agent work is divided and controlled - which steps exist, what each one hands over, what proves it is done, where it loops, and where a person decides. Use when someone asks about graph engineering, loops versus graphs, orchestrating several agents, or making an unreliable agent workflow dependable, and before designing any non-trivial Dynast graph.
---

# Graph engineering

Graph engineering moves the control flow of agent work out of the prompt and into something that enforces it. The term is young and used loosely. Here it means a control graph, not a knowledge graph.

A prompt that says "always run the tests, and never commit while they fail" is a request. Code that runs the tests and reaches the commit only when they pass is a guarantee. Agents skip instructions more often as work gets longer, so the rules that matter most should not depend on being remembered.

| Part  | Question it answers                 | In Dynast                             |
| ----- | ----------------------------------- | ------------------------------------- |
| Node  | What happens here?                  | `agent`, `sh`, `ask`, `step`, `graph` |
| Edge  | What happens next, and why?         | `if`, `for`, `throw`, `decide`        |
| State | What does the next node know?       | Variables, files, the git history     |
| Gate  | What proves that this node is done? | A result that code can check          |

## Decide whether you need a graph

Start with the least structure that works.

1. **One request.** The work fits in one session and a person looks at the result. A capable agent plans its own steps better than a fixed graph can.
2. **One loop.** There is one clear check, and the agent tries until it passes: `until make test; do dynast once "Fix the failing tests"; done`.
3. **A graph.** The same phases come back for every request, and at least one of these holds:
   - A rule must never be skipped, such as a check before a release.
   - A step needs fresh eyes, such as a review by an agent that did not write the code.
   - A person must decide at a known point.
   - Steps need different models, tools, or places to work.
   - The work is too long for one context.

When the order itself depends on what the agent finds, as in open research, leave it to the agent. Put the graph around it: what goes in, and what must be true when it comes out.

## Cut the work into steps

Cut where something changes hands. Good places are where the evidence changes (written, then tested), where the point of view changes (author, then reviewer), where the cost or permission changes, and where a person decides.

Do not cut because the work has named activities. "Research, design, implement" as three agents loses the understanding of the first by the time the third starts, and a small request pays for all three. Leave them as one step until runs show that a cut would help, such as work that keeps going in the wrong direction, where a person should approve a plan first.

Check each step with three questions:

- Can you say in one sentence what is true when it is finished?
- Can it do its job with only what it is handed?
- Would the graph behave differently if it failed? If not, join it to its neighbor.

## Design gates before steps

A gate decides whether the work moves on. The graph is only as reliable as its gates, so design them first. From strongest to weakest:

1. **A command:** tests, types, a script that reproduces the bug, a comparison with a recorded output.
2. **A validated value:** a file with a known form that code reads and checks.
3. **A person:** for taste, scope, and risk, and for whether the right thing was built.
4. **Another agent's judgment:** useful for finding problems, weak for approving. Give it the original request and the real changes, not the author's summary.

An agent's own report that it is done is not a gate.

Look for the ways around a gate. An agent asked to make tests pass can delete a test. Tell it to fix the cause, and have the review look for weakened checks. When every attempt fails at the same gate, suspect the gate or the plan, and stop for a person instead of trying again.

## Pass state on purpose

A new session knows only what it is given. That is what makes a fresh reviewer useful, and also what makes a step fail silently.

- Pass short results in the request, and long or shared ones as files with a known path.
- Pass the original request to every step that judges the result.
- Pass evidence, such as the failing output, instead of a description of it.
- Give each piece of state one writer at a time.
- Keep progress in files or commits when the work is long, so a stopped run does not lose it.

## Shapes that work

- **Work, then gate, then fix:** a bounded loop around one check. Most graphs need little more.
- **Separate judge:** one agent makes, another looks for faults, and the first or a third fixes only the faults that hold.
- **Approve, then build:** a person approves a short plan before the expensive part.
- **Split, then join:** independent parts run at the same time, each in its own place, and one step joins them. Use it for work that is truly independent, because joining two overlapping edits costs more than the time saved.
- **Compete, then choose:** several attempts at the same task, and a judge with criteria written beforehand. It multiplies the cost, so keep it for decisions that are hard to reverse.
- **Route:** a cheap check picks the short or the long path. Without it, small requests pay for the whole graph.

## Improve it from real runs

Begin with the work step and the one gate that matters. After each run, look at what went wrong:

| What happened                           | What to change                                  |
| --------------------------------------- | ----------------------------------------------- |
| A rule was skipped                      | Make it a gate, and delete it from the prompt   |
| A step did good work on the wrong thing | Hand it more state, or ask a person earlier     |
| A person always gives the same answer   | Remove the question, or let a command answer it |
| A loop always uses up its attempts      | Fix what the step is told, not the limit        |
| A step never changes the outcome        | Delete it                                       |

Judge a change to the graph by its results over several requests. One good run proves little, because agents vary from run to run.
