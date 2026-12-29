import { logEvent } from "./log.ts";
import { currentStep } from "./step.ts";
import { formatDuration, oneLine, paint } from "./style.ts";
import { showProgress } from "./terminal.ts";

const DEFAULT_SECONDS = 300;

type Watch = { alive(): void; stop(): void };

const watching = new Set<Watch>();
let limit: number | undefined;
let waiting = 0;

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
      timer = waiting > 0 ? undefined : setTimeout(start, after).unref();
    },
    stop() {
      end();
      clearTimeout(timer);
      watching.delete(watch);
    },
  };
  watching.add(watch);
  watch.alive();
  return watch;
}

/** Holds every clock while a question waits for a person or stands in line. Returns the release. */
export function holdForPerson(): () => void {
  waiting++;
  for (const watch of watching) watch.alive();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    waiting--;
    if (waiting === 0) for (const watch of watching) watch.alive();
  };
}

/** Ends the silences that are open, because Dynast exits. */
export function endSilences(): void {
  for (const watch of watching) watch.stop();
}
