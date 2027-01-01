let noteStart: ((pid: number) => void) | undefined;

export function onProcessStart(listener: (pid: number) => void): void {
  noteStart = listener;
}

export function noteProcessStart(pid: number): void {
  noteStart?.(pid);
}
