import { stepOutput } from "./progress.ts";
import { watchSilence } from "./silence.ts";
import { showProgress } from "./terminal.ts";

const running = new Set<number>();
let noteStart: ((pid: number) => void) | undefined;

export function onProcessStart(listener: (pid: number) => void): void {
  noteStart = listener;
}

export async function streamAndCollect(
  command: string[],
  look: "plain" | "dim" = "plain",
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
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
  try {
    let all = "";
    const collect = async (stream: ReadableStream<Uint8Array>) => {
      let own = "";
      const decoder = new TextDecoder();
      const add = (text: string) => {
        own += text;
        all += text;
        if (!text) return;
        silence.alive();
        output.command(text, look);
      };
      for await (const chunk of stream)
        add(decoder.decode(chunk, { stream: true }));
      add(decoder.decode());
      return own;
    };
    const [stdout, , code] = await Promise.all([
      collect(child.stdout),
      collect(child.stderr),
      child.exited,
    ]);
    if (all && !all.endsWith("\n")) output.command("\n", "plain");
    return { ok: code === 0, code, stdout: stdout.replace(/\n+$/, ""), all };
  } finally {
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
