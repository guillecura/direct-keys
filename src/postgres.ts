/**
 * The records on Postgres: Supabase, Neon, Vercel Postgres, RDS, a database of your own, PGlite.
 *
 *   postgresJsStore(postgres(url, { prepare: false }))   postgres.js, what Supabase's Edge Functions use
 *   pgStore(new pg.Pool())                               node-postgres, Neon, Vercel Postgres, PGlite
 *
 * Three tables, prefixed (`keys_`), made on the first use: `records`, one row a person, whose `record` is JSON text;
 * `limits`, the rate limits' counters; and `meta`, how far the schema has gone. Every write is one statement on one
 * row, so there is no transaction to lose halfway and any pooler will do.
 */

import { nextEnd, parseRecord } from "./record.ts";
import type { KeyStore } from "./store.ts";

/** A client as node-postgres has it (`Pool` or `Client`), which is also Neon's, Vercel's and PGlite's. */
export interface PgLike {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount?: number | null; affectedRows?: number }>;
}

/** postgres.js (`import postgres from "postgres"`). */
export interface PostgresJsLike {
  unsafe(text: string, values?: unknown[]): Promise<unknown[] & { count?: number }>;
}

export interface PostgresOptions {
  /** The tables' prefix (`keys_`): letters, digits and underscores, with a schema in front if wanted (`private.keys_`). */
  tablePrefix?: string;
}

type Run = (text: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; changes: number }>;

/** Of a schema and a prefix, no more than Postgres' 63-byte names leave room for. */
const PREFIX = /^(?:[a-z_][a-z0-9_]{0,40}\.)?[a-z_][a-z0-9_]{0,40}$/;

/**
 * The schema, as a list that only grows: a change is a new entry at the end, never an edit to one that shipped, and
 * each entry can run twice. `{name}` is a table with its prefix.
 */
export const MIGRATIONS: readonly string[] = [
  `create table if not exists {records} (
    user_id text primary key,
    rev bigint not null,
    record text not null,
    ends_at bigint,
    updated_at bigint not null
  )`,
  `create index if not exists {index} on {records} (ends_at) where ends_at is not null`,
  `create table if not exists {limits} (
    key text primary key,
    count integer not null,
    expires_at bigint not null
  )`,
  // On Supabase every table in `public` is reachable through its Data API with the anon key. Row level security with no
  // policies shuts that door: only the server's own connection reads and writes them.
  `alter table {records} enable row level security`,
  `alter table {limits} enable row level security`,
  `alter table {meta} enable row level security`,
  // And no grant either, where those roles exist, so a policy added by mistake one day opens nothing.
  `do $$
  declare r text;
  begin
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_catalog.pg_roles where rolname = r) then
        execute format('revoke all on {records}, {limits}, {meta} from %I', r);
      end if;
    end loop;
  end $$`,
];

const tables = (prefix: string) => (sql: string) =>
  sql.replace(/\{([a-z]+)\}/g, (_, name: string) => (name === "index" ? `${prefix.split(".").pop()}records_ends_at` : `${prefix}${name}`));

function checkedPrefix(prefix = "keys_"): string {
  if (!PREFIX.test(prefix)) throw new Error(`a table prefix is lower-case letters, digits and underscores, with a schema in front if wanted: ${prefix}`);
  return prefix;
}

/** The whole schema as SQL, for a project that keeps its migrations itself (`npx direct-keys sql`). */
export function schemaSql(o: PostgresOptions = {}): string {
  const t = tables(checkedPrefix(o.tablePrefix));
  return [
    `create table if not exists {meta} (key text primary key, value text not null)`,
    ...MIGRATIONS,
    `insert into {meta} (key, value) values ('schema', '${MIGRATIONS.length}') on conflict (key) do update set value = excluded.value`,
  ].map((sql) => `${t(sql)};`).join("\n\n");
}

function store(run: Run, o: PostgresOptions): KeyStore {
  const t = tables(checkedPrefix(o.tablePrefix));
  const q = (sql: string, values: unknown[] = []) => ready().then(() => run(t(sql), values));

  let migrated: Promise<void> | null = null;
  // Once for this process. Two servers starting at once can trip over each other's `create table`: the second look
  // finds it made. A failure that stays (no connection) is thrown, and tried again by whoever asks next.
  const ready = () => (migrated ??= migrate().catch(migrate).catch((e) => {
    migrated = null;
    throw e;
  }));
  async function migrate(): Promise<void> {
    // Asked before anything is created, so a role that may only read and write rows can run a schema made for it.
    const there = await run(t(`select to_regclass('{meta}') is not null as there`));
    if (!there.rows[0]?.there) await run(t(`create table if not exists {meta} (key text primary key, value text not null)`));
    const { rows } = await run(t(`select value from {meta} where key = 'schema'`));
    for (let i = Number(rows[0]?.value ?? 0); i < MIGRATIONS.length; i += 1) {
      await run(t(MIGRATIONS[i]!));
      await run(t(`insert into {meta} (key, value) values ('schema', $1) on conflict (key) do update set value = excluded.value`), [String(i + 1)]);
    }
  }

  return {
    async read(userId) {
      const { rows } = await q(`select rev, record from {records} where user_id = $1`, [userId]);
      return rows[0] ? { record: parseRecord(String(rows[0].record)), rev: Number(rows[0].rev) } : null;
    },
    async write(userId, record, rev) {
      const [text, endsAt, now] = [JSON.stringify(record), nextEnd(record), Date.now()];
      const { changes } = rev === null
        ? await q(`insert into {records} (user_id, rev, record, ends_at, updated_at) values ($1, 1, $2, $3, $4) on conflict (user_id) do nothing`, [userId, text, endsAt, now])
        : await q(`update {records} set rev = rev + 1, record = $2, ends_at = $3, updated_at = $4 where user_id = $1 and rev = $5`, [userId, text, endsAt, now, rev]);
      return changes === 1;
    },
    async remove(userId, rev) {
      return (await q(`delete from {records} where user_id = $1 and rev = $2`, [userId, rev])).changes === 1;
    },
    async due(now, limit) {
      const { rows } = await q(`select user_id from {records} where ends_at <= $1 order by ends_at limit $2`, [now, limit]);
      return rows.map((r) => String(r.user_id));
    },
    async hit(key, windowMs, now) {
      const start = Math.floor(now / windowMs) * windowMs;
      // One statement, so two requests at once are two hits.
      const { rows } = await q(
        `insert into {limits} (key, count, expires_at) values ($1, 1, $2)
         on conflict (key) do update set count = {limits}.count + 1 returning count`,
        [`${key}@${start}`, start + windowMs],
      );
      return Number(rows[0]?.count ?? Infinity);
    },
    async pruneHits(now) {
      await q(`delete from {limits} where expires_at <= $1`, [now]);
    },
  };
}

/** A store through a node-postgres style client. */
export function pgStore(client: PgLike, o: PostgresOptions = {}): KeyStore {
  return store(async (text, values = []) => {
    const r = await client.query(text, values);
    return { rows: r.rows as Record<string, unknown>[], changes: Number(r.rowCount ?? r.affectedRows ?? 0) };
  }, o);
}

/** A store through postgres.js. */
export function postgresJsStore(sql: PostgresJsLike, o: PostgresOptions = {}): KeyStore {
  return store(async (text, values = []) => {
    const r = await sql.unsafe(text, values);
    return { rows: [...r] as Record<string, unknown>[], changes: Number(r.count ?? 0) };
  }, o);
}
