/**
 * `direct-keys skill`: the coding agents' skill this package ships (skills/direct-keys) copied into the project, where
 * Claude Code looks for skills (.claude/skills/direct-keys), or another agent's folder (`--dir .agents/skills`). A
 * copy there that differs (edited, or an older version's) is replaced only after a yes.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The skill as the package has it: one folder up from src/ and dist/ alike. */
export const SKILL_SOURCE = fileURLToPath(new URL("../skills/direct-keys/", import.meta.url));

/** Where Claude Code reads a project's skills. */
export const SKILL_HOME = ".claude/skills";

export interface SkillIO {
  /** A question's answer, or null without a terminal to ask in. */
  ask(question: string): Promise<string | null>;
  say(line: string): void;
}

export interface SkillOptions {
  /** The project's folder. */
  cwd: string;
  /** The skills folder, relative to `cwd` or absolute: `.claude/skills` unless told. */
  dir?: string;
  /** The skill to copy: the package's unless told (a test). */
  source?: string;
}

/** Every file under `dir`, as paths relative to it. */
function files(dir: string, under = ""): string[] {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(dir, join(under, e.name)) : e.isFile() ? [join(under, e.name)] : [],
  );
}

/** Whether the skill is in `target`: not at all, the same as the package's, or different. */
export function skillState(source: string, target: string): "missing" | "same" | "different" {
  if (!existsSync(join(target, "SKILL.md"))) return "missing";
  const same = files(source).every((f) => existsSync(join(target, f)) && readFileSync(join(target, f)).equals(readFileSync(join(source, f))));
  return same ? "same" : "different";
}

/** The skill copied in: asks before replacing a copy that differs; says where it went. */
export async function installSkill(io: SkillIO, o: SkillOptions): Promise<number> {
  const source = o.source ?? SKILL_SOURCE;
  // resolve, not join: an absolute --dir is that folder, not one under the project.
  const target = resolve(o.cwd, o.dir ?? SKILL_HOME, "direct-keys");
  const shown = relative(o.cwd, target) || ".";
  const state = skillState(source, target);
  if (state === "same") {
    io.say(`  ✓ ${shown}/SKILL.md is there already, this version's.`);
    return 0;
  }
  if (state === "different") {
    io.say(`  ${shown}/SKILL.md isn't this version's (edited, or older).`);
    if (!/^y(es)?$/i.test(((await io.ask("  Replace it? (y/N) ")) ?? "").trim())) {
      io.say("  Left as it is.");
      return 0;
    }
  }
  for (const f of files(source)) {
    mkdirSync(dirname(join(target, f)), { recursive: true });
    writeFileSync(join(target, f), readFileSync(join(source, f)));
  }
  io.say(`  ✓ The skill is in ${shown}/SKILL.md.`);
  io.say(o.dir === undefined ? "    Claude Code reads it when a task calls for it." : `    An agent that reads skills from ${o.dir} finds it there.`);
  return 0;
}
