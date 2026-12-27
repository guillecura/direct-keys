/**
 * What the server keeps of a person, and every way it changes, as plain functions from one record to the next: no
 * database, no request, no clock of their own. A record is one document, written whole or not at all (store.ts), so
 * there is no half-made change to find later.
 *
 * What a record holds opens nothing: half B and the root key sealed by both halves (half A is in the person's cloud),
 * the root key sealed by the recovery code (which the person wrote down), and the SHA-256 of the proofs of holding
 * each of them.
 *
 * Two rules everywhere: a way back is added, never replaced; and what goes, goes after a wait (30 days unless told),
 * because the server can't know whether the half that takes its place has reached the person's cloud yet.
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
  keyId: string;
  /** Counts the changes: each names the one it makes, so two devices at once can't both win. */
  version: number;
  /** The SHA-256 of the proof of holding the root key. */
  check: string;
  createdAt: number;
  /** When a key the person gave up goes. Null for the account's key. */
  endsAt: number | null;
  copies: StoredCopy[];
  code: StoredCode | null;
}

export interface KeyRecord {
  v: 1;
  /** The account's key (`endsAt` null), and those given up that still wait. */
  keys: StoredKey[];
  /** The account was deleted: nothing of it is left, and for a day nothing is taken from a session from before (a token still alive). */
  deletedAt: number | null;
}

export type NewCopy = Pick<StoredCopy, "id" | "place" | "half" | "check" | "sealed">;
export type NewCode = Pick<StoredCode, "id" | "check" | "sealed">;

export interface Terms {
  now: number;
  /** How long a copy that was replaced, or a key given up, can still be restored. */
  graceMs: number;
  /** Copies in use at once. */
  maxCopies: number;
}

export type Refusal =
  /** The account's key, or its version, isn't the one named: read the status again. */
  | "conflict"
  /** The proof isn't the root key's. */
  | "wrong_proof"
  /** Copies in use and waiting to go have reached twice `maxCopies`. */
  | "too_many_copies"
  /** Keys given up lately have reached five. */
  | "too_many_keys"
  /** It would leave the key with no copy and no code. */
  | "last_way"
  /** The account was deleted. */
  | "gone";

/** `record` null: nothing to write, it was done already (the same request again). */
export type Change = { ok: true; record: KeyRecord | null } | { ok: false; reason: Refusal };

const MAX_GIVEN_UP = 5;
/** How long a deleted account's record says so: longer than any access token of its sessions lasts. */
export const GONE_MS = 86_400_000;

export const emptyRecord = (): KeyRecord => ({ v: 1, keys: [], deletedAt: null });
export const currentKey = (r: KeyRecord): StoredKey | null => r.keys.find((k) => k.endsAt === null) ?? null;

const refuse = (reason: Refusal): Change => ({ ok: false, reason });
const done: Change = { ok: true, record: null };
const past = (endsAt: number | null, now: number) => endsAt !== null && endsAt <= now;

/** The check a proof gives compared with the one kept, in time that says nothing. */
export function sameCheck(a: string, b: string): boolean {
  const [x, y] = [fromB64url(a, PROOF_BYTES), fromB64url(b, PROOF_BYTES)];
  return !!x && !!y && same(x, y);
}

/** The record without what is past its end: a copy or a key whose time came is never handed over again. */
export function swept(r: KeyRecord, now: number): KeyRecord {
  return {
    ...r,
    keys: r.keys.filter((k) => !past(k.endsAt, now)).map((k) => ({ ...k, copies: k.copies.filter((c) => !past(c.endsAt, now)) })),
  };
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
const lastUse = (c: StoredCopy) => Math.max(c.createdAt, c.releasedAt ?? 0);

/**
 * The account's first key; or, with `replaces`, another in place of the one it has, which then waits out its time
 * instead of going at once: a person who starts over because a half hadn't arrived yet can still go back. A key given
 * up earlier is taken back the same way, by who proves holding it.
 */
export function setKey(r: KeyRecord, k: { keyId: string; check: string; copy: NewCopy | null; code: NewCode | null; replaces: string | null }, t: Terms): Change {
  if (r.deletedAt !== null) return refuse("gone");
  const now = currentKey(r);
  if (now?.keyId === k.keyId) {
    // The same key again: the answer to the first try was lost. Anything else under its id is refused.
    const again = sameCheck(now.check, k.check) && (!k.copy || now.copies.some((c) => sameCopy(c, k.copy!))) && (!k.code || now.code?.id === k.code.id);
    return again ? done : refuse("conflict");
  }
  if ((now?.keyId ?? null) !== k.replaces) return refuse("conflict");
  const others = r.keys.filter((x) => x !== now);
  const givenUp = now ? [{ ...now, endsAt: t.now + t.graceMs }] : [];

  const back = others.find((x) => x.keyId === k.keyId);
  if (back) {
    if (!sameCheck(back.check, k.check)) return refuse("wrong_proof");
    // It comes back as it was; a copy or a code for it is a change of its own, after.
    if (k.copy || k.code) return refuse("conflict");
    return { ok: true, record: { ...r, keys: [{ ...back, endsAt: null }, ...givenUp, ...others.filter((x) => x !== back)] } };
  }
  // Refused, not made room for: whoever has a session could otherwise push the person's own key out by starting over.
  if (others.length + givenUp.length > MAX_GIVEN_UP) return refuse("too_many_keys");
  const key: StoredKey = {
    keyId: k.keyId,
    version: 1,
    check: k.check,
    createdAt: t.now,
    endsAt: null,
    copies: k.copy ? [{ ...k.copy, version: 1, createdAt: t.now, releasedAt: null, endsAt: null }] : [],
    code: k.code ? { ...k.code, version: 1, createdAt: t.now } : null,
  };
  return { ok: true, record: { ...r, keys: [key, ...givenUp, ...others] } };
}

/** The key a change is about, when it is the account's, the proof is its root key's and the version is the next one. */
function changing(r: KeyRecord, c: { keyId: string; check: string }): { key: StoredKey } | { reason: Refusal } {
  if (r.deletedAt !== null) return { reason: "gone" };
  const key = currentKey(r);
  if (!key || key.keyId !== c.keyId) return { reason: "conflict" };
  return sameCheck(key.check, c.check) ? { key } : { reason: "wrong_proof" };
}

const withKey = (r: KeyRecord, key: StoredKey): KeyRecord => ({ ...r, keys: r.keys.map((k) => (k.keyId === key.keyId ? key : k)) });

export interface CopiesChange {
  keyId: string;
  /** The proof's check. */
  check: string;
  /** The version this change makes: one more than the record's. */
  version: number;
  copy: NewCopy | null;
  /** The copies the new one takes the place of; `"all"` is every other copy, and every key given up. */
  end: readonly string[] | "all";
  /** Whether they go now, or after their wait. */
  when: "later" | "now";
}

/** A copy added, and others ended: how the halves are rotated, and how a device whose cloud lost its half puts another. */
export function changeCopies(r: KeyRecord, c: CopiesChange, t: Terms): Change {
  const found = changing(r, c);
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
    copies.push({ ...c.copy, version: c.version, createdAt: t.now, releasedAt: null, endsAt: null });
  } else if (!key.code && !copies.some(inUse)) {
    return refuse("last_way");
  }
  const next = withKey(r, { ...key, version: c.version, copies });
  return { ok: true, record: c.end === "all" && c.when === "now" ? { ...next, keys: next.keys.filter((k) => k.endsAt === null) } : next };
}

/** A new recovery code in place of the one there was, which stops working at once. */
export function changeCode(r: KeyRecord, c: { keyId: string; check: string; version: number; code: NewCode }, t: Pick<Terms, "now">): Change {
  const found = changing(r, c);
  if ("reason" in found) return refuse(found.reason);
  const { key } = found;
  if (key.code?.id === c.code.id) return key.code.sealed === c.code.sealed && sameCheck(key.code.check, c.code.check) ? done : refuse("conflict");
  if (c.version !== key.version + 1) return refuse("conflict");
  return { ok: true, record: withKey(r, { ...key, version: c.version, code: { ...c.code, version: c.version, createdAt: t.now } }) };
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

/** The copies and codes asked for, each only if its proof is right; null in the place of every other. */
export function matching(r: KeyRecord, asked: { copies: readonly Asked[]; codes: readonly Asked[] }): Matched {
  const held = r.keys.flatMap((k) => k.copies.map((c) => ({ c, keyId: k.keyId })));
  const codes = r.keys.flatMap((k) => (k.code ? [{ c: k.code, keyId: k.keyId }] : []));
  const find = <T extends Asked>(list: { c: T; keyId: string }[], a: Asked) => list.find(({ c }) => c.id === a.id && sameCheck(c.check, a.check)) ?? null;
  const found = { copies: asked.copies.map((a) => find(held, a)), codes: asked.codes.map((a) => find(codes, a)) };
  return {
    copies: found.copies.map((x) => x?.c ?? null),
    codes: found.codes.map((x) => x?.c ?? null),
    keyId: [...found.copies, ...found.codes].find((x) => x)?.keyId ?? null,
  };
}

/** The record with when those copies were handed over. */
export function handedOver(r: KeyRecord, m: Matched, now: number): KeyRecord {
  const ids = new Set(m.copies.flatMap((c) => (c ? [c.id] : [])));
  return { ...r, keys: r.keys.map((k) => ({ ...k, copies: k.copies.map((c) => (ids.has(c.id) ? { ...c, releasedAt: now } : c)) })) };
}

/** The account is deleted: every half B, seal and code gone, and a note that it was, for a day. */
export const deleted = (now: number): KeyRecord => ({ v: 1, keys: [], deletedAt: now });

/** A record read back from a database. Throws for one this version can't read: it is never taken as "no key". */
export function parseRecord(text: string): KeyRecord {
  const r = JSON.parse(text) as KeyRecord;
  if (r?.v !== 1 || !Array.isArray(r.keys)) throw new Error("a direct-keys record this version can't read");
  return r;
}
