import {
  type AutocompleteItem,
  type AutocompleteProvider,
  Editor,
  isKeyRelease,
  KeybindingsManager,
  matchesKey,
  ProcessTerminal,
  setKeybindings,
  Text,
  type TUI,
  TUI_KEYBINDINGS,
  TuiMainScreen,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { paint } from "./style.ts";
import { showWaiting } from "./terminal.ts";

export type Target = {
  label: string;
  name?: string;
  steps?: readonly string[];
};

export type Switch = { name: string; about: string };

export type Composed =
  | { kind: "send"; request: string; target: number }
  | { kind: "chat"; draft: string; send: boolean };

const plain = (text: string) => text;
const QUIT_WINDOW_MS = 2000;
const SEND_HINT = "Meta+Enter to send";
const CHAT: Switch = {
  name: "chat",
  about: "Talk with an agent to settle the request first",
};

export function writingBox(tui: TUI): Editor {
  setKeybindings(
    new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.input.newLine": ["enter", "shift+enter", "ctrl+j"],
      "tui.input.submit": [],
    }),
  );
  const editor = new Editor(tui, {
    borderColor: (line) => paint("dim", line),
    selectList: {
      selectedPrefix: (text) => paint("cyan", text),
      selectedText: (text) => paint("bold", text),
      description: (text) => paint("dim", text),
      scrollInfo: (text) => paint("dim", text),
      noMatch: plain,
    },
  });
  // pi-tui opens its / menu on the first line only, by this private method. Switches work at the
  // start of any line. pi-tui is pinned, so a new version is checked before this goes with it.
  return Object.assign(editor, { isSlashMenuAllowed: () => true });
}

export function isSendKey(data: string): boolean {
  return matchesKey(data, "alt+enter") || matchesKey(data, "super+enter");
}

const SWITCH_WORD = /^\s*\/(\S*)/;

export function offerSwitches(
  editor: Editor,
  switches: () => readonly Switch[],
  chosen: (choice: Switch) => void,
): void {
  const provider: AutocompleteProvider = {
    async getSuggestions(lines, line, column) {
      const before = (lines[line] ?? "").slice(0, column);
      const typed = before.match(/^\s*\/(\S*)$/)?.[1]?.toLowerCase();
      if (typed === undefined) return null;
      const items: AutocompleteItem[] = switches()
        .filter(({ name }) => name.toLowerCase().startsWith(typed))
        .map(({ name, about }) => ({
          value: name,
          label: `/${name}`,
          description: about,
        }));
      return items.length > 0 ? { items, prefix: before } : null;
    },
    applyCompletion(lines, line, column, item) {
      const rest = (lines[line] ?? "").slice(column).trimStart();
      const kept = [...lines];
      if (rest === "" && kept.length > 1) kept.splice(line, 1);
      else kept[line] = rest;
      const choice = switches().find(({ name }) => name === item.value);
      if (choice) queueMicrotask(() => chosen(choice));
      const last = kept.length - 1;
      return {
        lines: kept,
        cursorLine: last,
        cursorCol: (kept[last] ?? "").length,
      };
    },
  };
  editor.setAutocompleteProvider(provider);
}

export function takeSwitch(
  text: string,
  switches: readonly Switch[],
): { choice: Switch; rest: string } | undefined {
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    const typed = line.match(SWITCH_WORD)?.[1];
    const choice = switches.find(({ name }) => name === typed);
    if (!choice) continue;
    const rest = line.replace(SWITCH_WORD, "").trimStart();
    const kept = rest ? lines.with(i, rest) : lines.toSpliced(i, 1);
    return { choice, rest: kept.join("\n").trim() };
  }
  return undefined;
}

const MENU_KEYS = [
  "tab",
  "up",
  "down",
  "escape",
  "pageUp",
  "pageDown",
] as const;

export function keyForMenu(editor: Editor, data: string): string | undefined {
  if (!editor.isShowingAutocomplete()) return undefined;
  if (matchesKey(data, "enter")) return "\t";
  return MENU_KEYS.some((key) => matchesKey(data, key)) ? data : undefined;
}

export function compose(
  targets: readonly Target[],
  options: { draft?: string; target?: number; chat?: boolean } = {},
): Promise<Composed | undefined> {
  let target = options.target ?? 0;
  const terminal = new ProcessTerminal();
  const tui = new TuiMainScreen(terminal);
  const heading = new Text("", 0, 0);
  let routeLine = "";
  // One line, cut at the edge, so a long graph does not push the box down.
  const route = {
    render: (width: number) =>
      routeLine ? [truncateToWidth(routeLine, width, "…")] : [],
    invalidate: () => {},
  };
  const editor = writingBox(tui);
  if (options.draft) editor.setText(options.draft);
  const named = targets.flatMap((each, index) =>
    each.name
      ? [
          {
            name: each.name,
            about: each.steps?.length
              ? ["here", ...each.steps].join(" → ")
              : "A graph",
            index,
          },
        ]
      : [],
  );
  const switches: Switch[] = [...(options.chat ? [CHAT] : []), ...named];
  const switchTo = (choice: Switch, rest: string, send: boolean) => {
    if (choice === CHAT) return leave({ kind: "chat", draft: rest, send });
    target = named.find(({ name }) => name === choice.name)?.index ?? target;
    show();
    if (send && rest) return leave({ kind: "send", request: rest, target });
    if (send) editor.setText(rest);
    tui.requestRender();
  };
  offerSwitches(
    editor,
    () => switches,
    (choice) => switchTo(choice, editor.getExpandedText(), false),
  );
  const hint = new Text(paint("dim", SEND_HINT), 0, 0);
  const label = () => (targets[target] as Target).label;
  const show = () => {
    const tabs =
      targets.length === 1
        ? label()
        : `${targets
            .map((each, i) =>
              i === target
                ? paint("inverse", ` ${each.label} `)
                : ` ${paint("dim", each.label)} `,
            )
            .join("")} ${paint("dim", "⇥")}`;
    heading.setText(`${paint(["bold", "yellow"], "? Request for")} ${tabs}`);
    const steps = (targets[target] as Target).steps ?? [];
    routeLine =
      steps.length === 0
        ? ""
        : paint(
            "dim",
            `${paint("yellow", "●")} ${["here", ...steps].join(" → ")}`,
          );
  };
  show();
  tui.addChild(heading);
  tui.addChild(route);
  tui.addChild(editor);
  tui.addChild(hint);
  tui.setFocus(editor);
  showWaiting("Write a request");

  const done = Promise.withResolvers<Composed | undefined>();
  let quitArmed: ReturnType<typeof setTimeout> | undefined;
  const leave = (composed?: Composed) => {
    clearTimeout(quitArmed);
    // Erase the box by drawing nothing. A forced render would also wipe what was on screen before.
    tui.clear();
    tui.renderNow();
    tui.stop();
    process.stdout.write("\r\x1b[J");
    if (composed?.kind === "send") {
      // Leave only the request on screen, as a question leaves only its answer.
      const title = paint(["bold", "yellow"], `? Request for ${label()}`);
      process.stdout.write(`${title}\n${composed.request}\n`);
    }
    done.resolve(composed);
  };

  const disarm = () => {
    clearTimeout(quitArmed);
    quitArmed = undefined;
    hint.setText(paint("dim", SEND_HINT));
  };
  const askToQuit = (key: string) => {
    if (quitArmed) return leave();
    hint.setText(paint("yellow", `Press ${key} again to quit`));
    quitArmed = setTimeout(() => {
      disarm();
      tui.requestRender();
    }, QUIT_WINDOW_MS);
  };

  tui.addInputListener((data) => {
    // Listeners also hear a key being let go, which is not a second press.
    if (isKeyRelease(data)) return undefined;
    const quitKey = matchesKey(data, "ctrl+c")
      ? "Ctrl+C"
      : matchesKey(data, "ctrl+d") && editor.getText() === ""
        ? "Ctrl+D"
        : undefined;
    if (quitKey) {
      askToQuit(quitKey);
      tui.requestRender();
      return { consume: true };
    }
    if (quitArmed) disarm();
    if (isSendKey(data)) {
      const request = editor.getExpandedText().trim();
      const taken = takeSwitch(request, switches);
      if (taken) switchTo(taken.choice, taken.rest, true);
      else if (request) leave({ kind: "send", request, target });
      return { consume: true };
    }
    const forMenu = keyForMenu(editor, data);
    if (forMenu !== undefined) return { data: forMenu };
    if (matchesKey(data, "tab") && targets.length > 1) {
      target = (target + 1) % targets.length;
      show();
      tui.requestRender();
      return { consume: true };
    }
    return undefined;
  });
  tui.start();
  return done.promise;
}
