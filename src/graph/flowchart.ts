export const EXPORTED_FRAME = "";

export type FlowNode = {
  kind: "entry" | "step" | "decision" | "question" | "graph" | "end";
  label: string;
};
export type Edge = {
  frame: string;
  from: FlowNode;
  answer: string;
  to: FlowNode;
  nth: number;
  failed?: boolean;
  /** Only when it takes a stop by a signal, and no other failure. */
  stopped?: boolean;
};

type Arrow = {
  frame: string;
  from: FlowNode;
  to: FlowNode;
  nth: number;
  failed?: boolean;
  stopped?: boolean;
  answers: Set<string>;
};

export function drawFramedChart(edges: Edge[]): string {
  const ids = new Ids();
  const frames = framesOf(edges);
  const arrows = joinArrows(edges);
  // A graph that calls itself is a box in its own frame, so that no arrow goes from the inside of
  // a frame to the frame itself.
  const isFrame = (frame: string, node: FlowNode) =>
    node.kind === "graph" && node.label !== frame;
  const lines: string[] = [];
  const place = (frame: string, node: FlowNode) =>
    isFrame(frame, node)
      ? ids.frame(node.label)
      : ids.declareOrRefer(frame, node);
  for (const arrow of arrows) {
    if (
      arrow.frame !== EXPORTED_FRAME ||
      isFrame(arrow.frame, arrow.from) ||
      isFrame(arrow.frame, arrow.to)
    )
      continue;
    lines.push(
      `  ${place(EXPORTED_FRAME, arrow.from)} ${line(arrow)} ${place(EXPORTED_FRAME, arrow.to)}`,
    );
  }
  for (const frame of frames) {
    if (frame === EXPORTED_FRAME) continue;
    const inside = arrows.filter((arrow) => arrow.frame === frame);
    lines.push(`  subgraph ${ids.frame(frame)} ["${escape(frame)}"]`);
    for (const node of nodesOf(inside))
      if (!isFrame(frame, node)) lines.push(`    ${place(frame, node)}`);
    for (const arrow of inside) {
      if (isFrame(frame, arrow.from) || isFrame(frame, arrow.to)) continue;
      lines.push(
        `    ${ids.declareOrRefer(frame, arrow.from)} ${line(arrow)} ${ids.declareOrRefer(frame, arrow.to)}`,
      );
    }
    lines.push("  end");
  }
  for (const arrow of arrows) {
    if (!isFrame(arrow.frame, arrow.from) && !isFrame(arrow.frame, arrow.to))
      continue;
    lines.push(
      `  ${place(arrow.frame, arrow.from)} ${line(arrow)} ${place(arrow.frame, arrow.to)}`,
    );
  }
  return ["flowchart TD", ...lines].join("\n");
}

export function drawSplitCharts(edges: Edge[]): string[] {
  const arrows = joinArrows(edges);
  return framesOf(edges).map((frame) => {
    const ids = new Ids();
    const lines = arrows
      .filter((arrow) => arrow.frame === frame)
      .map(
        (arrow) =>
          `  ${ids.declareOrRefer(frame, arrow.from)} ${line(arrow)} ${ids.declareOrRefer(frame, arrow.to)}`,
      );
    return ["flowchart TD", ...lines].join("\n");
  });
}

function framesOf(edges: Edge[]): string[] {
  return [...new Set([EXPORTED_FRAME, ...edges.map((edge) => edge.frame)])];
}

function joinArrows(edges: Edge[]): Arrow[] {
  const arrows = new Map<string, Arrow>();
  for (const { frame, from, to, nth, answer, failed, stopped } of edges) {
    const key = JSON.stringify([frame, from, to, nth, failed, stopped]);
    const arrow = arrows.get(key) ?? {
      frame,
      from,
      to,
      nth,
      failed,
      stopped,
      answers: new Set(),
    };
    arrows.set(key, arrow);
    if (answer) arrow.answers.add(answer);
  }
  return [...arrows.values()];
}

function nodesOf(arrows: Arrow[]): FlowNode[] {
  const nodes = new Map<string, FlowNode>();
  for (const { from, to } of arrows)
    for (const node of [from, to]) nodes.set(JSON.stringify(node), node);
  return [...nodes.values()];
}

class Ids {
  private readonly nodes = new Map<string, string>();
  private readonly frames = new Map<string, string>();

  declareOrRefer(frame: string, node: FlowNode): string {
    const key = JSON.stringify([frame, node]);
    const known = this.nodes.get(key);
    if (known) return known;
    const id = `n${this.nodes.size}`;
    this.nodes.set(key, id);
    const label = `"${escape(node.label)}"`;
    if (node.kind === "step") return `${id}[${label}]`;
    if (node.kind === "question") return `${id}{{${label}}}`;
    if (node.kind === "decision") return `${id}{${label}}`;
    if (node.kind === "graph") return `${id}[[${label}]]`;
    return `${id}([${label}])`;
  }

  frame(name: string): string {
    const known = this.frames.get(name);
    if (known) return known;
    const id = `g${this.frames.size}`;
    this.frames.set(name, id);
    return id;
  }
}

function line({ answers, nth, failed, stopped }: Arrow): string {
  const label = [
    stopped ? "stopped" : failed ? "fails" : joinAnswers([...answers]),
    nth > 1 ? `(visit ${nth})` : "",
  ]
    .filter(Boolean)
    .join(" ");
  if (failed) return `-. "${escape(label)}" .->`;
  return label ? `-- "${escape(label)}" -->` : "-->";
}

function joinAnswers(answers: string[]): string {
  const field = answers[0]?.match(/^\w+: /)?.[0];
  if (!field || !answers.every((answer) => answer.startsWith(field)))
    return answers.join(" / ");
  return (
    field + answers.map((answer) => answer.slice(field.length)).join(" / ")
  );
}

function escape(text: string): string {
  return text
    .replace(/[#"&<>`]/g, (char) => `#${char.codePointAt(0)};`)
    .replace(/\n/g, "<br/>");
}
