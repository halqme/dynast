import parts from "../index.ts" with { type: "text" };
import dynast from "../skills/dynast.md" with { type: "text" };
import reference from "../skills/dynast-reference.md" with { type: "text" };
import workflows from "../skills/dynast-workflows.md" with { type: "text" };
import graphEngineering from "../skills/graph-engineering.md" with { type: "text" };

export const skills = new Map([
  [
    "dynast",
    { about: "How to write a graph, and the mistakes to avoid", text: dynast },
  ],
  [
    "graph-engineering",
    {
      about: "Whether work needs a graph, and how to divide it",
      text: graphEngineering,
    },
  ],
  [
    "dynast-workflows",
    {
      about:
        "Turn pstack, spec-driven development, or your own process into one",
      text: workflows,
    },
  ],
  [
    "dynast-reference",
    {
      about: "Exact behavior of the parts, the checker, and the commands",
      text: `${reference}\n\`\`\`ts\n${parts}\`\`\`\n`,
    },
  ],
]);

export const skillList = [...skills]
  .map(([name, { about }]) => `  ${name.padEnd(19)}${about}`)
  .join("\n");
