import { connect } from "./acp.ts";
import { streamAndCollect } from "./process.ts";
import { runStep } from "./step.ts";
import { question, showProgress } from "./terminal.ts";

/** エージェントの起動方法。依頼を受け取って答えを返す。失敗したら例外を投げる。 */
export type Launch = (ask: string) => Promise<string>;

/**
 * 関数を動かし、結果を返す。図の箱 1 つになる。
 *
 * 外に影響することや、時刻のように変わるものは `run` の中に書く。
 * `name` に毎回変わる文字を入れない。名前が同じなら、図でも同じ箱になる。
 *
 * @param cases 結果の例。図を作るときに、分かれ道をたどるのに使う。
 */
export function step<T>(
  name: string,
  run: () => T | Promise<T>,
  cases?: NoInfer<T>[],
): Promise<T> {
  const announced = () => {
    showProgress(`▶ ${name}\n`);
    return run();
  };
  return runStep(name, announced, cases);
}

/** エージェントに頼み、答えを返す。失敗したら例外を投げる。 */
export function agent(
  name: string,
  ask: string,
  launch?: Launch,
): Promise<string> {
  return step(name, () => (launch ?? defaultLaunch())(ask), [""]);
}

/**
 * `sh -c` でコマンドを動かす。失敗しても例外は投げず、`ok` で知らせる。
 * `out` は標準出力と標準エラー出力を合わせたもので、末尾の改行は除く。
 */
export function sh(command: string): Promise<{ ok: boolean; out: string }> {
  return step(command, async () => {
    const { ok, stdout } = await streamAndCollect([
      "sh",
      "-c",
      `exec 2>&1\n${command}`,
    ]);
    return { ok, out: stdout };
  }, [
    { ok: true, out: "" },
    { ok: false, out: "" },
  ]);
}

/** 人間に聞き、選ばれた答えを返す。答えか番号以外が入力されたら聞き直す。 */
export function ask<const T extends string>(
  text: string,
  choices: T[],
): Promise<T> {
  return runStep(text, () => question(text, choices), choices);
}

/**
 * コマンドの最後の引数に依頼を付けて動かし、標準出力を答えにする。
 * `command` は空白で区切るだけなので、引用符が要るときは `Launch` を自分で書く。
 */
export function cli(command: string): Launch {
  return async (request) => {
    const { ok, code, stdout, all } = await streamAndCollect([
      ...command.trim().split(/\s+/),
      request,
    ]);
    if (!ok) {
      throw new Error(
        `${command} が ${code} で終わった\n${all.trimEnd().slice(-2000)}`,
      );
    }
    return stdout;
  };
}

/**
 * ACP を話すコマンドに依頼する。許可を求められたら人間に聞く。
 * 最後に道具を使った後の文章を答えにする。`command` は空白で区切るだけである。
 */
export function acp(command: string): Launch {
  return (request) => connect(command.trim().split(/\s+/), request);
}

function defaultLaunch(): Launch {
  const command = process.env.DYNAST_AGENT?.trim();
  if (command?.startsWith("acp:")) return acp(command.slice("acp:".length));
  if (command) return cli(command);
  if (Bun.which("claude-agent-acp")) return acp("claude-agent-acp");
  throw new Error(
    "claude-agent-acp が要る。`npm install -g @agentclientprotocol/claude-agent-acp` で入れるか、使うエージェントを DYNAST_AGENT に書く",
  );
}
