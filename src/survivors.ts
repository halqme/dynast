/**
 * A process is known by its ID and the time it started, because once it ends, another program
 * can get the same ID.
 */
export type Started = { pid: number; started: number; group?: true };

export type Running = Started & {
  parent: number;
  pgid: number;
  command: string;
};

/** `ps` gives the time since a start in whole seconds, and the clocks are read apart. */
const SAME_START_MS = 2500;

export function stillRunning(recorded: readonly Started[]): Running[] {
  const { stdout, success } = Bun.spawnSync(PS, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  return success
    ? runningIn(readTable(stdout.toString(), Date.now()), recorded)
    : [];
}

/** The processes that run now, or undefined when `ps` fails. */
export async function processTable(): Promise<Running[] | undefined> {
  const child = Bun.spawn(PS, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [text, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  return code === 0 ? readTable(text, Date.now()) : undefined;
}

/** The recorded processes that are in the table, with the members of their groups and all below. */
export function runningIn(
  table: readonly Running[],
  recorded: readonly Started[],
): Running[] {
  const byPid = new Map(table.map((row) => [row.pid, row]));
  const found = new Map<number, Running>();
  for (const { pid, started, group } of recorded) {
    const row = byPid.get(pid);
    const same = row && Math.abs(row.started - started) < SAME_START_MS;
    if (same) found.set(pid, row);
    // While a group has a member, no process gets its ID. So a process with that ID that started
    // at another time means the group ended, and one of that ID now is another program's.
    if (!group || (row && !same)) continue;
    for (const member of table)
      if (member.pgid === pid && member.started > started - SAME_START_MS)
        found.set(member.pid, member);
  }
  for (const row of descendants(table, [...found.keys()]))
    found.set(row.pid, row);
  return [...found.values()];
}

export async function descendantsSince(
  root: number,
  since: number,
): Promise<Started[]> {
  const table = await processTable();
  if (table === undefined) return [];
  const now = Date.now();
  return descendants(table, [root])
    .filter(({ started }) => started >= since && started <= now - 2000)
    .map(({ pid, started }) => ({ pid, started }));
}

const PS = ["ps", "-A", "-o", "pid=,ppid=,pgid=,stat=,etime=,command="];

function readTable(text: string, now: number): Running[] {
  const rows: Running[] = [];
  for (const line of text.split("\n")) {
    const [, pid, parent, pgid, state, elapsed, command = ""] =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s?(.*)$/.exec(line) ?? [];
    const seconds = elapsed === undefined ? undefined : readElapsed(elapsed);
    // A zombie has ended, and only waits for its parent to look.
    if (seconds === undefined || state?.startsWith("Z")) continue;
    rows.push({
      pid: Number(pid),
      parent: Number(parent),
      pgid: Number(pgid),
      started: now - seconds * 1000,
      command: command.trim(),
    });
  }
  return rows;
}

function readElapsed(text: string): number | undefined {
  const [, days = "0", hours = "0", minutes, seconds] =
    /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text) ?? [];
  if (minutes === undefined || seconds === undefined) return undefined;
  return (
    ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 +
    Number(seconds)
  );
}

function descendants(table: readonly Running[], roots: number[]): Running[] {
  const children = new Map<number, Running[]>();
  for (const row of table)
    children.set(row.parent, [...(children.get(row.parent) ?? []), row]);
  const found: Running[] = [];
  const seen = new Set(roots);
  const visit = (pid: number) => {
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child);
      visit(child.pid);
    }
  };
  roots.forEach(visit);
  return found;
}
