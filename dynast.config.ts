import { agent, ask, sh, step } from "dynast";

export default async function change(request: string) {
  await agent("Do the work", request);
  await agent(
    "Clean the comments",
    "/pstack:no-comments the uncommitted changes",
  );
  await pass();
  await polish();
  await commit();
}

export async function review() {
  await pass();
  await polish();
  await commit();
}

async function pass() {
  for (let fixes = 0; ; fixes++) {
    const source = await sh("bun run check");
    const result = source.ok
      ? await sh("bun run build && DYNAST_BIN=$PWD/dist/dynast bun test")
      : source;
    if (result.ok) return;
    if (fixes === 3) throw new Error("The checks still fail after 3 fixes");
    await agent(
      "Fix the checks",
      `The checks fail. Fix the cause.\n${result.out.slice(-20_000)}`,
    );
  }
}

async function polish() {
  while (true) {
    const findings = await agent(
      "Review the changes",
      "/pstack:interrogate the uncommitted changes, including new files",
    );
    if ((await ask("Fix the findings?", ["Fix", "Move on"])) === "Move on")
      return;
    await agent(
      "Fix the findings",
      `Verify these findings and fix the ones that hold.\n${findings}`,
    );
    await pass();
  }
}

async function commit() {
  const message = await agent(
    "Write the commit message",
    "Read git log and git diff HEAD, and write one commit message for all uncommitted changes, including new files. Do not commit. Answer with only the message.",
  );
  if (
    (await ask("Commit everything with this message?", ["Yes", "No"])) === "No"
  )
    return;
  await step("Commit", async () => {
    await Bun.$`git add -A`;
    await Bun.$`git -c commit.gpgSign=false commit --no-gpg-sign -m ${message}`;
  });
}
