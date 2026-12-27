import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MIGRATIONS, pgStore, postgresJsStore, schemaSql, type PostgresJsLike } from "../src/postgres.ts";
import type { memoryPersonal } from "../src/client.ts";
import { parseRecord, type KeyEvent } from "../src/index.ts";
import { ANA, DAY, LEO, olderHere, opened, pglite, root, T0, world } from "./helpers.ts";

const db = await pglite();
after(() => db.close());
const all = async <T>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];

/** A database as Supabase has it: its two public roles, with every table of `public` granted to them as it is made. */
await db.exec(`
  create role anon; create role authenticated;
  alter default privileges in schema public grant all on tables to anon, authenticated;
`);

test("the tables are made on the first use, and shut to the roles a browser has", async () => {
  const w = world({ store: pgStore(db) });
  const phone = w.device();
  const key = root(await phone.open());
  const tables = await all<{ relname: string; relrowsecurity: boolean }>(`select relname, relrowsecurity from pg_class where relname like 'keys\\_%' and relkind = 'r' order by relname`);
  assert.deepEqual(tables, ["keys_limits", "keys_meta", "keys_records"].map((relname) => ({ relname, relrowsecurity: true })));
  assert.deepEqual(await all(`select * from pg_policies`), []);
  assert.deepEqual(await all(`select grantee from information_schema.role_table_grants where table_name like 'keys\\_%' and grantee in ('anon', 'authenticated')`), []);
  // A policy added by mistake one day opens nothing either.
  await db.exec(`create policy oops on keys_records for select using (true)`);
  await db.exec(`set role anon`);
  await assert.rejects(db.query(`select * from keys_records`), /permission denied/);
  await db.exec(`reset role; drop policy oops on keys_records`);
  // Another process, later: nothing is made again, and the key is there.
  assert.equal(root(await world({ store: pgStore(db) }).device({ personal: phone.personal, signedInAt: T0 }).open()), key);
});

test("two servers starting at the same moment both work", async () => {
  const stores = Array.from({ length: 4 }, () => pgStore(db, { tablePrefix: "race_" }));
  assert.deepEqual(await Promise.all(stores.map((s) => s.read(ANA))), [null, null, null, null]);
  assert.deepEqual(await all(`select value from race_meta where key = 'schema'`), [{ value: String(MIGRATIONS.length) }]);
});

test("the schema by hand (npx direct-keys sql), in a schema of its own, for a role that only reads and writes rows", async () => {
  await db.exec(`create schema private; ${schemaSql({ tablePrefix: "private.keys_" })}`);
  await db.exec(schemaSql({ tablePrefix: "private.keys_" }));
  await db.exec(`
    create role keys_server; grant usage on schema private to keys_server;
    grant select, insert, update, delete on all tables in schema private to keys_server;
    set role keys_server;
  `);
  // With no policy it sees no row, and that is an error: never "there is no key".
  await assert.rejects(pgStore(db, { tablePrefix: "private.keys_" }).read(ANA));
  await db.exec(`
    reset role;
    create policy server on private.keys_records to keys_server using (true) with check (true);
    create policy server on private.keys_limits to keys_server using (true) with check (true);
    create policy server on private.keys_meta to keys_server using (true) with check (true);
    set role keys_server;
  `);
  try {
    const w = world({ store: pgStore(db, { tablePrefix: "private.keys_" }) });
    const phone = w.device();
    const key = root(await phone.open());
    assert.equal(root(await w.device({ personal: phone.personal }).open()), key);
  } finally {
    await db.exec(`reset role`);
  }
  for (const bad of ["Keys_", "keys-", "a;drop table x", "a.b.c_", ""]) assert.throws(() => pgStore(db, { tablePrefix: bad }), /prefix/, bad);
});

test("postgres.js, as Supabase's Edge Functions use it", async () => {
  const sql: PostgresJsLike = {
    async unsafe(text, values) {
      const r = await db.query(text, values);
      return Object.assign([...r.rows], { count: r.affectedRows });
    },
  };
  const w = world({ store: postgresJsStore(sql, { tablePrefix: "js_" }) });
  const phone = w.device();
  const key = root(await phone.open());
  await phone.keys.rotate();
  assert.equal(root(await w.device({ personal: phone.personal }).open()), key);
  assert.equal(await w.server.deleteUser(ANA), true);
});

test("a record of a version this one can't read is an error, never an account with no key", async () => {
  const w = world({ store: pgStore(db, { tablePrefix: "later_" }) });
  const phone = w.device();
  const key = root(await phone.open());
  await db.query(`update later_records set record = replace(record, '"v":1', '"v":2')`);
  assert.equal((await w.send(phone.session, "GET", "")).status, 500);
  const r = opened(await phone.open());
  assert.deepEqual([root(r), r.checked], [key, false]);
  assert.equal((await w.device({ personal: phone.personal }).open()).state, "later");
});

/** A database of its own, with the accounts' table as Supabase has it, for SQL that is run as somebody would. */
async function app() {
  const mine = await pglite();
  await mine.exec(`
    create role anon; create role authenticated;
    create schema auth; create table auth.users (id uuid primary key); insert into auth.users values ('${ANA}'), ('${LEO}');
  `);
  const rows = async (sql: string) => (await mine.query(sql)).rows as Record<string, unknown>[];
  return { mine, rows };
}

test("the README's SQL and the example's, before the server has had a request: nobody's deletion fails, and then each takes its key", async () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const blocks = [...readme.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]!);
  assert.equal(blocks.length, 2);
  const example = readFileSync(new URL("../examples/supabase/migrations/20261226000000_keys.sql", import.meta.url), "utf8");
  for (const sql of [blocks.join("\n"), example]) {
    const { mine, rows } = await app();
    await mine.exec(sql);
    await mine.exec(sql);
    await mine.exec(`insert into auth.users values ('${ANA.replace("7d", "8d")}'); delete from auth.users where id = '${ANA.replace("7d", "8d")}'`);
    // The events go in the table that SQL makes, and what the person has to hear of waits for them.
    const audit = async (e: KeyEvent) => void (await mine.query(`insert into public.key_events (user_id, type, detail) values ($1, $2, $3)`, [e.userId, e.type, JSON.stringify(e)]));
    const w = world({ store: pgStore(mine), audit });
    for (const userId of [ANA, LEO]) opened(await w.device({ userId }).open());
    assert.deepEqual(await rows(`select user_id, type, detail->>'type' as said from public.key_events order by id`), [ANA, LEO].map((user_id) => ({ user_id, type: "created", said: "created" })));
    await mine.exec(`delete from auth.users where id = '${ANA}'`);
    assert.deepEqual(await rows(`select user_id from keys_records`), [{ user_id: LEO }]);
    await mine.exec(`set role anon`);
    const events = await mine.query(`select * from public.key_events`).then((r) => r.rows.length, (e: Error) => e.message);
    assert.ok(events === 0 || /permission denied/.test(String(events)), String(events));
    await mine.exec(`reset role`);
    await mine.close();
  }
});

test("without that table no first key is made: the mistake shows the first day, not at the first new phone", async () => {
  const { mine } = await app();
  const w = world({ store: pgStore(mine), audit: async (e) => void (await mine.query(`insert into public.key_events (user_id, type, detail) values ($1, $2, $3)`, [e.userId, e.type, JSON.stringify(e)])) });
  const phone = w.device();
  const r = await phone.open();
  assert.deepEqual([r.state, "reason" in r && r.reason], ["later", "audit_failed"]);
  assert.match(String((w.observed[0] as { detail: string }).detail), /key_events/);
  assert.equal((await w.server.status(ANA)).key, null);
  await mine.exec(`create table public.key_events (user_id text, type text, detail jsonb)`);
  assert.equal(opened(await phone.open()).how, "here", "the same key, and the half that was put in the cloud for it");
  assert.equal((phone.personal as ReturnType<typeof memoryPersonal>).entries.size, 1);
  await mine.close();
});

test("a wait that never ends, and a record that can't be read: neither stops anything else", async () => {
  const never = world({ store: pgStore(db, { tablePrefix: "inf_" }), graceMs: Infinity });
  const phone = never.device();
  const key = root(await phone.open());
  await phone.keys.rotate();
  opened(await phone.keys.startOver());
  const status = await never.server.status(ANA);
  assert.ok([...status.givenUp, status.givenUp[0]!.copies[0]!].every((x) => x.endsAt! > T0 + 99 * 365 * DAY));
  never.clock.now += 900 * DAY;
  await never.server.prune();
  never.clock.now += 1;
  const r = await never.device({ personal: phone.personal }).open();
  assert.deepEqual(olderHere(r), [key], "years later the first key still opens");

  const w = world({ store: pgStore(db, { tablePrefix: "pr_" }) });
  for (const userId of ["bad", "good"]) {
    const d = w.device({ userId });
    opened(await d.open());
    await d.keys.rotate();
    w.clock.now += 1000;
  }
  await db.query(`update pr_records set record = replace(record, '"v":1', '"v":2') where user_id = 'bad'`);
  w.clock.now += 40 * DAY;
  assert.equal(await w.server.prune(), 1);
  assert.equal((await w.server.status("good")).key!.copies.length, 1);
  assert.deepEqual(w.observed, [{ route: "prune", reason: "record", detail: "a direct-keys record this version can't read" }]);
});

test("what a broken record holds is never in the error it gives", async () => {
  const w = world({ store: pgStore(db, { tablePrefix: "log_" }) });
  opened(await w.device().open());
  const [{ record } = { record: "" }] = await all<{ record: string }>(`select record from log_records`);
  const half = record.match(/"half":"([^"]+)"/)![1]!;
  for (let cut = 0; cut < record.length; cut += 1) {
    const broken = `${record.slice(0, cut)}\u0001${record.slice(cut + 1)}`;
    try {
      parseRecord(broken);
    } catch (e) {
      const said = `${(e as Error).message} ${String((e as Error).cause ?? "")}`;
      for (let i = 0; i + 4 <= half.length; i += 1) assert.ok(!said.includes(half.slice(i, i + 4)));
    }
  }
});
