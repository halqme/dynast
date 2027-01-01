export type Watch = { alive(): void; stop(): void };

const watching = new Set<Watch>();
let waiting = 0;

export function addWatch(watch: Watch): void {
  watching.add(watch);
}

export function removeWatch(watch: Watch): void {
  watching.delete(watch);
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

export function isWaitingForPerson(): boolean {
  return waiting > 0;
}

/** Ends the silences that are open, because Dynast exits. */
export function endSilences(): void {
  for (const watch of watching) watch.stop();
}
