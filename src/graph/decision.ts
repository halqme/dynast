import { GraphMistake } from "./rehearsal.ts";

/** A model that picks one of the given choices, and gives no text. */
export type DecisionModel = {
  readonly url: string;
  readonly model: string;
  readonly key: string | undefined;
};

export type DecisionModelOptions = {
  /** The full address that takes the questions, on any server that speaks a Jev-compatible API. */
  url: string;
  /** The model's name, as that server knows it. */
  model: string;
  /** The API key, for a server that needs one. Read it from process.env, not from the file. */
  key?: string;
};

export type Decision = {
  choice: string;
  confidence?: number;
  probabilities?: Record<string, number>;
};

const models = new WeakSet<object>();

export function makeDecisionModel({
  url,
  model,
  key,
}: DecisionModelOptions): DecisionModel {
  if (!url || !model)
    throw new GraphMistake(
      "Give decisionModel the url of a server, and the model to ask there",
    );
  const made = Object.freeze({ url, model, key });
  models.add(made);
  return made;
}

export function isDecisionModel(value: unknown): value is DecisionModel {
  return typeof value === "object" && value !== null && models.has(value);
}

export async function decideWith(
  { url, model, key }: DecisionModel,
  question: string,
  request: string,
  choices: readonly string[],
  signal?: AbortSignal,
): Promise<Decision> {
  const response = await fetch(url, {
    signal,
    method: "POST",
    headers: {
      ...(key && { Authorization: `Bearer ${key}` }),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      state: request,
      questions: {
        decision: {
          type: "choice",
          instructions: question,
          criteria: Object.fromEntries(choices.map((choice) => [choice, null])),
        },
      },
    }),
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(
      `${url} answered ${response.status}${key ? "" : " to a request without a key"}: ${text.slice(0, 500)}`,
    );
  const answer = (JSON.parse(text) as { answers?: Record<string, unknown> })
    .answers?.decision as Partial<Decision> | undefined;
  if (typeof answer?.choice !== "string" || !choices.includes(answer.choice))
    throw new Error(
      `${url} did not choose one of the choices: ${text.slice(0, 500)}`,
    );
  return {
    choice: answer.choice,
    confidence: answer.confidence,
    probabilities: answer.probabilities,
  };
}
