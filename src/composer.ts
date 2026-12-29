import {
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

/** Who can get the request, and the steps it would go through. */
export type Target = { label: string; steps?: readonly string[] };

const plain = (text: string) => text;
const QUIT_WINDOW_MS = 2000;
const SEND_HINT = "Meta+Enter to send";

export function writingBox(tui: TUI): Editor {
  setKeybindings(
    new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.input.newLine": ["enter", "shift+enter", "ctrl+j"],
      "tui.input.submit": [],
    }),
  );
  return new Editor(tui, {
    borderColor: (line) => paint("dim", line),
    selectList: {
      selectedPrefix: plain,
      selectedText: plain,
      description: plain,
      scrollInfo: plain,
      noMatch: plain,
    },
  });
}

export function isSendKey(data: string): boolean {
  return matchesKey(data, "alt+enter") || matchesKey(data, "super+enter");
}

/**
 * Lets a person write a request over several lines, and pick with Tab which of `targets` gets it.
 * Resolves with the request and the chosen target, or with undefined when the person quits by
 * pressing Ctrl-C, or Ctrl-D in an empty box, twice.
 */
export function compose(
  targets: readonly Target[],
): Promise<{ request: string; target: number } | undefined> {
  let target = 0;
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

  const done = Promise.withResolvers<
    { request: string; target: number } | undefined
  >();
  let quitArmed: ReturnType<typeof setTimeout> | undefined;
  const leave = (request?: string) => {
    clearTimeout(quitArmed);
    // Erase the box by drawing nothing. A forced render would also wipe what was on screen before.
    tui.clear();
    tui.renderNow();
    tui.stop();
    if (request !== undefined) {
      // Leave only the request on screen, as a question leaves only its answer.
      const title = paint(["bold", "yellow"], `? Request for ${label()}`);
      process.stdout.write(`\r\x1b[J${title}\n${request}\n`);
    }
    done.resolve(request === undefined ? undefined : { request, target });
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
      if (request) leave(request);
      return { consume: true };
    }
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
