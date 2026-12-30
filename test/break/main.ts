/**
 * Tries to break `dynast resume`, without a model: `bun run break [seconds] [seed]`.
 * It is not a part of `bun test`, because it tries other cases each time.
 */
import { cut } from "./cut.ts";
import { type Input, kill, replay } from "./kill.ts";
import { Broken } from "./project.ts";

const [first = "60", second] = process.argv.slice(2);
let failures = 0;
const report = (failure: string) => {
  failures++;
  console.log(`✗ ${failure}`);
};

if (first === "replay") {
  try {
    await replay(JSON.parse(second ?? "") as Input);
    console.log("✓ No rule was broken");
  } catch (error) {
    if (!(error instanceof Broken)) throw error;
    report(`${error.message}\n\n${error.log}`);
  }
} else {
  const seed = Number(second ?? Date.now() % 1_000_000);
  const cuts = await cut(report);
  console.log(`Cut the records of runs at ${cuts} places`);
  const trials = await kill(Number(first), seed, report);
  console.log(`Killed and resumed ${trials} random graphs, from seed ${seed}`);
}
process.exit(failures > 0 ? 1 : 0);
