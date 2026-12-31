import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Broken, Project } from "./project.ts";
import { ownIds, type Shape } from "./shape.ts";

const step = (
  id: string,
  more: { value?: number; fails?: true; inside?: Shape } = {},
): Shape => ({
  t: "step",
  id,
  value: 0,
  ...more,
});

const graphs: Record<string, Shape[]> = {
  values: [
    step("a"),
    ...[1, 2, 3, 4, 5].map((value) => step(`v${value}`, { value })),
    step("z"),
  ],
  nested: [step("a", { inside: step("b", { inside: step("c") }) }), step("d")],
  "nested failure": [
    step("a"),
    step("b", { inside: step("c", { fails: true }) }),
    step("d"),
  ],
  "wrapped failure": [
    step("a"),
    { t: "wrapped", step: step("b", { fails: true }) },
    step("c"),
  ],
  "caught failure": [step("a"), { t: "caught", id: "b" }, step("c")],
  beside: [
    step("a"),
    {
      t: "beside",
      shapes: [
        step("b"),
        step("c", { inside: step("d") }),
        { t: "caught", id: "e" },
      ],
    },
    step("f"),
  ],
  "failure beside": [
    { t: "beside", shapes: [step("a"), step("b", { fails: true })] },
    step("c"),
  ],
  "graph called twice": [step("a"), { t: "calls", id: "b" }, step("c")],
  agent: [step("a"), { t: "agent", id: "n1" }, step("c")],
  conversation: [step("a"), { t: "conversation", id: "n" }, step("c")],
};

type Line = { type: string; name?: string; ok?: boolean };

/** Ends the record of one run after each of its lines, and in the middle of each, and resumes it. */
async function cutEverywhere(
  name: string,
  shapes: Shape[],
  report: (failure: string) => void,
) {
  const project = new Project(shapes);
  await project.dynast(["run", "x"]);
  const [first = ""] = project.sessions();
  const record = project.recordOf(first);
  const lines = readFileSync(record, "utf8").trim().split("\n");
  project.make("fixed");
  let cuts = 0;
  for (let at = 1; at <= lines.length; at++)
    for (const torn of at < lines.length ? [false, true] : [false]) {
      cuts++;
      for (const session of project.sessions())
        if (session !== first)
          rmSync(join(project.sessionsFolder, session), { recursive: true });
      rmSync(join(project.marks, "marks"), { force: true });
      const next = lines[at] ?? "";
      const rest = torn ? next.slice(0, next.length / 2) : "";
      writeFileSync(record, `${lines.slice(0, at).join("\n")}\n${rest}`);
      const left = lines.slice(0, at).map((line): Line => JSON.parse(line));
      try {
        await resumeCut(project, left);
      } catch (error) {
        if (!(error instanceof Broken)) throw error;
        report(
          `${name}, cut after line ${at} of ${lines.length}${torn ? " and in the next" : ""}: ${error.message}`,
        );
      }
    }
  project.remove();
  return cuts;
}

async function resumeCut(project: Project, left: Line[]) {
  const ran = await project.dynast(["resume"], { answer: "Restore" });
  const last = left.at(-1);
  if (last?.type === "graph end" && last.ok) {
    if (ran.code === 0 || ran.started.length > 0)
      throw new Broken(
        "a finished run is not resumed or recommended",
        "resumed",
      );
    return;
  }
  // What came after a step whose result is not kept may rest on it, so it runs again too.
  const unkept = left.findIndex(
    (line) => line.type === "end" && "unkept" in line,
  );
  const done = new Set(
    left
      .slice(0, unkept === -1 ? undefined : unkept)
      .filter((line) => line.type === "end" && "value" in line)
      .map((line) => line.name),
  );
  const calls = new Set(
    project.parts.filter(({ t }) => t === "calls").flatMap(ownIds),
  );
  const twice = ran.started.find(({ id }) => done.has(id) && !calls.has(id));
  if (twice) throw new Broken("a finished step does not run twice", twice.id);
  if (ran.code !== 0)
    throw new Broken(
      "a failure whose cause is gone does not stop a resume",
      ran.text.trim().split("\n").at(-1) ?? "",
    );
  project.checkEnd(ran.run);
}

export async function cut(report: (failure: string) => void): Promise<number> {
  const cuts = await Promise.all(
    Object.entries(graphs).map(([name, shapes]) =>
      cutEverywhere(name, shapes, report),
    ),
  );
  return cuts.reduce((sum, each) => sum + each, 0);
}
