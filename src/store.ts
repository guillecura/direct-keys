/**
 * Where the records are kept. A record is written whole, and only over the one that was read (`rev`): that one rule is
 * what keeps two devices, two servers or a request sent twice from undoing each other, so a store is six short
 * functions. `memoryStore()` is for tests and a first look; Postgres is `direct-keys/postgres`.
 *
 * Half B is kept as it is given. To keep it encrypted under a key of your own (a KMS), wrap a store: seal the record in
 * `write`, open it in `read`.
 */

import { nextEnd, parseRecord, type KeyRecord } from "./record.ts";

export interface KeyStore {
  /**
   * The person's record and its revision, or null when there is none. Anything else (no connection, a record it can't
   * read) throws: "I couldn't look" must never read as "there is no key".
   */
  read(userId: string): Promise<{ record: KeyRecord; rev: number } | null>;
  /** Writes the record if the one there is still at `rev` (null: if there is none). False when it isn't, with nothing written. */
  write(userId: string, record: KeyRecord, rev: number | null): Promise<boolean>;
  /** Takes the row away, if it is still at `rev`. */
  remove(userId: string, rev: number): Promise<boolean>;
  /** The people with something in their record past its end (`nextEnd`), at most `limit`. */
  due(now: number, limit: number): Promise<string[]>;
  /** Counts one more for `key` in the window open at `now`, and answers how many it has had in it. */
  hit(key: string, windowMs: number, now: number): Promise<number>;
  /** Forgets the counters whose window is over. */
  pruneHits(now: number): Promise<void>;
}

/** Everything in this process's memory, gone with it: for tests, and to try the server without a database. */
export function memoryStore(): KeyStore {
  // As text, like a database: what a caller does to a record it read changes nothing here.
  const rows = new Map<string, { text: string; rev: number; endsAt: number | null }>();
  const hits = new Map<string, { count: number; until: number }>();
  return {
    async read(userId) {
      const row = rows.get(userId);
      return row ? { record: parseRecord(row.text), rev: row.rev } : null;
    },
    async write(userId, record, rev) {
      if ((rows.get(userId)?.rev ?? null) !== rev) return false;
      rows.set(userId, { text: JSON.stringify(record), rev: (rev ?? 0) + 1, endsAt: nextEnd(record) });
      return true;
    },
    async remove(userId, rev) {
      return rows.get(userId)?.rev === rev && rows.delete(userId);
    },
    async due(now, limit) {
      return [...rows].filter(([, r]) => r.endsAt !== null && r.endsAt <= now).slice(0, limit).map(([id]) => id);
    },
    async hit(key, windowMs, now) {
      const start = Math.floor(now / windowMs) * windowMs;
      const id = `${key}@${start}`;
      const count = (hits.get(id)?.count ?? 0) + 1;
      hits.set(id, { count, until: start + windowMs });
      return count;
    },
    async pruneHits(now) {
      for (const [id, h] of hits) if (h.until <= now) hits.delete(id);
    },
  };
}
