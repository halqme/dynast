import * as fc from "fast-check";
import { Broken, Project, type Ran } from "./project.ts";
import {
  after,
  FIRST_UNKEPT,
  ownIds,
  type Shape,
  turnsOf,
  VALUES,
} from "./shape.ts";

/** A place in the graph to end Dynast with SIGKILL. The number picks one of its names. */
type Death = [number, string];
type Resume = {
  /** 0 for the newest run, else the session to name, counted from the oldest. */
  which: number;
  die: Death | null;
  answer: string;
  /** Another resume, of the first run, at the same time. */
  twice: boolean;
  /** Turns the order in which the graph calls another. */
  turn: boolean;
  /** Takes away the cause of the failures. */
  fix: boolean;
};
export type Input = [Shape[], Death, Resume[]];

const step = { t: fc.constant("step" as const), id: fc.constant("") };
const failing: Shape = { t: "step", id: "", value: 0, fails: true };
const plain = fc.oneof(
  { weight: 4, arbitrary: fc.record({ ...step, value: fc.nat(VALUES - 1) }) },
  { weight: 2, arbitrary: fc.constant(failing) },
  { weight: 2, arbitrary: fc.constant<Shape>({ t: "agent", id: "" }) },
  {
    weight: 2,
    arbitrary: fc.constant<Shape>({ t: "conversation", id: "" }),
  },
  { weight: 1, arbitrary: fc.constant<Shape>({ t: "caught", id: "" }) },
  { weight: 1, arbitrary: fc.constant<Shape>({ t: "wrapped", step: failing }) },
  { weight: 1, arbitrary: fc.constant<Shape>({ t: "background", id: "" }) },
  { weight: 1, arbitrary: fc.constant<Shape>({ t: "calls", id: "" }) },
) as fc.Arbitrary<Shape>;
const holder = plain.map((inside): Shape => ({
  t: "step",
  id: "",
  value: 0,
  inside,
}));
const chain = fc
  .array(plain, { minLength: 2, maxLength: 3 })
  .map((shapes): Shape => ({ t: "chain", shapes }));
const beside = fc
  .tuple(
    fc.array(fc.oneof(plain, chain), { minLength: 2, maxLength: 3 }),
    fc.boolean(),
  )
  .map(([shapes, waits]): Shape => ({ t: "beside", shapes, waits }));
const shapes = fc.array(fc.oneof(plain, holder, beside), {
  minLength: 1,
  maxLength: 4,
});
const death = fc.tuple(fc.nat(20), fc.constantFrom("start", "half", "after"));
const resumes = fc.array(
  fc.record({
    which: fc.nat(3),
    die: fc.option(death),
    answer: fc.constantFrom("Go on", "Restore"),
    twice: fc.boolean(),
    turn: fc.boolean(),
    fix: fc.boolean(),
  }),
  { maxLength: 4 },
);

function named(shapes: Shape[]): Shape[] {
  let count = 0;
  const name = (shape: Shape, isBeside = false): Shape => {
    if (shape.t === "chain")
      return { ...shape, shapes: shape.shapes.map((each) => name(each, true)) };
    if (shape.t === "beside")
      return { ...shape, shapes: shape.shapes.map((each) => name(each, true)) };
    // Without a cause, a step beside it that started later keeps the failure for good. The help says so.
    if (shape.t === "wrapped")
      return { ...shape, step: name(shape.step), cause: isBeside };
    const id = `n${++count}`;
    return shape.t === "step" && shape.inside
      ? { ...shape, id, inside: name(shape.inside) }
      : { ...shape, id };
  };
  return shapes.map((shape) => name(shape));
}

/** One graph that is killed, then resumed as the input says, and at last to its end. */
class Trial {
  private readonly project: Project;
  private readonly ids: string[];
  private readonly agents: Set<string>;
  /** Requests that go on with a conversation. */
  private readonly turns: Set<string>;
  private readonly caught: Set<string>;
  /** Whether steps after an unkept result, or after another way, may run again. */
  private readonly keepsAll: boolean;
  private readonly runs = new Map<
    string,
    { run: string; from?: string; restored: boolean }
  >();
  private finished = false;

  constructor(shapes: Shape[]) {
    this.project = new Project(named(shapes));
    const { parts } = this.project;
    this.ids = parts.flatMap(ownIds);
    const idsOf = (t: Shape["t"]) =>
      new Set(
        parts.flatMap((part) =>
          part.t === t && "id" in part ? [part.id] : [],
        ),
      );
    this.turns = new Set(
      [...idsOf("conversation")].flatMap((id) => turnsOf(id).slice(1)),
    );
    this.agents = new Set([
      ...idsOf("agent"),
      ...[...idsOf("conversation")].flatMap(turnsOf),
    ]);
    this.caught = idsOf("caught");
    this.keepsAll = !parts.some(
      (part) => part.t === "step" && part.value >= FIRST_UNKEPT,
    );
  }

  async go(first: Death, resumes: Resume[]) {
    const { project } = this;
    try {
      const ran = await project.dynast(["run", "x"], {
        die: this.placeOf(first),
      });
      this.note(ran, []);
      if (ran.code === 0) this.end(ran);
      for (const each of resumes) await this.resume(each);
      await this.finish();
      for (const which of [0, 1, 2]) await this.resume({ ...PLAIN, which });
    } catch (error) {
      project.fail(error);
    } finally {
      project.remove();
    }
  }

  private async finish() {
    if (this.finished) return;
    this.project.make("fixed");
    // Beside other steps, a failure can be given once more before the graph's error leads back to it.
    const { parts } = this.project;
    const failing = parts.filter((part) => part.t === "step" && part.fails);
    const tries = parts.some(({ t }) => t === "beside")
      ? failing.length + 1
      : 1;
    let ran: Ran | undefined;
    for (let at = 0; at < tries && !this.finished; at++)
      ran = await this.resume(PLAIN);
    if (!this.finished)
      throw new Broken(
        "a failure whose cause is gone does not stop a resume",
        ran?.text.trim().split("\n").at(-1) ?? "",
      );
  }

  private async resume(how: Resume): Promise<Ran | undefined> {
    const { project } = this;
    if (how.fix) project.make("fixed");
    if (how.turn && project.parts.some(({ t }) => t === "calls"))
      project.make("turned");
    const sessions = project.sessions();
    const [oldest = ""] = sessions;
    const target = how.which > 0 ? sessions[how.which - 1] : undefined;
    const twice = how.twice && project.is("fixed");
    for (let tries = 0; ; tries++) {
      const left = project.background();
      const both = await Promise.all([
        project.dynast(target ? ["resume", target] : ["resume"], {
          die: how.die && !how.twice ? this.placeOf(how.die) : undefined,
          answer: how.answer,
        }),
        ...(twice
          ? [project.dynast(["resume", oldest], { answer: how.answer })]
          : []),
      ]);
      const went = both.filter(({ started }) => started.length > 0);
      if (went.length > 1)
        throw new Broken(
          "of two resumes at once, one goes on",
          "both ran steps",
        );
      const still = project.background().filter((pid) => left.includes(pid));
      if (went.length > 0 && still.length > 0)
        throw new Broken(
          "nothing goes on beside a process that was left",
          "a step ran",
        );
      if (this.finished) return this.checkRefused(both);
      const ran = went[0] ?? both.find(({ code }) => code === 0) ?? both[0]!;
      if (went.length === 0 && /still run|still goes on/.test(ran.text)) {
        if (tries > 25)
          throw new Broken(
            "a resume does not break",
            "refused for more than 5 seconds",
          );
        await Bun.sleep(200);
        continue;
      }
      const from = ran === both[1] ? oldest : (target ?? sessions.at(-1) ?? "");
      this.check(ran, from);
      this.note(ran, sessions, from);
      if (ran.code === 0) this.end(ran);
      return ran;
    }
  }

  private checkRefused(rans: Ran[]): undefined {
    const rule = "a finished run is not resumed or recommended";
    if (rans.some(({ started }) => started.length > 0))
      throw new Broken(rule, "resumed");
    if (rans.some(({ text }) => /dynast resume 20\d\d-/.test(text)))
      throw new Broken(rule, "recommended");
  }

  private end(ran: Ran) {
    this.finished = true;
    const line = new Set(this.lineOf(this.project.sessions().at(-1)));
    // Restore in a resume that this one did not go on from took files away, and "Go on" accepts that.
    const files = [...this.runs].every(
      ([session, { restored }]) => !restored || line.has(session),
    );
    this.project.checkEnd(ran.run, files);
  }

  private check(ran: Ran, from: string) {
    const line = this.lineOf(from).map((session) => this.runs.get(session)!);
    const runs = new Set(line.map(({ run }) => run));
    const marks = this.project.left().filter(({ run }) => runs.has(run));
    const has = (what: string, id: string) =>
      marks.some((mark) => mark.what === what && mark.id === id);
    const keepable = this.project.keepable();
    for (const mark of ran.started) {
      const { id } = mark;
      const wentOn = !this.caught.has(id) || has("start", after(id));
      if (has("got", id)) {
        if (
          this.keepsAll &&
          !this.project.is("turned") &&
          keepable.has(id) &&
          wentOn
        )
          throw new Broken("a finished step does not run twice", id);
        continue;
      }
      const told = marks.findLast(
        (each) => each.what === "start" && each.id === id,
      );
      if (this.turns.has(id) && !told && mark.how !== "resumed") {
        if (!restored(ran) && !line.some((each) => each.restored))
          throw new Broken(
            "an agent goes on with its conversation, but not after Restore",
            `${id} did not follow in it`,
          );
      }
      if (!this.agents.has(id) || !told) continue;
      const tookAway =
        restored(ran) ||
        line.some(
          (each) => each.restored && Number(each.run) > Number(told.run),
        );
      const wentOnWithIt =
        mark.how === "resumed" && mark.session === told.session;
      if (wentOnWithIt === tookAway)
        throw new Broken(
          "an agent goes on with its conversation, but not after Restore",
          tookAway ? "went on after Restore" : "began again",
        );
    }
  }

  private note(ran: Ran, before: string[], from?: string) {
    for (const session of this.project.sessions())
      if (!before.includes(session) && !this.runs.has(session))
        this.runs.set(session, { run: ran.run, from, restored: restored(ran) });
  }

  private lineOf(session: string | undefined): string[] {
    const line = [];
    for (let at = session; at; at = this.runs.get(at)?.from) line.push(at);
    return line;
  }

  private placeOf([at, when]: Death): string {
    return `${this.ids[at % this.ids.length]}:${when}`;
  }
}

const PLAIN: Resume = {
  which: 0,
  die: null,
  answer: "Go on",
  twice: false,
  turn: false,
  fix: false,
};

function restored({ text }: Ran): boolean {
  return text.includes("kept in Git as tree");
}

export function replay([shapes, first, resumes]: Input): Promise<void> {
  return new Trial(shapes).go(first, resumes);
}

/** Each rule is reported once, with the smallest input that was found to break it. */
export async function kill(
  seconds: number,
  seed: number,
  report: (failure: string) => void,
): Promise<number> {
  const until = Date.now() + seconds * 1000;
  const known = new Set<string>();
  let trials = 0;
  const search = async (seed: number) => {
    let least: { error: Broken; input: Input } | undefined;
    const property = fc.asyncProperty(
      shapes,
      death,
      resumes,
      async (...input: Input) => {
        if (Date.now() > until + (least ? 20_000 : 0)) return;
        trials++;
        try {
          await replay(input);
        } catch (error) {
          if (!(error instanceof Broken)) throw error;
          if (least ? error.rule !== least.error.rule : known.has(error.rule))
            return;
          known.add(error.rule);
          least = { error, input };
          throw error;
        }
      },
    );
    try {
      await fc.assert(property, { seed, numRuns: 25 });
    } catch (error) {
      if (!least) throw error;
      report(
        `${least.error.message}\n  bun run break replay '${JSON.stringify(least.input)}'`,
      );
    }
  };
  const lanes = [0, 1, 2, 3, 4, 5].map(async (lane) => {
    for (let at = seed + lane * 1000; Date.now() < until; at++)
      await search(at);
  });
  await Promise.all(lanes);
  return trials;
}
