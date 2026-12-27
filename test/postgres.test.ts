import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MIGRATIONS, pgStore, postgresJsStore, schemaSql, type PostgresJsLike } from "../src/postgres.ts";
import { ANA, LEO, opened, pglite, root, T0, world } from "./helpers.ts";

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
  const key = root(await phone.keys.open());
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
  assert.equal(root(await world({ store: pgStore(db) }).device({ personal: phone.personal, signedInAt: T0 }).keys.open()), key);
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
    create policy server on private.keys_records to keys_server using (true) with check (true);
    create policy server on private.keys_limits to keys_server using (true) with check (true);
    create policy server on private.keys_meta to keys_server using (true) with check (true);
    set role keys_server;
  `);
  try {
    const w = world({ store: pgStore(db, { tablePrefix: "private.keys_" }) });
    const phone = w.device();
    const key = root(await phone.keys.open());
    assert.equal(root(await w.device({ personal: phone.personal }).keys.open()), key);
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
  const key = root(await phone.keys.open());
  await phone.keys.rotate();
  assert.equal(root(await w.device({ personal: phone.personal }).keys.open()), key);
  assert.equal(await w.server.deleteUser(ANA), true);
});

test("a record of a version this one can't read is an error, never an account with no key", async () => {
  const w = world({ store: pgStore(db, { tablePrefix: "later_" }) });
  const phone = w.device();
  const key = root(await phone.keys.open());
  await db.query(`update later_records set record = replace(record, '"v":1', '"v":2')`);
  assert.equal((await w.send(phone.session, "GET", "")).status, 500);
  const r = opened(await phone.keys.open());
  assert.deepEqual([root(r), r.checked], [key, false]);
  assert.equal((await w.device({ personal: phone.personal }).keys.open()).state, "later");
});

test("the README's trigger: deleting the user in the app's own table destroys what is kept here", async () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const [trigger] = [...readme.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((sql) => sql.includes("create trigger"));
  assert.ok(trigger);
  await db.exec(`create schema if not exists auth; create table auth.users (id uuid primary key); insert into auth.users values ('${ANA}'), ('${LEO}');`);
  await db.exec(trigger);
  const w = world({ store: pgStore(db) });
  await w.device({ userId: LEO }).keys.open();
  const before = await all(`select user_id from keys_records order by user_id`);
  assert.deepEqual(before, [{ user_id: LEO }, { user_id: ANA }]);
  await db.exec(`delete from auth.users where id = '${ANA}'`);
  assert.deepEqual(await all(`select user_id from keys_records`), [{ user_id: LEO }]);
});
