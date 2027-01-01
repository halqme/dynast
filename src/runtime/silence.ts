import { logEvent } from "./log.ts";
import { currentStep } from "../graph/step.ts";
import { formatDuration, oneLine, paint } from "../terminal/style.ts";
import { showProgress } from "../terminal/terminal.ts";
import {
  addWatch,
  isWaitingForPerson,
  removeWatch,
  type Watch,
} from "./silence-control.ts";

const DEFAULT_SECONDS = 300;

let limit: number | undefined;

/** DYNAST_SILENT_AFTER in milliseconds, 0 when it is off. Throws when it is not a number of 0 or more. */
export function silentAfter(): number {
  if (limit !== undefined) return limit;
  const given = process.env.DYNAST_SILENT_AFTER?.trim();
  const seconds = given ? Number(given) : DEFAULT_SECONDS;
  if (!Number.isFinite(seconds) || seconds < 0)
    throw new Error(
      `DYNAST_SILENT_AFTER takes a number of seconds, 0 or more, and 0 turns it off. It is "${given}"`,
    );
  limit = seconds * 1000;
  return limit;
}

/**
 * Reports when the running step gives no sign of life for a while, and again after each new sign.
 * Call `alive` on every sign, and `stop` when the step ends.
 */
export function watchSilence(): Watch {
  const step = currentStep();
  const after = silentAfter();
  if (!step || after === 0) return { alive() {}, stop() {} };
  let since = performance.now();
  let silent = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    silent = true;
    logEvent({ event: "silence start", step: step.id });
    const time = formatDuration(after);
    const name = oneLine(step.name, 28 + time.length);
    showProgress(
      `${paint("yellow", `No sign of life from “${name}” for ${time}`)}\n`,
    );
  };
  const end = () => {
    if (!silent) return;
    silent = false;
    logEvent({
      event: "silence end",
      step: step.id,
      ms: Math.round(performance.now() - since),
    });
  };
  const watch: Watch = {
    alive() {
      end();
      since = performance.now();
      clearTimeout(timer);
      timer = isWaitingForPerson()
        ? undefined
        : setTimeout(start, after).unref();
    },
    stop() {
      end();
      clearTimeout(timer);
      removeWatch(watch);
    },
  };
  addWatch(watch);
  watch.alive();
  return watch;
}
