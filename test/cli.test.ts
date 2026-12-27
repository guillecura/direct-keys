import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { schemaSql } from "../src/postgres.ts";
import { installSkill, SKILL_SOURCE } from "../src/skill.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const run = (args: string[], cwd = process.cwd()) =>
  new Promise<{ code: number; out: string; err: string }>((done) => {
    execFile(process.execPath, [CLI, ...args], { cwd }, (e, out, err) => done({ code: e ? Number(e.code) : 0, out, err }));
  });

test("sql prints the tables and nothing else, under the prefix asked for", async () => {
  assert.deepEqual(await run(["sql"]), { code: 0, out: `${schemaSql()}\n`, err: "" });
  const other = await run(["sql", "--prefix", "private.k_"]);
  assert.match(other.out, /create table if not exists private\.k_records/);
  assert.ok(!other.out.includes("{"));
  const bad = await run(["sql", "--prefix", "x;"]);
  assert.deepEqual([bad.code, bad.out], [2, ""]);
});

test("the help, a command that isn't one, a flag that isn't one", async () => {
  const help = await run([]);
  assert.equal(help.code, 0);
  assert.match(help.out, /^direct-keys sql/);
  assert.match((await run(["init"])).err, /no such command: init/);
  assert.equal((await run(["--keys"])).code, 2);
});

test("the skill goes where agents look for it, and an edited copy is replaced only after a yes", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "direct-keys-"));
  try {
    assert.equal((await run(["skill"], cwd)).code, 0);
    const path = join(cwd, ".claude/skills/direct-keys/SKILL.md");
    const shipped = readFileSync(join(SKILL_SOURCE, "SKILL.md"), "utf8");
    assert.equal(readFileSync(path, "utf8"), shipped);
    assert.match((await run(["skill"], cwd)).err, /there already/);
    writeFileSync(path, "edited");
    assert.match((await run(["skill"], cwd)).err, /Left as it is/, "no terminal, no yes");
    assert.equal(readFileSync(path, "utf8"), "edited");
    const said: string[] = [];
    await installSkill({ ask: async () => "y", say: (l) => void said.push(l) }, { cwd });
    assert.equal(readFileSync(path, "utf8"), shipped);
    await installSkill({ ask: async () => null, say: () => undefined }, { cwd, dir: join(cwd, "elsewhere") });
    assert.equal(readFileSync(join(cwd, "elsewhere/direct-keys/SKILL.md"), "utf8"), shipped);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
