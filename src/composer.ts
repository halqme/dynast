import {
  Editor,
  matchesKey,
  ProcessTerminal,
  Text,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { paint } from "./style.ts";
import { showWaiting } from "./terminal.ts";

const plain = (text: string) => text;

/**
 * Lets a person write a request over several lines, and pick with Tab which of `targets` gets it.
 * Resolves with the request and the chosen target. Ctrl-C stops the program, as it does elsewhere.
 */
export function compose(
  targets: readonly string[],
): Promise<{ request: string; target: number }> {
  let target = 0;
  const terminal = new ProcessTerminal();
  const tui = new TuiMainScreen(terminal);
  const heading = new Text("", 0, 0);
  const editor = new Editor(tui, {
    borderColor: (line) => paint("dim", line),
    selectList: {
      selectedPrefix: plain,
      selectedText: plain,
      description: plain,
      scrollInfo: plain,
      noMatch: plain,
    },
  });
  const keys = [
    "Enter to send",
    "Shift+Enter or Ctrl+J for a new line",
    ...(targets.length > 1 ? ["Tab for another graph"] : []),
    "Ctrl+C to quit",
  ];
  const hint = new Text(paint("dim", keys.join(" · ")), 0, 0);
  const showTarget = () =>
    heading.setText(
      paint(["bold", "yellow"], `? Request for ${targets[target]}`),
    );
  showTarget();
  tui.addChild(heading);
  tui.addChild(editor);
  tui.addChild(hint);
  tui.setFocus(editor);
  showWaiting("Write a request");

  const done = Promise.withResolvers<{ request: string; target: number }>();
  editor.onSubmit = (request) => {
    if (!request) return;
    // Leave only the request on screen, as a question leaves only its answer.
    tui.clear();
    tui.addChild(heading);
    tui.addChild(new Text(request, 0, 0));
    tui.renderNow(true);
    tui.stop();
    done.resolve({ request, target });
  };
  tui.addInputListener((data) => {
    if (matchesKey(data, "ctrl+c")) {
      tui.stop();
      process.kill(process.pid, "SIGINT");
      return { consume: true };
    }
    if (matchesKey(data, "tab") && targets.length > 1) {
      target = (target + 1) % targets.length;
      showTarget();
      tui.requestRender();
      return { consume: true };
    }
    return undefined;
  });
  tui.start();
  return done.promise;
}
