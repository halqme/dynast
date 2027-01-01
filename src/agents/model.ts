import type { Launch, ModelOptions } from "./launch.ts";
import { GraphMistake } from "../graph/rehearsal.ts";

const names = new WeakMap<Launch, string>();

export function modelName(launch: unknown): string | undefined {
  return typeof launch === "function" ? names.get(launch as Launch) : undefined;
}

/** Run a provider/model in Dynast. The provider reads its key from the environment. */
export function model(name: string, options: ModelOptions = {}): Launch {
  if (!name.trim() || (!options.baseUrl && !/^[^/]+\/.+/.test(name))) {
    throw new GraphMistake(
      "Give model a provider/model ID or set baseUrl for a local model",
    );
  }
  const launch: Launch = async (request, tools) => {
    tools?.signal?.throwIfAborted();
    const { runModel } = await import("./model-runner.ts");
    return runModel(
      name,
      options,
      request,
      tools ?? { mcp: {}, cwd: process.cwd() },
    );
  };
  names.set(launch, name);
  return launch;
}
