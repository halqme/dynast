import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PermissionOption } from "@agentclientprotocol/sdk";
import {
  isKeyRelease,
  matchesKey,
  ProcessTerminal,
  TuiMainScreen,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Session, SessionEvents } from "./acp.ts";
import { isSendKey, writingBox } from "./composer.ts";
import { formatDuration, paint } from "./style.ts";
import { showStatus } from "./terminal.ts";

export type ChatTarget = {
  label: string;
  steps: () => Promise<readonly string[]>;
};

export type ChatOptions = {
  agentName: string;
  open: (events: SessionEvents) => Promise<Session>;
  usual?: ChatTarget;
  others: readonly ChatTarget[];
  hasGraphs: boolean;
};

export type Handover = { request: string; target?: ChatTarget };

type Entry = {
  kind: "you" | "agent" | "tool" | "note" | "error" | "request";
  text: string;
  drawn?: { text: string; width: number; lines: string[] };
};

type Choice = { label: string; about: string; choose: () => void };

const QUIT_WINDOW_MS = 2000;
const PICKER_ROWS = 6;
const RULES = `You are talking with a person who is settling what to build before any work starts, such as the requirements or a design. Read files and look around freely. Do not change files or run commands that change anything unless the person asks for it. Dynast asks them before each change. Answer in the language of their message.

`;
const SUMMARY = `Write what this conversation settled as one request for an agent that will do the work. That agent has not seen this conversation, so include everything it needs: the goal, what was decided, and what is still open. Write it in the language of the conversation. Do not change any file. Answer with only the request.`;

export function chat(options: ChatOptions): Promise<Handover | undefined> {
  const { agentName, usual, others, hasGraphs } = options;
  const tui = new TuiMainScreen(new ProcessTerminal());
  const editor = writingBox(tui);
  const editorCommand = process.env.VISUAL || process.env.EDITOR || "vi";
  const editorName = basename(editorCommand.trim().split(/\s+/)[0] ?? "vi");
  const done = Promise.withResolvers<Handover | undefined>();

  const entries: Entry[] = [];
  let phase:
    | "idle"
    | "answering"
    | "permission"
    | "handover"
    | "picking"
    | "editing"
    | "over" = "idle";
  let session: Session | undefined;
  let isBriefed = false;
  let hasTalked = false;
  let isStopping = false;
  let showsTurn = true;
  let lastAnswer: Entry | undefined;
  let started = 0;
  let working = "";
  let notice = "";
  let quitArmed: ReturnType<typeof setTimeout> | undefined;
  let choice = 0;
  let filter = "";
  let picked = 0;
  let request: string | undefined;
  let edited: string | undefined;
  let permission:
    | {
        title: string;
        options: { label: string; id: string }[];
        answer: (id: string | undefined) => void;
      }
    | undefined;
  let permissions: Promise<unknown> = Promise.resolve();
  const routes = new Map<ChatTarget, readonly string[]>();

  const draw = () => {
    if (phase !== "over") tui.requestRender();
  };
  const ticking = setInterval(() => {
    if (phase === "answering") draw();
  }, 100);
  const add = (kind: Entry["kind"], text: string) => {
    const entry: Entry = { kind, text };
    entries.push(entry);
    lastAnswer = undefined;
    draw();
    return entry;
  };
  const say = (text: string) => {
    notice = text;
    draw();
  };
  const waitForPerson = () => {
    phase = "idle";
    showStatus("blocked", "Write a message", "question");
    draw();
  };

  const events: SessionEvents = {
    prose(text) {
      if (!showsTurn) return;
      lastAnswer ??= add("agent", "");
      lastAnswer.text += text;
      working = "Answering";
      draw();
    },
    tool(_, title) {
      working = title;
      if (showsTurn) add("tool", title);
      else draw();
    },
    permission(title, offered, signal) {
      const answer = permissions.then(() =>
        askPermission(title, offered, signal),
      );
      permissions = answer.catch(() => {});
      return answer;
    },
  };

  function askPermission(
    title: string,
    offered: readonly PermissionOption[],
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (signal.aborted || isStopping) return Promise.resolve(undefined);
    const answered = Promise.withResolvers<string | undefined>();
    const answer = (id: string | undefined) => {
      signal.removeEventListener("abort", withdraw);
      permission = undefined;
      if (phase === "permission") phase = "answering";
      const label = shown.find((option) => option.id === id)?.label;
      add("tool", `${title} (${label ? label.toLowerCase() : "not allowed"})`);
      showStatus("working", working);
      answered.resolve(id);
    };
    const withdraw = () => answer(undefined);
    signal.addEventListener("abort", withdraw);
    const shown = rejectFirstChoices(offered);
    permission = { title, options: shown, answer };
    phase = "permission";
    choice = 0;
    showStatus("blocked", `Allow? ${title}`, "permission");
    draw();
    return answered.promise;
  }

  async function turn(
    message: string,
    doing: string,
    own?: Entry,
  ): Promise<string | undefined> {
    phase = "answering";
    isStopping = false;
    working = doing;
    started = performance.now();
    showStatus("working", doing);
    draw();
    try {
      if (!session) {
        working = `Starting ${agentName}`;
        draw();
        session = await options.open(events);
        isBriefed = false;
        working = doing;
      }
      if (isStopping) {
        add("note", "Stopped before the agent answered");
        return undefined;
      }
      const text = isBriefed ? message : `${RULES}${remembered(own)}${message}`;
      isBriefed = true;
      const { stopReason, answer } = await session.prompt(text);
      if (stopReason === "cancelled")
        add("note", "Stopped. What it said so far stays in the conversation");
      else if (stopReason !== "end_turn")
        add("error", `${agentName} stopped early: ${stopReason}`);
      return stopReason === "end_turn" ? answer : undefined;
    } catch (error) {
      session = undefined;
      add("error", error instanceof Error ? error.message : String(error));
      return undefined;
    } finally {
      lastAnswer = undefined;
      showsTurn = true;
    }
  }

  function remembered(own?: Entry): string {
    const said = entries
      .filter(
        (entry) =>
          entry !== own && (entry.kind === "you" || entry.kind === "agent"),
      )
      .map(
        (entry) =>
          `${entry.kind === "you" ? "Person" : "You"}: ${entry.text.trim()}`,
      );
    if (said.length === 0) return "";
    return `You were restarted. This is the conversation so far:\n\n${said.join("\n\n")}\n\nThe person now says:\n\n`;
  }

  async function send(message: string) {
    const own = add("you", message);
    editor.setText("");
    request = undefined;
    const answer = await turn(message, "Thinking", own);
    if (phase === "over") return;
    if (answer === undefined && !session) {
      editor.setText(message);
      notice = "Your message is back in the box. Meta+Enter to send it again";
    } else hasTalked = true;
    waitForPerson();
  }

  async function handOver() {
    if (request === undefined) {
      showsTurn = false;
      const keep = edited
        ? `\nThe person rewrote your last request as below. Keep what they wrote, and change only what the conversation changed since.\n\n${edited}`
        : "";
      const answer = await turn(
        SUMMARY + keep,
        "Writing the request from this chat",
      );
      if (phase === "over") return;
      if (!answer) {
        if (answer === "") add("error", `${agentName} wrote no request`);
        return waitForPerson();
      }
      request = answer;
      add("request", request);
    }
    phase = "handover";
    choice = 0;
    showStatus("blocked", "What next with this request?", "question");
    draw();
  }

  function handoverChoices(): Choice[] {
    const ways: Choice[] = [];
    if (usual)
      ways.push({
        label: `Run ${usual.label}`,
        about: route(usual),
        choose: () => leave({ request: request as string, target: usual }),
      });
    if (others.length > 0)
      ways.push({
        label: `Run ${usual ? "another" : "a"} graph (${others.length})`,
        about: "Type part of a name to find it",
        choose: () => {
          phase = "picking";
          filter = "";
          picked = 0;
        },
      });
    if (!hasGraphs)
      ways.push({
        label: "Ask an agent once",
        about: "A new agent gets the request, and does the work",
        choose: () => leave({ request: request as string }),
      });
    ways.push(
      {
        label: `Edit it in ${editorName}`,
        about: "Save and close it to come back here",
        choose: () => void editRequest(),
      },
      {
        label: "Keep talking",
        about: "Say what to change, then press Tab again",
        choose: waitForPerson,
      },
    );
    return ways;
  }

  function route(target: ChatTarget): string {
    const steps = routes.get(target);
    if (steps === undefined) {
      routes.set(target, []);
      target.steps().then(
        (found) => {
          routes.set(target, found);
          draw();
        },
        () => {},
      );
    }
    if (!steps?.length) return "Gets the request as its one argument";
    return ["here", ...steps].join(" → ");
  }

  function handTerminalToEditor() {
    tui.renderNow();
    tui.stop({ preserveScreen: true });
  }

  async function editRequest() {
    phase = "editing";
    const folder = mkdtempSync(join(tmpdir(), "dynast-"));
    const file = join(folder, "request.md");
    await Bun.write(file, `${request}\n`);
    handTerminalToEditor();
    try {
      const { exitCode } = Bun.spawnSync(
        ["sh", "-c", `${editorCommand} "$1"`, "sh", file],
        { stdio: ["inherit", "inherit", "inherit"] },
      );
      const text = exitCode === 0 ? (await Bun.file(file).text()).trim() : "";
      if (!text)
        notice = `Nothing came back from ${editorName}. The request is unchanged`;
      else if (text === request) notice = "The request is unchanged";
      else {
        request = text;
        edited = text;
        add("request", text);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
      phase = "handover";
      choice = 0;
      tui.start();
      // A frame dropped while stopped would keep requestRender from drawing again.
      tui.renderNow();
    }
  }

  const matching = () => {
    const wanted = filter.toLowerCase();
    return others.filter(({ label }) => label.toLowerCase().includes(wanted));
  };

  function stopTurn() {
    if (isStopping) return;
    isStopping = true;
    working = "Stopping";
    permission?.answer(undefined);
    session?.cancel();
  }

  const disarm = () => {
    clearTimeout(quitArmed);
    quitArmed = undefined;
  };

  function leave(handover?: Handover) {
    phase = "over";
    clearInterval(ticking);
    disarm();
    session?.close();
    tui.renderNow();
    tui.stop();
    const title = handover
      ? `${paint(["bold", "yellow"], `? Request for ${handover.target?.label ?? "an agent"}`)}\n`
      : "";
    // Stopping leaves the cursor a line below the empty one. Go back, so that one empty line stays.
    process.stdout.write(`\r\x1b[1A\x1b[J${title}`);
    done.resolve(handover);
  }

  function press(data: string): boolean {
    if (phase === "editing" || phase === "over") return true;
    const quitKey = matchesKey(data, "ctrl+c")
      ? "Ctrl+C"
      : matchesKey(data, "ctrl+d") &&
          phase === "idle" &&
          editor.getText() === ""
        ? "Ctrl+D"
        : undefined;
    if (quitKey) {
      if (quitArmed) {
        leave();
        return true;
      }
      notice = `Press ${quitKey} again to leave. The conversation is not kept`;
      quitArmed = setTimeout(() => {
        disarm();
        say("");
      }, QUIT_WINDOW_MS);
      return true;
    }
    disarm();
    notice = "";
    if (matchesKey(data, "escape")) {
      if (phase === "picking") phase = "handover";
      else if (phase === "handover") waitForPerson();
      else if (phase === "answering" || phase === "permission") stopTurn();
      return true;
    }
    if (phase === "permission" && permission) {
      const count = permission.options.length;
      const number = Number(data);
      if (matchesKey(data, "up")) choice = (choice + count - 1) % count;
      else if (matchesKey(data, "down")) choice = (choice + 1) % count;
      else if (number >= 1 && number <= count) choice = number - 1;
      else if (matchesKey(data, "enter"))
        permission.answer(permission.options[choice]?.id);
      return true;
    }
    if (phase === "picking") {
      const found = matching();
      if (matchesKey(data, "up")) picked = Math.max(0, picked - 1);
      else if (matchesKey(data, "down"))
        picked = Math.max(0, Math.min(found.length - 1, picked + 1));
      else if (matchesKey(data, "enter")) {
        const target = found[picked];
        if (target) leave({ request: request as string, target });
      } else if (matchesKey(data, "backspace")) {
        filter = filter.slice(0, -1);
        picked = 0;
      } else if ([...data].length === 1 && !/\p{Cc}/u.test(data)) {
        filter += data;
        picked = 0;
      }
      return true;
    }
    if (phase === "handover") {
      const ways = handoverChoices();
      const number = Number(data);
      if (matchesKey(data, "up"))
        choice = (choice + ways.length - 1) % ways.length;
      else if (matchesKey(data, "down")) choice = (choice + 1) % ways.length;
      else if (number >= 1 && number <= ways.length) choice = number - 1;
      else if (matchesKey(data, "enter")) ways[choice]?.choose();
      return true;
    }
    if (matchesKey(data, "tab")) {
      if (phase === "answering")
        notice = "Wait for the answer, or press Esc to stop it";
      else if (!hasTalked) notice = "Nothing to hand over yet. Talk first";
      else void handOver();
      return true;
    }
    if (isSendKey(data)) {
      const message = editor.getExpandedText().trim();
      if (phase === "answering")
        notice = "Wait for the answer, or press Esc to stop it";
      else if (message) void send(message);
      return true;
    }
    return false;
  }

  tui.addInputListener((data) => {
    if (isKeyRelease(data)) return undefined;
    if (!press(data)) return undefined;
    draw();
    return { consume: true };
  });

  const block = (entry: Entry, width: number): string[] => {
    if (entry.kind === "you")
      return wrapTextWithAnsi(entry.text, width - 2).map(
        (line, i) =>
          `${i === 0 ? paint("cyan", "❯") : " "} ${paint("bold", line)}`,
      );
    if (entry.kind === "tool")
      return [truncateToWidth(paint("dim", `  ・${entry.text}`), width, "…")];
    if (entry.kind === "note")
      return wrapTextWithAnsi(paint("dim", entry.text), width);
    if (entry.kind === "error")
      return wrapTextWithAnsi(paint("red", `✗ ${entry.text}`), width);
    if (entry.kind === "request")
      return [
        paint(["bold", "yellow"], "Request"),
        ...entry.text
          .split("\n")
          .flatMap((line) => (line ? wrapTextWithAnsi(line, width - 2) : [""]))
          .map((line) => `${paint("yellow", "▎")} ${line}`),
      ];
    const { drawn } = entry;
    if (drawn?.text === entry.text && drawn.width === width) return drawn.lines;
    const lines = Bun.markdown
      .ansi(entry.text, { columns: width })
      .trimEnd()
      .split("\n")
      .flatMap((line) => wrapTextWithAnsi(line, width));
    entry.drawn = { text: entry.text, width, lines };
    return lines;
  };

  const rows = (labels: readonly string[]) =>
    labels.map((label, i) =>
      i === choice
        ? `${paint("cyan", "❯")} ${paint("bold", `${i + 1}) ${label}`)}`
        : `  ${paint("dim", `${i + 1}) ${label}`)}`,
    );

  function bottom(width: number): string[] {
    const cut = (lines: string[]) =>
      lines.map((line) => truncateToWidth(line, width, "…"));
    const hint = notice ? paint("yellow", notice) : undefined;
    const choose = "↑↓ or a number to move, Enter to choose";
    // The TUI writes a space where its cursor is when it stops, so the last line stays empty.
    if (phase === "over") return [""];
    if (phase === "editing")
      return cut([paint("dim", `Waiting for ${editorName}`)]);
    if (phase === "permission" && permission)
      return cut([
        "",
        paint(["bold", "yellow"], `? Allow? ${permission.title}`),
        ...rows(permission.options.map((option) => option.label)),
        hint ?? paint("dim", `${choose} · Esc to stop the answer`),
      ]);
    if (phase === "picking") {
      const found = matching();
      const first = Math.min(
        Math.max(0, picked - PICKER_ROWS + 1),
        Math.max(0, found.length - PICKER_ROWS),
      );
      const shown = found
        .slice(first, first + PICKER_ROWS)
        .map(({ label }, i) =>
          first + i === picked
            ? `${paint("cyan", "❯")} ${paint("bold", label)}`
            : `  ${paint("dim", label)}`,
        );
      const target = found[picked];
      return cut([
        "",
        `${paint(["bold", "yellow"], "? Which graph?")} ${filter}${paint("inverse", " ")}`,
        ...(shown.length > 0
          ? shown
          : [paint("dim", `  No graph has "${filter}" in its name`)]),
        ...(found.length > PICKER_ROWS
          ? [paint("dim", `  ${picked + 1} of ${found.length}`)]
          : []),
        paint(
          "dim",
          `${paint("yellow", "●")} ${target ? route(target) : "Backspace to widen the search"}`,
        ),
        hint ??
          paint(
            "dim",
            "Type to narrow, ↑↓ to move, Enter to run · Esc to go back",
          ),
      ]);
    }
    if (phase === "handover") {
      const ways = handoverChoices();
      return cut([
        "",
        paint(["bold", "yellow"], "? What next with this request?"),
        ...rows(ways.map((way) => way.label)),
        paint("dim", `${paint("yellow", "●")} ${ways[choice]?.about ?? ""}`),
        hint ?? paint("dim", `${choose} · Esc to keep talking`),
      ]);
    }
    const status =
      phase === "answering"
        ? `${paint(["bold", "cyan"], `▶ ${working}`)} ${paint("dim", `${formatDuration(performance.now() - started)} · Esc to stop`)}`
        : undefined;
    const handTo = hasGraphs ? "a graph" : "an agent";
    return [
      "",
      ...cut(status ? [status] : []),
      ...editor.render(width),
      ...cut([
        hint ??
          paint(
            "dim",
            `Meta+Enter to send · Tab to hand over to ${handTo} · Ctrl+C twice to leave`,
          ),
      ]),
    ];
  }

  tui.addChild({
    render(width) {
      const transcript = entries.flatMap((entry, i) => {
        const gap =
          entry.kind === "tool" && entries[i - 1]?.kind === "tool" ? [] : [""];
        return [...gap, ...block(entry, width)];
      });
      return [
        truncateToWidth(
          `${paint(["bold", "yellow"], "Chat")} ${paint("dim", `${agentName} · reads freely, asks before it changes anything`)}`,
          width,
          "…",
        ),
        ...transcript,
        ...bottom(width),
      ];
    },
    invalidate() {},
  });
  tui.setFocus(editor);
  tui.start();
  waitForPerson();
  return done.promise;
}

function rejectFirstChoices(
  offered: readonly PermissionOption[],
): { label: string; id: string }[] {
  const once = (kind: PermissionOption["kind"]) =>
    offered.find((option) => option.kind === kind);
  const reject = once("reject_once");
  const allow = once("allow_once");
  if (reject && allow)
    return [
      { label: "Don't allow", id: reject.optionId },
      { label: "Allow once", id: allow.optionId },
    ];
  const rejectsFirst = [...offered].sort(
    (a, b) =>
      Number(b.kind.startsWith("reject")) - Number(a.kind.startsWith("reject")),
  );
  return rejectsFirst.map((option) => ({
    label: option.name,
    id: option.optionId,
  }));
}
