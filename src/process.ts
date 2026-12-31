import { stepOutput } from "./progress.ts";
import { watchSilence } from "./silence.ts";
import {
  processTable,
  runningIn,
  type Started,
  stillRunning,
} from "./survivors.ts";
import { showProgress } from "./terminal.ts";

/** How long a stopped process may take to end by itself, before it is killed. */
const GRACE_MS = 2000;
const GIVE_UP_MS = 10_000;
const LOOK_MS = 1000;

const running = new Set<number>();
const families = new Set<Family>();
let looking: ReturnType<typeof setInterval> | undefined;
let noteStart: ((pid: number) => void) | undefined;

export function onProcessStart(listener: (pid: number) => void): void {
  noteStart = listener;
}

/**
 * A process that a signal may stop, and all that came of it. What was seen once stays known, as a
 * process whose parent has ended is no longer below the others.
 */
export class Family {
  private readonly known = new Map<number, Started>();
  private stopping = false;

  constructor(private readonly root: number) {
    this.known.set(root, { pid: root, started: Date.now(), group: true });
    families.add(this);
    looking ??= setInterval(lookAtFamilies, LOOK_MS).unref();
  }

  /** Ends when no process of it is left. */
  async stop(): Promise<void> {
    this.stopping = true;
    const start = performance.now();
    const told = new Set<number>();
    while (true) {
      const table = await processTable();
      const took = performance.now() - start;
      const signal = took < GRACE_MS ? "SIGTERM" : "SIGKILL";
      if (table === undefined) {
        send(-this.root, "SIGKILL");
        send(this.root, "SIGKILL");
        break;
      }
      const left = this.look(table);
      if (left.length === 0) break;
      if (took > GRACE_MS + GIVE_UP_MS) {
        showProgress(`Cannot stop process ${left.join(", ")}\n`);
        break;
      }
      for (const pid of left) {
        if (signal === "SIGTERM" && told.has(pid)) continue;
        told.add(pid);
        send(pid, signal);
      }
      await Bun.sleep(50);
    }
    this.forget();
  }

  look(table: Parameters<typeof runningIn>[0]): number[] {
    const found = runningIn(table, [...this.known.values()]);
    for (const { pid, pgid, started } of found)
      if (!this.known.has(pid))
        this.known.set(pid, {
          pid,
          started,
          ...(pid === pgid && { group: true }),
        });
    return found.map(({ pid }) => pid);
  }

  killIfStopping(): void {
    if (!this.stopping) return;
    for (const { pid } of stillRunning([...this.known.values()]))
      send(pid, "SIGKILL");
  }

  forget(): void {
    families.delete(this);
    if (families.size > 0) return;
    clearInterval(looking);
    looking = undefined;
  }
}

function lookAtFamilies(): void {
  processTable()
    .then((table) => {
      if (table) for (const family of families) family.look(table);
    })
    .catch(() => {});
}

function send(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // It ended since the look at it, or the next look finds it again.
  }
}

export async function streamAndCollect(
  command: string[],
  look: "plain" | "dim" = "plain",
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
  signal?: AbortSignal,
) {
  const output = stepOutput();
  const child = Bun.spawn(command, {
    ...options,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  running.add(child.pid);
  noteStart?.(child.pid);
  const silence = watchSilence();
  const family = signal && new Family(child.pid);
  const stopped = Promise.withResolvers<void>();
  const stop = () => stopped.resolve(family?.stop());
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  let ended = false;
  try {
    let all = "";
    let stdout = "";
    const collect = async (
      stream: ReadableStream<Uint8Array>,
      keep?: (text: string) => void,
    ) => {
      const decoder = new TextDecoder();
      const add = (text: string) => {
        if (!text || ended) return;
        keep?.(text);
        all += text;
        silence.alive();
        output.command(text, look);
      };
      for await (const chunk of stream)
        add(decoder.decode(chunk, { stream: true }));
      add(decoder.decode());
    };
    const done = Promise.all([
      child.exited.then((code) => code === 0),
      collect(child.stdout, (text) => {
        stdout += text;
      }),
      collect(child.stderr),
    ]).then(([ok]) => ok);
    const ok = await Promise.race([
      done,
      // A process that got away may still hold the output open.
      stopped.promise
        .then(() => Promise.race([done, Bun.sleep(500)]))
        .then(() => false),
    ]);
    ended = true;
    if (all && !all.endsWith("\n")) output.command("\n", "plain");
    if (signal?.aborted) await stopped.promise;
    return {
      ok: ok && !signal?.aborted,
      stdout: stdout.replace(/\n+$/, ""),
      all,
      stopped: signal?.aborted ?? false,
    };
  } finally {
    ended = true;
    signal?.removeEventListener("abort", stop);
    family?.forget();
    silence.stop();
    running.delete(child.pid);
  }
}

export function trackProcessTree(pid: number): () => void {
  running.add(pid);
  noteStart?.(pid);
  return function killTree() {
    killTrees([pid]);
    running.delete(pid);
  };
}

export function killAllTrees(): void {
  for (const family of families) family.killIfStopping();
  if (running.size > 0) killTrees(running);
}

function killTrees(roots: Iterable<number>): void {
  const children = new Map<number, number[]>();
  const table = Bun.spawnSync([
    "ps",
    "-A",
    "-o",
    "pid=,ppid=",
  ]).stdout.toString();
  for (const line of table.trim().split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid && parent)
      children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  // macOS answers EPERM, not ESRCH, for a group whose members have all exited
  // but are not yet reaped. A group has nothing to report once its leader
  // was signalled, so only a lone process is reported on EPERM.
  const signal = (pid: number) => {
    try {
      process.kill(pid, "SIGTERM");
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ESRCH" && !(pid < 0 && code === "EPERM"))
        showProgress(`Cannot stop process ${pid}: ${code}
`);
    }
  };
  const visit = (pid: number) => {
    signal(pid);
    children.get(pid)?.forEach(visit);
  };
  for (const pid of roots) {
    visit(pid);
    signal(-pid);
  }
}
