#!/usr/bin/env node
/**
 *   direct-keys sql [--prefix keys_]    the Postgres tables, for a project that keeps its migrations itself
 *   direct-keys skill [--dir DIR]       the coding agents' skill copied into this project
 *
 * What is for a person goes to stderr; stdout has only what a command makes, so `> keys.sql` takes that and nothing
 * else.
 */
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { schemaSql } from "./postgres.ts";
import { installSkill } from "./skill.ts";

const HELP = `direct-keys sql [--prefix keys_]
  Prints the Postgres tables the server uses. It makes them itself on its first use: this is for a project that runs
  its own migrations, or a server whose role can't create tables, which then needs a policy of its own on the three
  (row level security is on). PREFIX may name a schema (private.keys_). Safe to run again.

direct-keys skill [--dir DIR]
  Copies the skill for coding agents (how to set direct-keys up, and what never to do with a key) into
  .claude/skills/direct-keys, where Claude Code reads it; --dir for another agent's folder (.agents/skills). A copy
  there that differs is replaced only after a yes.`;

const say = (line: string) => void process.stderr.write(`${line}\n`);
const usage = (why: string) => {
  say(`${why}\n\n${HELP}`);
  return 2;
};

async function ask(question: string): Promise<string | null> {
  if (!process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function main(): Promise<number> {
  let args: ReturnType<typeof parse>;
  try {
    args = parse();
  } catch (e) {
    return usage((e as Error).message);
  }
  const { positionals, values } = args;
  const command = positionals[0];
  if (values.help || !command) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (positionals.length > 1) return usage(`one command at a time: ${positionals.join(" ")}`);
  if (command === "sql") {
    try {
      process.stdout.write(`${schemaSql({ tablePrefix: values.prefix })}\n`);
      return 0;
    } catch (e) {
      return usage((e as Error).message);
    }
  }
  if (command === "skill") return installSkill({ ask, say }, { cwd: process.cwd(), dir: values.dir });
  return usage(`no such command: ${command}`);
}

const parse = () => parseArgs({ allowPositionals: true, options: { help: { type: "boolean", short: "h" }, prefix: { type: "string" }, dir: { type: "string" } } });

process.exitCode = await main();
