#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { check, type Graph } from "./check.ts";
import * as dynast from "./index.ts";
import { killAllTrees } from "./process.ts";

const usage = `使い方:
  dynast run "依頼"              既定のグラフを動かす
  dynast run <名前> [引数…]      名前を付けたグラフを動かす
  dynast agent "依頼"            エージェントに 1 回だけ頼む
  dynast ask "質問" [答え…]      人間に聞く。最初の答えなら 0、ほかの答えなら 1 で終わる
  dynast check [ファイル…]       手順を動かさずに道をたどり、図と間違いを出す`;

class UserFacingError extends Error {}

function findGraphFile(): string | undefined {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const file = join(dir, "dynast.ts");
    if (existsSync(file)) return file;
    if (dir === dirname(dir)) return undefined;
  }
}

Bun.plugin({
  name: "dynast",
  setup(build) {
    build.module("dynast", () => ({
      exports: { ...dynast },
      loader: "object",
    }));
  },
});

async function loadGraphs(file: string) {
  process.chdir(dirname(file));
  const graphs = new Map<string, Graph>();
  for (const [name, value] of Object.entries(await import(file))) {
    if (typeof value === "function") graphs.set(name, value as Graph);
  }
  return graphs;
}

function choose(
  graphs: Map<string, Graph>,
  words: string[],
): [Graph, string[]] {
  const usual = graphs.get("default");
  const [first, ...rest] = words;
  if (first !== undefined) {
    const named =
      graphs.get(first) ?? (usual?.name === first ? usual : undefined);
    if (named) return [named, rest];
    if (usual && rest.length === 0) return [usual, words];
  }
  const names = [...graphs].map(([name, graph]) =>
    name === "default" ? `  ${graph.name || "default"} (既定)` : `  ${name}`,
  );
  const problem =
    first === undefined
      ? "依頼かグラフの名前が要る"
      : usual
        ? `「${first}」というグラフはない。依頼なら全体を引用符で囲む`
        : `「${first}」というグラフはなく、既定のグラフもない`;
  throw new UserFacingError(
    `${problem}\nグラフ:\n${names.join("\n") || "  なし"}`,
  );
}

async function askAgent(request: string) {
  const answer = await dynast.agent("エージェントに頼む", request);
  const alreadyOnScreen = process.stdout.isTTY && process.stderr.isTTY;
  if (!alreadyOnScreen) await Bun.write(Bun.stdout, `${answer}\n`);
}

async function run(words: string[]) {
  const file = findGraphFile();
  if (file === undefined) {
    const [request] = words;
    if (request === undefined || words.length > 1) {
      throw new UserFacingError(
        "dynast.ts がないので、グラフの名前は使えない。依頼は引用符で囲む",
      );
    }
    console.error("dynast.ts がないので、エージェントに 1 回だけ頼む");
    return askAgent(request);
  }
  const [graph, args] = choose(await loadGraphs(file), words);
  const result = await graph(...args);
  if (typeof result === "string") await Bun.write(Bun.stdout, `${result}\n`);
}

async function checkFiles(files: string[]): Promise<number> {
  const found = findGraphFile();
  const targets =
    files.length > 0
      ? files.map((file) => resolve(file))
      : found
        ? [found]
        : [];
  if (targets.length === 0) throw new UserFacingError("dynast.ts がない");
  let failed = false;
  for (const file of targets) {
    if (!existsSync(file)) throw new UserFacingError(`${file} がない`);
    const { diagram, errors, notes } = await check(await loadGraphs(file));
    if (targets.length > 1) console.log(`%% ${file}`);
    console.log(diagram);
    for (const note of notes) console.error(`注意: ${note}`);
    for (const error of errors) console.error(`間違い: ${error}`);
    failed ||= errors.length > 0;
  }
  return failed ? 1 : 0;
}

async function main([command, ...words]: string[]): Promise<number> {
  const [first, ...rest] = words;
  if (command === "run") {
    await run(words);
    return 0;
  }
  if (command === "agent" && first !== undefined && rest.length === 0) {
    await askAgent(first);
    return 0;
  }
  if (command === "ask" && first !== undefined) {
    const choices = rest.length > 0 ? rest : ["はい", "いいえ"];
    return (await dynast.ask(first, choices)) === choices[0] ? 0 : 1;
  }
  if (command === "check") return checkFiles(words);
  if (command === "help" || command === "--help" || command === "-h") {
    console.log(usage);
    return 0;
  }
  throw new UserFacingError(usage);
}

function isDeliberate(error: unknown): error is Error {
  return (
    error instanceof UserFacingError ||
    (error instanceof Error && error.name === "Error")
  );
}

function finish(code: number): never {
  killAllTrees();
  process.exit(code);
}

process.on("SIGINT", () => finish(130));
process.on("SIGTERM", () => finish(143));
process.on("SIGHUP", () => finish(129));

try {
  finish(await main(process.argv.slice(2)));
} catch (error) {
  console.error(isDeliberate(error) ? error.message : Bun.inspect(error));
  finish(1);
}
