/**
 * What a device keeps, in the one text of its store: a format too (docs/FORMAT.md), the same in the three clients, which
 * read each other's (vectors/kept.json). A text outlives the version that wrote it, so whatever isn't a key and can't be
 * understood is dropped: what this device remembers of the server and of the paper is heard again at the next look. Never a
 * key: one that can't be read leaves the whole text as it is.
 */

import { fromB64url } from "./bytes.ts";
import { isId, isVersion, KEY_BYTES } from "./format.ts";
import type { LastSeen } from "./rules.ts";

/** What a device sends of a copy it made, with the entry for the person's cloud. */
export interface MadeCopy {
  id: string;
  version: number;
  place: string;
  entry: string;
  half: string;
  proof: string;
  sealed: string;
}

export interface MakingKey {
  what: "key";
  keyId: string;
  root: string;
  /** The app had it, or this device did: it may have sealed something already. */
  brought: boolean;
  /** The account's key that it takes the place of; null when there was none. */
  replaces: string | null;
  copy: MadeCopy | null;
}

export interface MakingCopy {
  what: "copy";
  keyId: string;
  copy: MadeCopy;
}

/** Something under way, written down before it starts, so a device that stops halfway goes on with the same one. */
export type Making = MakingKey | MakingCopy;

/** A key as this device keeps it. */
export interface HeldKey {
  id: string;
  root: string;
  /** The newest recovery code of it that this device has heard of: when it was made (the server's clock), and the name of the last change then. */
  code?: { id: string; at: number; mark: string };
  /** Codes this device sent, and never heard whether they were taken: nobody knows if they are on the person's paper. */
  asked?: string[];
  /** Made for a request the server never answered. It sealed nothing, and is kept in case that got there. */
  unused?: true;
  /** It was the account's on the server this device knew, or this device made it so in the place of another: `stands` (rules.ts). */
  known?: true;
  /** It is the first that the account had on that server, and since when it is the account's. */
  first?: number;
}

export interface Local {
  v: 1;
  /** The account's key as this device last knew it; null when the account moved to one it can't open. */
  current: string | null;
  keys: HeldKey[];
  making: Making | null;
  /** The last this device saw of the server it knows. */
  seen: LastSeen | null;
}

export const EMPTY: Local = { v: 1, current: null, keys: [], making: null, seen: null };

const object = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const isText = (v: unknown): v is string => typeof v === "string";
const isWhole = (v: unknown): v is number => Number.isSafeInteger(v);
const texts = (v: unknown): string[] => (Array.isArray(v) && v.every(isText) ? v : []);

function heldOf(v: unknown): HeldKey | null {
  const k = object(v);
  if (!k || !isId(k.id) || !isText(k.root) || !fromB64url(k.root, KEY_BYTES)) return null;
  const [code, asked] = [object(k.code), texts(k.asked)];
  return {
    id: k.id, root: k.root,
    ...(code && isId(code.id) && isWhole(code.at) ? { code: { id: code.id, at: code.at, mark: isText(code.mark) ? code.mark : "" } } : {}),
    ...(asked.length ? { asked } : {}),
    ...(k.unused === true ? { unused: true as const } : {}),
    ...(k.known === true ? { known: true as const } : {}),
    ...(isWhole(k.first) ? { first: k.first } : {}),
  };
}

function madeOf(v: unknown): MadeCopy | null {
  const c = object(v);
  if (!c || !isId(c.id) || !isVersion(c.version)) return null;
  const { id, version, place, entry, half, proof, sealed } = c;
  return isText(place) && isText(entry) && isText(half) && isText(proof) && isText(sealed) ? { id, version, place, entry, half, proof, sealed } : null;
}

function seenOf(v: unknown): LastSeen | null {
  const s = object(v);
  if (!s || !isWhole(s.change) || !isText(s.mark) || !isWhole(s.at)) return null;
  return { change: s.change, mark: s.mark, at: s.at, ways: texts(s.ways), ...(isWhole(s.away) ? { away: s.away } : {}) };
}

/** The text read back; null when it is another version's, or has a key that can't be read. That is never "no key", and is never written over. */
export function readLocal(text: string): Local | null {
  let o: Record<string, unknown> | null = null;
  try {
    o = object(JSON.parse(text));
  } catch {
    // Below.
  }
  if (o?.v !== 1 || !Array.isArray(o.keys)) return null;
  const keys = o.keys.map(heldOf);
  if (!keys.every((k) => k !== null)) return null;
  const here = (id: unknown): id is string => keys.some((k) => k.id === id);

  const m = object(o.making);
  const copy = madeOf(m?.copy);
  let making: Making | null = null;
  if (m && "root" in m) {
    if (!isId(m.keyId) || !isText(m.root) || !fromB64url(m.root, KEY_BYTES)) return null;
    const { keyId, root, brought, replaces } = m;
    if (typeof brought === "boolean" && (replaces === null || isId(replaces))) making = { what: "key", keyId, root, brought, replaces, copy };
    // How it was to be finished can't be understood, and the key can: it stays.
    else if (!here(keyId)) keys.push({ id: keyId, root, ...(brought === false ? { unused: true as const } : {}) });
  } else if (m && copy && here(m.keyId)) making = { what: "copy", keyId: m.keyId, copy };
  return { v: 1, current: here(o.current) ? o.current : null, keys, making, seen: seenOf(o.seen) };
}
