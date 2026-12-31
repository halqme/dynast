/**
 * The dynast.config.ts of the throwaway projects. Each step leaves marks in a file outside the
 * project, so that the trials need not believe what Dynast says about which steps ran.
 */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { agent, conversation, graph, sh, step } from "dynast";
import {
  after,
  calledWith,
  type Shape,
  show,
  turnsOf,
  valueOf,
} from "./shape.ts";

const { MARKS = "", RUN = "", DIE = "" } = process.env;

function mark(what: "start" | "got", id: string) {
  appendFileSync(`${MARKS}/marks`, `${RUN} ${what} ${id}\n`);
}

function dieAt(id: string, when: string) {
  if (DIE === `${id}:${when}`) process.kill(process.pid, "SIGKILL");
}

function got(id: string) {
  mark("got", id);
  dieAt(id, "after");
}

async function work(id: string, fails: () => boolean, inside?: Shape) {
  mark("start", id);
  dieAt(id, "start");
  writeFileSync(`${id}.txt`, "half");
  dieAt(id, "half");
  if (inside) await run(inside);
  await Bun.sleep(15);
  if (fails()) throw new Error(`no network for ${id}`);
  writeFileSync(`${id}.txt`, `full ${id}`);
}

const never = () => false;
const called = graph("called", (id: string) =>
  step("look", async () => {
    await work(id, never);
    return id;
  }),
);

async function run(shape: Shape): Promise<string> {
  switch (shape.t) {
    case "step": {
      const { id, value, fails, inside } = shape;
      const result = await step(id, async () => {
        await work(id, () => !!fails && !existsSync(`${MARKS}/fixed`), inside);
        return valueOf(value);
      });
      got(id);
      return show(result);
    }
    case "caught": {
      const { id } = shape;
      let caught = "";
      try {
        await step(id, () => work(id, () => true));
      } catch (error) {
        const { constructor, message } = error as Error;
        caught = `${constructor.name}/${message}`;
        got(id);
      }
      await step(after(id), () => work(after(id), never));
      got(after(id));
      return caught;
    }
    case "wrapped":
      try {
        return await run(shape.step);
      } catch (error) {
        const message = `It failed: ${(error as Error).message}`;
        throw new Error(message, shape.cause ? { cause: error } : {});
      }
    case "beside": {
      const running = shape.shapes.map(run);
      if (shape.waits) await Promise.allSettled(running);
      return `[${(await Promise.all(running)).join(" ; ")}]`;
    }
    case "chain": {
      const results = [];
      for (const each of shape.shapes) results.push(await run(each));
      return `[${results.join(" ; ")}]`;
    }
    case "background":
      await sh(
        `sleep 1.3 >/dev/null 2>&1 & echo $! >> '${MARKS}/background'; echo ${shape.id}`,
      );
      got(shape.id);
      return "started";
    case "calls": {
      const ids = calledWith(shape.id, existsSync(`${MARKS}/turned`));
      for (const id of ids) {
        const answer = await called(id);
        if (answer !== id) return `${answer} for ${id}`;
        got(id);
      }
      return ids.join();
    }
    case "conversation": {
      const talk = conversation();
      const answers = [];
      const before: string[] = [];
      for (const id of turnsOf(shape.id)) {
        answers.push(
          await talk.agent(id, `You know {${before.join()}}. Work on <${id}>`),
        );
        got(id);
        before.push(id);
      }
      return answers.join();
    }
    case "agent": {
      const answer = await agent(shape.id, `Work on <${shape.id}>`);
      got(shape.id);
      return answer;
    }
  }
}

export default async function main(_: string) {
  const shapes: Shape[] = JSON.parse(
    readFileSync(`${MARKS}/shapes.json`, "utf8"),
  );
  const results = [];
  for (const shape of shapes) results.push(await run(shape));
  writeFileSync(`${MARKS}/result-${RUN}`, results.join(" | "));
  return "finished";
}
