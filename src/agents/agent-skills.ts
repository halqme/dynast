import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { GraphMistake } from "../graph/rehearsal.ts";

const FOLDERS = [".agents/skills", ".claude/skills", ".gemini/skills"];

export function withSkills(request: string, skills: readonly string[]): string {
  if (skills.length === 0) return request;
  const blocks = skills.map((skill) => {
    const file = findSkill(skill);
    const folder = dirname(file);
    const name = basename(folder);
    return `Follow the skill "${name}" below. Its folder is ${folder}, which holds the files it mentions.

<skill name="${name}" folder="${folder}">
${readFileSync(file, "utf8").trim()}
</skill>`;
  });
  return `${blocks.join("\n\n")}\n\n${request}`;
}

function findSkill(skill: string): string {
  if (/[/\\]/.test(skill) || skill.startsWith(".") || skill.startsWith("~")) {
    const path = resolve(skill.replace(/^~(?=\/|$)/, homedir()));
    const file = isFolder(path) ? join(path, "SKILL.md") : path;
    if (existsSync(file)) return file;
    throw new GraphMistake(`There is no skill at ${skill}: ${file} is missing`);
  }
  if (skill.includes(":"))
    throw new GraphMistake(
      `"${skill}" is a plugin's skill, which is not looked up by name. Give the path of its folder in skills, or write /${skill} in the request`,
    );
  const looked = [process.cwd(), homedir()].flatMap((root) =>
    FOLDERS.map((folder) => join(root, folder)),
  );
  for (const folder of looked) {
    const file = join(folder, skill, "SKILL.md");
    if (existsSync(file)) return file;
  }
  throw new GraphMistake(
    `There is no skill named "${skill}". Looked in:\n${looked.map((folder) => `  ${folder}`).join("\n")}`,
  );
}

function isFolder(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}
