export type FlowNode = {
  kind: "entry" | "step" | "question" | "end";
  label: string;
};
export type Edge = {
  from: FlowNode;
  answer: string;
  to: FlowNode;
  nth: number;
};

export function drawFlowchart(edges: Edge[]): string {
  const ids = new Map<string, string>();
  const place = (node: FlowNode) => {
    const key = JSON.stringify(node);
    const known = ids.get(key);
    if (known) return known;
    const id = `n${ids.size}`;
    ids.set(key, id);
    const label = `"${escape(node.label)}"`;
    if (node.kind === "step") return `${id}[${label}]`;
    if (node.kind === "question") return `${id}{{${label}}}`;
    return `${id}([${label}])`;
  };

  const arrows = new Map<
    string,
    { from: FlowNode; to: FlowNode; nth: number; answers: Set<string> }
  >();
  for (const { from, to, nth, answer } of edges) {
    const key = JSON.stringify([from, to, nth]);
    const arrow = arrows.get(key) ?? { from, to, nth, answers: new Set() };
    arrows.set(key, arrow);
    if (answer) arrow.answers.add(answer);
  }

  const lines = [...arrows.values()].map(({ from, to, nth, answers }) => {
    const label = [joinAnswers([...answers]), nth > 1 ? `(visit ${nth})` : ""]
      .filter(Boolean)
      .join(" ");
    const arrow = label ? `-- "${escape(label)}" -->` : "-->";
    return `  ${place(from)} ${arrow} ${place(to)}`;
  });
  return ["flowchart TD", ...lines].join("\n");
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
