import mermaid from "@mermaid-js/mermaid-base";
import { flowchart } from "@mermaid-js/diagram-flowchart";
import { ascii } from "@mermaid-js/diagram-flowchart/ascii";

let ready: Promise<void> | undefined;

/** Draws a Mermaid flowchart as text, at most `maxWidth` columns wide when given. */
export async function drawText(
  diagram: string,
  maxWidth?: number,
): Promise<string> {
  ready ??= mermaid.registerPlugins([{ ...flowchart, ascii }]);
  await ready;
  const { text } = await mermaid.render("dynast", diagram, {
    format: "ascii",
    ascii: { maxWidth },
  });
  return text;
}
