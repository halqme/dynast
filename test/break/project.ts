import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { all, expected, FIRST_UNKEPT, ownIds, type Shape } from "./shape.ts";

/** Another version to try, such as one with faults that these trials should find. */
const DYNAST = process.env.DYNAST_DIR ?? join(import.meta.dir, "../..");

/** What `dynast help resume` promises. */
export type Rule =
  | "a finished step does not run twice"
  | "the end is as if nothing had been cut off"
  | "a failure whose cause is gone does not stop a resume"
  | "a finished run is not resumed or recommended"
  | "of two resumes at once, one goes on"
  | "nothing goes on beside a process that was left"
  | "an agent goes on with its conversation, but not after Restore"
  | "a resume does not break";

export class Broken extends Error {
  log = "";
  constructor(
    readonly rule: Rule,
    readonly how: string,
  ) {
    super(`${rule}: ${how}`);
  }
}

export type Mark = {
  run: string;
  what: "start" | "got";
  id: string;
  how?: string;
  session?: string;
};
export type Ran = {
  run: string;
  text: string;
  code: number | null;
  started: Mark[];
};

const root = realpathSync(mkdtempSync(join(tmpdir(), "dynast-break-")));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };

const template = join(root, "template");
mkdirSync(template);
cpSync(join(import.meta.dir, "graph.ts"), join(template, "dynast.config.ts"));
cpSync(join(import.meta.dir, "shape.ts"), join(template, "shape.ts"));
for (const args of [
  ["init", "-q"],
  ["add", "-A"],
  ["commit", "-qm", "start"],
])
  Bun.spawnSync(
    ["git", "-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
    { cwd: template, env: gitEnv },
  );

let projects = 0;

export class Project {
  private readonly dir = join(root, String(++projects));
  readonly folder = join(this.dir, "project");
  readonly marks = join(this.dir, "marks");
  readonly parts: Shape[];
  private runs = 0;
  private log = "";

  constructor(private readonly shapes: Shape[]) {
    cpSync(template, this.folder, { recursive: true });
    mkdirSync(this.marks);
    writeFileSync(join(this.marks, "shapes.json"), JSON.stringify(shapes));
    this.parts = shapes.flatMap(all);
  }

  get sessionsFolder(): string {
    return join(this.dir, "state", "dynast", this.folder);
  }

  /** The sessions that ran a graph, oldest first. */
  sessions(): string[] {
    if (!existsSync(this.sessionsFolder)) return [];
    return readdirSync(this.sessionsFolder)
      .filter((session) =>
        this.read(this.recordOf(session)).includes('"type":"graph"'),
      )
      .sort();
  }

  recordOf(session: string): string {
    return join(this.sessionsFolder, session, "results.jsonl");
  }

  left(): Mark[] {
    return this.read(join(this.marks, "marks"))
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [run = "", what, id = "", how, session] = line.split(" ");
        return { run, what: what as Mark["what"], id, how, session };
      });
  }

  /** The background processes that still run. */
  background(): number[] {
    return this.read(join(this.marks, "background"))
      .split("\n")
      .filter(Boolean)
      .map(Number)
      .filter((pid) => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      });
  }

  is(state: "fixed" | "turned"): boolean {
    return existsSync(join(this.marks, state));
  }

  make(state: "fixed" | "turned"): void {
    writeFileSync(join(this.marks, state), "");
  }

  async dynast(
    args: string[],
    { die = "", answer = "Go on" } = {},
  ): Promise<Ran> {
    const run = String(++this.runs);
    const child = Bun.spawn(
      [process.execPath, join(DYNAST, "src/main.ts"), ...args],
      {
        cwd: this.folder,
        stdin: new Blob([`${answer}\n`]),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...gitEnv,
          MARKS: this.marks,
          RUN: run,
          DIE: die,
          XDG_STATE_HOME: join(this.dir, "state"),
          DYNAST_AGENT: `${process.execPath} ${join(import.meta.dir, "agent.ts")}`,
        },
      },
    );
    const limit = setTimeout(() => child.kill("SIGKILL"), 20_000);
    let text = "";
    const collect = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) text += decoder.decode(chunk);
    };
    const output = Promise.all([collect(child.stdout), collect(child.stderr)]);
    await child.exited;
    clearTimeout(limit);
    // A process that was left can hold the pipes open.
    await Promise.race([output, Bun.sleep(150)]);
    this.log += `$ dynast ${args.join(" ")}   (dies at ${die || "no point"}, answers ${answer})\n${text}exit ${child.exitCode ?? child.signalCode}\n\n`;
    const fault =
      /Cannot stop process|\b(Type|Syntax|Reference)Error|Unexpected/.exec(
        text,
      );
    if (fault)
      throw new Broken("a resume does not break", `printed ${fault[0]}`);
    if (child.signalCode === "SIGKILL" && !die)
      throw new Broken("a resume does not break", "hung for 20 seconds");
    const started = this.left().filter(
      (mark) => mark.run === run && mark.what === "start",
    );
    return { run, text, code: child.exitCode, started };
  }

  /** The names of steps whose results a record can keep. */
  keepable(): Set<string> {
    return new Set(
      this.parts
        .filter((part) => part.t !== "step" || part.value < FIRST_UNKEPT)
        .flatMap(ownIds),
    );
  }

  checkEnd(run: string, filesToo = true): void {
    const turned = this.is("turned");
    const want = this.shapes
      .map((shape) => expected(shape, turned))
      .join(" | ");
    const have = this.read(join(this.marks, `result-${run}`));
    const rule = "the end is as if nothing had been cut off";
    if (have !== want)
      throw new Broken(rule, `gave ${have} instead of ${want}`);
    if (!filesToo) return;
    for (const part of this.parts) {
      if (part.t === "background") continue;
      for (const id of ownIds(part)) {
        const text = this.read(join(this.folder, `${id}.txt`));
        const right =
          part.t === "caught" && id === part.id ? "half" : `full ${id}`;
        if (text !== right)
          throw new Broken(rule, `a file held "${text}" instead of "${right}"`);
      }
    }
  }

  /** Throws the broken rule with what Dynast printed. */
  fail(error: unknown): never {
    if (error instanceof Broken) error.log = this.log;
    throw error;
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  private read(file: string): string {
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }
}
