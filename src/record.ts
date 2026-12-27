/**
 * What the server keeps of a person, and every way it changes, as plain functions from one record to the next: no
 * database, no request, no clock nor chance of their own. A record is one document, written whole or not at all
 * (store.ts), so there is no half-made change to find later.
 *
 * What a record holds opens nothing: half B and the root key sealed by both halves (half A is in the person's cloud),
 * the root key sealed by the recovery code (which the person wrote down), and the SHA-256 of the proofs of holding
 * each of them.
 *
 * Two rules everywhere. A copy is added beside the others, never over one, and what it takes the place of goes after a
 * wait (30 days unless told), because the server can't know whether the new half has reached the person's cloud yet.
 * And a key is changed, or destroyed before its time, only by who proves holding it: whoever has a session alone can put
 * another in its place, and the one it takes the place of waits like the rest. The recovery code is the exception to the
 * first: there is one, and a new one ends it at once.
 */

import { fromB64url, same } from "./bytes.ts";
import { PROOF_BYTES } from "./format.ts";

/** One copy of the root key: sealed by half A, which only the person's cloud has, and half B, here. It never changes. */
export interface StoredCopy {
  id: string;
  /** The change of the key's record that made it: part of what it is sealed with. */
  version: number;
  /** Where its half A was put: `icloud-keychain`, `block-store`, `huawei-drive`. */
  place: string;
  half: string;
  /** The SHA-256 of the proof of holding half A. */
  check: string;
  sealed: string;
  createdAt: number;
  /** When its half B was last handed over. */
  releasedAt: number | null;
  /** When a device last said that its half A is there, and good (once a day at most). */
  usedAt: number | null;
  /** When it goes: another took its place. Null while it is in use. */
  endsAt: number | null;
}

/** The root key sealed by the recovery code: one at a time. */
export interface StoredCode {
  id: string;
  version: number;
  check: string;
  sealed: string;
  createdAt: number;
}

export interface StoredKey {
  /** What the proof of holding the root key gives (`keyIdOf`): it says which key this is, and who may change it. */
  keyId: string;
  /** Counts the changes: each names the one it makes, so two devices at once can't both win. */
  version: number;
  createdAt: number;
  /** When it last became the account's key. */
  since: number;
  /** For how long it had been the account's key when it was given up, in all. */
  held: number;
  /** When a key the person gave up goes. Null for the account's key. */
  endsAt: number | null;
  copies: StoredCopy[];
  code: StoredCode | null;
}

export interface KeyRecord {
  v: 1;
  /** How many changes there have been, to any of the keys. */
  change: number;
  /**
   * A random name for each change, the last 64: a device that finds here the last one it saw knows that this record goes
   * on from there. One restored from a backup, or another server's, hasn't got it, however many changes it counts.
   */
  marks: string[];
  /** The account's key (`endsAt` null), and those given up that still wait. */
  keys: StoredKey[];
  /**
   * The copies that were destroyed, by their ids, the last 64: a device clears the halves of these out of its cloud, and
   * no other's. One that isn't here nor among the keys is one this server never had, or forgot. It is told from `at` on,
   * when the copy's wait would have been over if nobody had hurried it: alone a half opens nothing, and until then a
   * backup that has the copy may still be put in this one's place.
   */
  ended: { id: string; at: number }[];
  /**
   * The keys that were destroyed, by their ids, the last 64, and when: a device that holds one of these knows that the
   * account went on without it, and doesn't take this server for one that never had it.
   */
  endedKeys: { id: string; at: number }[];
  /** The account was deleted: nothing of it is left, and for a day nothing is taken from a session from before (a token still alive). */
  deletedAt: number | null;
}

export type NewCopy = Pick<StoredCopy, "id" | "place" | "half" | "check" | "sealed">;
export type NewCode = Pick<StoredCode, "id" | "check" | "sealed">;

export interface Terms {
  now: number;
  /** The change's name. */
  mark: string;
  /** How long a copy that was replaced, or a key given up, can still be restored. */
  graceMs: number;
  /** Copies in use at once. */
  maxCopies: number;
}

export type Refusal =
  /** The account's key, or its version, isn't the one named: read the status again. */
  | "conflict"
  /** Nothing of the account's has that proof: no key, or no copy. */
  | "wrong_proof"
  /** Copies in use and waiting to go have reached twice `maxCopies`. */
  | "too_many_copies"
  /** Keys given up lately have reached five, each the account's for a day or more. */
  | "too_many_keys"
  /** It would leave the key with no copy and no code. */
  | "last_way"
  /** The account was deleted. */
  | "gone";

/** `record` null: nothing to write, it was done already (the same request again). */
export type Change = { ok: true; record: KeyRecord | null } | { ok: false; reason: Refusal };

const MAX_GIVEN_UP = 5;
/** How many changes a record has the names of, and how many destroyed copies and keys the ids. */
export const REMEMBERED = 64;
const DAY = 86_400_000;
/** How long a deleted account's record says so: longer than any access token of its sessions lasts. */
export const GONE_MS = DAY;

export const emptyRecord = (): KeyRecord => ({ v: 1, change: 0, marks: [], keys: [], ended: [], endedKeys: [], deletedAt: null });
export const currentKey = (r: KeyRecord): StoredKey | null => r.keys.find((k) => k.endsAt === null) ?? null;

const refuse = (reason: Refusal): Change => ({ ok: false, reason });
const done: Change = { ok: true, record: null };
/**
 * The record with these keys. A copy or a key that was there and isn't any more was destroyed, however it went, and is
 * remembered as such. A copy that wasn't waiting to go is told of once the wait it would have had is over; a key at once,
 * since no device takes anything away for it.
 */
function keeping(r: KeyRecord, keys: StoredKey[], now: number, graceMs = 0): KeyRecord {
  const [there, left] = [new Set(keys.map((k) => k.keyId)), new Set(keys.flatMap((k) => k.copies.map((c) => c.id)))];
  const until = now + graceMs;
  const ended = r.keys.flatMap((k) => k.copies.filter((c) => !left.has(c.id)).map((c) => ({ id: c.id, at: Math.min(c.endsAt ?? until, k.endsAt ?? until) })));
  const endedKeys = r.keys.filter((k) => !there.has(k.keyId)).map((k) => ({ id: k.keyId, at: Math.min(k.endsAt ?? now, now) }));
  return {
    ...r, keys,
    ended: [...r.ended, ...ended].slice(-REMEMBERED),
    // One that a device had, and brought back, isn't gone.
    endedKeys: [...r.endedKeys.filter((k) => !there.has(k.id)), ...endedKeys].slice(-REMEMBERED),
  };
}
const named = (r: KeyRecord, mark: string) => [...r.marks, mark].slice(-REMEMBERED);
const changed = (r: KeyRecord, keys: StoredKey[], t: Terms): Change => ({
  ok: true, record: { ...keeping(r, keys, t.now, t.graceMs), change: r.change + 1, marks: named(r, t.mark) },
});
const past = (endsAt: number | null, now: number) => endsAt !== null && endsAt <= now;

/** The check a proof gives compared with the one kept, in time that says nothing. */
export function sameCheck(a: string, b: string): boolean {
  const [x, y] = [fromB64url(a, PROOF_BYTES), fromB64url(b, PROOF_BYTES)];
  return !!x && !!y && same(x, y);
}

/** The record without what is past its end: a copy or a key whose time came is never handed over again. */
export function swept(r: KeyRecord, now: number): KeyRecord {
  return keeping(r, r.keys.filter((k) => !past(k.endsAt, now)).map((k) => ({ ...k, copies: k.copies.filter((c) => !past(c.endsAt, now)) })), now);
}

/** When something in the record is next to go; null when nothing is. */
export function nextEnd(r: KeyRecord): number | null {
  const ends = [
    ...r.keys.flatMap((k) => [k.endsAt, ...k.copies.map((c) => c.endsAt)]),
    r.deletedAt === null ? null : r.deletedAt + GONE_MS,
  ].filter((at): at is number => at !== null);
  return ends.length ? Math.min(...ends) : null;
}

/** Nothing worth a row: no key, and the deletion's own wait is over. */
export const isSpent = (r: KeyRecord, now: number) => r.keys.length === 0 && (r.deletedAt === null || r.deletedAt + GONE_MS <= now);

const sameCopy = (a: StoredCopy, b: NewCopy) => a.id === b.id && a.half === b.half && a.sealed === b.sealed && sameCheck(a.check, b.check);
const inUse = (c: StoredCopy) => c.endsAt === null;
const lastUse = (c: StoredCopy) => Math.max(c.createdAt, c.releasedAt ?? 0, c.usedAt ?? 0);
const newCopy = (c: NewCopy, version: number, now: number): StoredCopy => ({ ...c, version, createdAt: now, releasedAt: null, usedAt: null, endsAt: null });

/**
 * The keys given up, five at most. Past that, room is made by the one that was the account's for the shortest time, if
 * that was less than a day, and never by the oldest: somebody who starts over again and again pushes out what they made
 * themselves and not the person's key, and doesn't keep the person from starting over either. Null when none can go.
 */
function room(givenUp: StoredKey[]): StoredKey[] | null {
  if (givenUp.length <= MAX_GIVEN_UP) return givenUp;
  const oldest = givenUp.reduce((a, b) => (b.createdAt <= a.createdAt ? b : a));
  const brief = givenUp.filter((k) => k !== oldest && k.held < DAY).sort((a, b) => a.held - b.held)[0];
  return brief ? givenUp.filter((k) => k !== brief) : null;
}

/**
 * The account's first key; or, with `replaces`, another in place of the one it has, which then waits out its time
 * instead of going at once: a person who starts over because a half hadn't arrived yet can still go back. A key given
 * up earlier is taken back the same way, by who proves holding it.
 */
export function setKey(r: KeyRecord, k: { keyId: string; copy: NewCopy | null; code: NewCode | null; replaces: string | null }, t: Terms): Change {
  if (r.deletedAt !== null) return refuse("gone");
  const now = currentKey(r);
  if (now?.keyId === k.keyId) {
    // The same key again: the answer to the first try was lost, or another device brought it first. With a copy or a
    // code that isn't there, it is another request.
    const again = (!k.copy || now.copies.some((c) => sameCopy(c, k.copy!))) && (!k.code || now.code?.id === k.code.id);
    return again ? done : refuse("conflict");
  }
  if ((now?.keyId ?? null) !== k.replaces) return refuse("conflict");
  const others = r.keys.filter((x) => x !== now);
  const givenUp = now ? [{ ...now, held: now.held + t.now - now.since, endsAt: t.now + t.graceMs }] : [];

  const back = others.find((x) => x.keyId === k.keyId);
  if (back) {
    // It comes back as it was; a copy or a code for it is a change of its own, after.
    if (k.copy || k.code) return refuse("conflict");
    return changed(r, [{ ...back, since: t.now, endsAt: null }, ...givenUp, ...others.filter((x) => x !== back)], t);
  }
  const kept = room([...givenUp, ...others]);
  if (!kept) return refuse("too_many_keys");
  const key: StoredKey = {
    keyId: k.keyId,
    version: 1,
    createdAt: t.now,
    since: t.now,
    held: 0,
    endsAt: null,
    copies: k.copy ? [newCopy(k.copy, 1, t.now)] : [],
    code: k.code ? { ...k.code, version: 1, createdAt: t.now } : null,
  };
  return changed(r, [key, ...kept], t);
}

/** The key a change is about: the account's, when the proof shown is its root key's. */
function changing(r: KeyRecord, keyId: string): { key: StoredKey } | { reason: Refusal } {
  if (r.deletedAt !== null) return { reason: "gone" };
  const key = currentKey(r);
  if (key?.keyId === keyId) return { key };
  return { reason: r.keys.some((k) => k.keyId === keyId) ? "conflict" : "wrong_proof" };
}

const withKey = (r: KeyRecord, key: StoredKey): StoredKey[] => r.keys.map((k) => (k.keyId === key.keyId ? key : k));

export interface CopiesChange {
  /** The key whose proof was shown. */
  keyId: string;
  /** The version this change makes: one more than the record's. */
  version: number;
  copy: NewCopy | null;
  /** The copies the new one takes the place of; `"all"` is every other copy of the key. */
  end: readonly string[] | "all";
  /** Whether they go now, or after their wait. */
  when: "later" | "now";
  /** Keys given up to destroy now, each by who showed its own proof: nobody else can cut its wait short. */
  drop: readonly string[];
}

/** A copy added, and others ended: how the halves are rotated, and how a device whose cloud lost its half puts another. */
export function changeCopies(r: KeyRecord, c: CopiesChange, t: Terms): Change {
  const found = changing(r, c.keyId);
  if ("reason" in found) return refuse(found.reason);
  const { key } = found;
  const there = c.copy && key.copies.find((x) => x.id === c.copy!.id);
  if (there) return sameCopy(there, c.copy!) && there.version === c.version ? done : refuse("conflict");
  if (c.version !== key.version + 1) return refuse("conflict");
  if (c.copy && key.copies.length >= t.maxCopies * 2) return refuse("too_many_copies");

  const ended = (x: StoredCopy) => c.end === "all" || c.end.includes(x.id);
  const wait = (x: StoredCopy) => ({ ...x, endsAt: Math.min(x.endsAt ?? Infinity, t.now + t.graceMs) });
  let copies = key.copies.flatMap((x) => (!ended(x) ? [x] : c.when === "now" ? [] : [wait(x)]));
  if (c.copy) {
    // Past the limit, the copy used longest ago waits to go: the device it was made for puts another if it is in use.
    const live = copies.filter(inUse).sort((a, b) => lastUse(a) - lastUse(b));
    const extra = new Set(live.slice(0, Math.max(0, live.length + 1 - t.maxCopies)).map((x) => x.id));
    copies = copies.map((x) => (extra.has(x.id) ? wait(x) : x));
    copies.push(newCopy(c.copy, c.version, t.now));
  } else if (!key.code && !copies.some(inUse)) {
    return refuse("last_way");
  }
  return changed(r, withKey(r, { ...key, version: c.version, copies }).filter((k) => k.endsAt === null || !c.drop.includes(k.keyId)), t);
}

/** A new recovery code in place of the one there was, which stops working at once. */
export function changeCode(r: KeyRecord, c: { keyId: string; version: number; code: NewCode }, t: Terms): Change {
  const found = changing(r, c.keyId);
  if ("reason" in found) return refuse(found.reason);
  const { key } = found;
  if (key.code?.id === c.code.id) return key.code.sealed === c.code.sealed && sameCheck(key.code.check, c.code.check) ? done : refuse("conflict");
  if (c.version !== key.version + 1) return refuse("conflict");
  return changed(r, withKey(r, { ...key, version: c.version, code: { ...c.code, version: c.version, createdAt: t.now } }), t);
}

/** What a device asks for: a copy or a code by its id, with the check of the proof that it holds the other part. */
export interface Asked {
  id: string;
  check: string;
}

export interface Matched {
  copies: (StoredCopy | null)[];
  codes: (StoredCode | null)[];
  /** The key they are of (the first of them). */
  keyId: string | null;
}

/** The copies and codes asked for, each only if its proof is right, and none in `except`; null in the place of every other. */
export function matching(r: KeyRecord, asked: { copies: readonly Asked[]; codes: readonly Asked[] }, except: ReadonlySet<string> = new Set()): Matched {
  const held = r.keys.flatMap((k) => k.copies.map((c) => ({ c, keyId: k.keyId })));
  const codes = r.keys.flatMap((k) => (k.code ? [{ c: k.code, keyId: k.keyId }] : []));
  const find = <T extends Asked>(list: { c: T; keyId: string }[], a: Asked) => list.find(({ c }) => c.id === a.id && !except.has(c.id) && sameCheck(c.check, a.check)) ?? null;
  const found = { copies: asked.copies.map((a) => find(held, a)), codes: asked.codes.map((a) => find(codes, a)) };
  return {
    copies: found.copies.map((x) => x?.c ?? null),
    codes: found.codes.map((x) => x?.c ?? null),
    keyId: [...found.copies, ...found.codes].find((x) => x)?.keyId ?? null,
  };
}

const eachCopy = (r: KeyRecord, change: (c: StoredCopy) => StoredCopy): KeyRecord => ({ ...r, keys: r.keys.map((k) => ({ ...k, copies: k.copies.map(change) })) });

/** The record with when those copies were handed over. */
export function handedOver(r: KeyRecord, m: Matched, now: number): KeyRecord {
  const ids = new Set(m.copies.flatMap((c) => (c ? [c.id] : [])));
  return eachCopy(r, (c) => (ids.has(c.id) ? { ...c, releasedAt: now } : c));
}

/** A device says that this copy's half is in its cloud, and good: so it isn't taken for one that nobody uses. */
export function markUsed(r: KeyRecord, a: Asked, now: number): Change {
  const copy = matching(r, { copies: [a], codes: [] }).copies[0];
  if (!copy) return refuse(r.deletedAt === null ? "wrong_proof" : "gone");
  return now - lastUse(copy) < DAY ? done : { ok: true, record: eachCopy(r, (c) => (c.id === copy.id ? { ...c, usedAt: now } : c)) };
}

/** The account is deleted: every half B, seal and code gone, and a note that it was, for a day. */
export const deleted = (r: KeyRecord, t: Pick<Terms, "now" | "mark">): KeyRecord => ({ ...emptyRecord(), change: r.change + 1, marks: named(r, t.mark), deletedAt: t.now });

/**
 * A record read back from a database. Throws for one this version can't read: it is never taken as "no key". What isn't a
 * key and isn't there, or isn't what it should be, is dropped instead: the devices hear it again.
 */
export function parseRecord(text: string): KeyRecord {
  let r: KeyRecord | null = null;
  try {
    r = JSON.parse(text) as KeyRecord;
  } catch {
    // Thrown below, without the parser's own message: it may quote what it was reading, and that has half B.
  }
  if (r?.v !== 1 || !Array.isArray(r.keys) || !Number.isSafeInteger(r.change)) throw new Error("a direct-keys record this version can't read");
  const list = <T>(v: T[]): T[] => (Array.isArray(v) ? v : []);
  return { ...r, marks: list(r.marks), ended: list(r.ended), endedKeys: list(r.endedKeys) };
}
