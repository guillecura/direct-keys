/**
 * The format, version 1 (docs/FORMAT.md): how the root key is sealed by two halves, and by a recovery code; what
 * proves holding a half, a code or the root key without giving it; and how a half is written in the person's cloud.
 * The Swift and Kotlin clients do the same byte for byte, and vectors/v1.json holds the three to it.
 */

import { b64url, concat, fromB64url, utf8, type Bytes } from "./bytes.ts";
import { hkdf, openBox, random, sealBox, sha256, NONCE_BYTES, TAG_BYTES } from "./crypto.ts";

/** The root key, and each half: 32 bytes. */
export const KEY_BYTES = 32;
/** An id: 16 bytes, 22 characters of base64url. A copy's and a code's are random; a key's comes from the key (`keyIdOf`). */
export const ID_BYTES = 16;
/** A proof and a check: 32 bytes. */
export const PROOF_BYTES = 32;
const SEALED_BYTES = NONCE_BYTES + KEY_BYTES + TAG_BYTES;

/** What the root key's sealed text and a half's entry start with: the format's version. */
export const SEALED_PREFIX = "dk1.";
export const ENTRY_PREFIX = "dk1a";

/**
 * What a key is for, as bytes: a label and its fields, each with its length in front (four bytes, big-endian), so no
 * two lists of fields are ever the same bytes ("ab","c" and "a","bc").
 */
export function context(label: string, ...fields: string[]): Bytes {
  return concat(...[`direct-keys/v1/${label}`, ...fields].flatMap((field) => {
    const bytes = utf8(field);
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, bytes.length);
    return [length, bytes];
  }));
}

/** A sealed root key's place: whose it is, which key, which copy (or code) of it, and at which change of the account's. */
export interface Place {
  userId: string;
  keyId: string;
  /** The copy's id, or the recovery code's. */
  id: string;
  version: number;
}

const placed = (label: string, p: Place) => context(label, p.userId, p.keyId, p.id, String(p.version));

export const newId = () => b64url(random(ID_BYTES));
export const newKey = () => random(KEY_BYTES);
export const isId = (v: unknown): v is string => fromB64url(v, ID_BYTES) !== null;
export const isVersion = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1;

/**
 * A user's id: the app's own text for the person, 1 to 256 bytes with no control characters. It is part of what the
 * key is sealed with, so it has to be the same text on every platform.
 */
export const isUserId = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && utf8(v).length <= 256 && [...v].every((c) => c.codePointAt(0)! > 0x1f && c.codePointAt(0) !== 0x7f);

// MARK: Sealed by two halves

/** The wrapping key: HKDF-SHA-256 over both halves, the person's first. One alone, or the two swapped, gives another key. */
export function wrappingKey(personal: Bytes, server: Bytes, p: Place): Promise<Bytes> {
  if (personal.length !== KEY_BYTES || server.length !== KEY_BYTES) throw new TypeError("a half is 32 bytes");
  return hkdf(concat(personal, server), placed("halves", p));
}

/** The root key sealed by its two halves, for that place alone. `nonce` only in tests. */
export async function sealWithHalves(root: Bytes, personal: Bytes, server: Bytes, p: Place, nonce?: Bytes): Promise<string> {
  if (root.length !== KEY_BYTES) throw new TypeError("a root key is 32 bytes");
  return SEALED_PREFIX + b64url(await sealBox(await wrappingKey(personal, server, p), root, placed("root", p), nonce));
}

/** The root key, or null: another half, another person, another copy or version, or a bit changed. */
export async function openWithHalves(sealed: string, personal: Bytes, server: Bytes, p: Place): Promise<Bytes | null> {
  const box = sealedBytes(sealed);
  if (!box || personal.length !== KEY_BYTES || server.length !== KEY_BYTES) return null;
  return openBox(await wrappingKey(personal, server, p), box, placed("root", p));
}

// MARK: Sealed by the recovery code

/**
 * The key a recovery code gives: HKDF over its 26 symbols' ASCII (code.ts), one text for one code. The code carries 130
 * random bits, so there is no guesser to slow down with a password hash.
 */
export const codeKey = (symbols: string, p: Place): Promise<Bytes> => hkdf(utf8(symbols), placed("code", p));

export async function sealWithCode(root: Bytes, symbols: string, p: Place, nonce?: Bytes): Promise<string> {
  if (root.length !== KEY_BYTES) throw new TypeError("a root key is 32 bytes");
  return SEALED_PREFIX + b64url(await sealBox(await codeKey(symbols, p), root, placed("root-by-code", p), nonce));
}

export async function openWithCode(sealed: string, symbols: string, p: Place): Promise<Bytes | null> {
  const box = sealedBytes(sealed);
  return box && openBox(await codeKey(symbols, p), box, placed("root-by-code", p));
}

const sealedBytes = (sealed: string) => (sealed.startsWith(SEALED_PREFIX) ? fromB64url(sealed.slice(SEALED_PREFIX.length), SEALED_BYTES) : null);
export const isSealed = (v: unknown): v is string => typeof v === "string" && sealedBytes(v) !== null;

// MARK: Proofs

/**
 * A proof of holding a secret without giving it: a value derived from it one way, for one place. The server keeps its
 * SHA-256 (the check) and hands half B over only to who shows the proof of half A, a code's copy only to who shows the
 * code's, and changes a key only for who shows the root key's.
 */
export const halfProof = (personal: Bytes, p: Omit<Place, "version">) => hkdf(personal, context("proof/half", p.userId, p.keyId, p.id));
export const codeProof = (symbols: string, p: Omit<Place, "version">) => hkdf(utf8(symbols), context("proof/code", p.userId, p.keyId, p.id));
export const rootProof = (root: Bytes, userId: string) => hkdf(root, context("proof/root", userId));

/** What the server keeps of a half's proof, and of a code's. */
export const checkOf = async (proof: Bytes): Promise<string> => b64url(await sha256(proof));

/**
 * A key's id: the first 16 bytes of its proof's SHA-256. It comes from the key and nobody chooses it, so the same key is
 * never there under two ids, nor two keys under one, and the server, which is only shown proofs, can't be told another's.
 */
export const keyIdOf = async (proof: Bytes): Promise<string> => b64url((await sha256(proof)).slice(0, ID_BYTES));
/** The id of that root key, for that person. */
export const keyId = async (root: Bytes, userId: string): Promise<string> => keyIdOf(await rootProof(root, userId));

// MARK: The app's own keys

/** A 32-byte key for one use of the app's, from the root key: "documents", "notes". Another name is another key. */
export const appKey = (root: Bytes, name: string) => hkdf(root, context("app", name));

// MARK: A half in the person's cloud

/** The name a person's halves go under in their cloud: a hash, so the entry says nothing of whose account it is. */
export const accountTag = async (namespace: string, userId: string): Promise<string> => b64url((await sha256(context("account", namespace, userId))).slice(0, ID_BYTES));

/** Half A as it is kept in the person's cloud: which copy it opens, when it was made, and the half. */
export interface Half {
  keyId: string;
  id: string;
  version: number;
  /** When the device that made it said it was (milliseconds). */
  madeAt: number;
  personal: Bytes;
}

const entryCheck = async (body: string) => b64url((await sha256(utf8(body))).slice(0, 6));

/** One line of text, with a checksum that tells a damaged entry from one that belongs to another copy. */
export async function writeHalf(h: Half): Promise<string> {
  const body = [ENTRY_PREFIX, h.keyId, h.id, h.version, h.madeAt, b64url(h.personal)].join(".");
  return `${body}.${await entryCheck(body)}`;
}

/** The half in an entry, or null for one cut short, altered, or of a format this version doesn't know. */
export async function readHalf(entry: string): Promise<Half | null> {
  const parts = entry.split(".");
  if (parts.length !== 7 || parts[0] !== ENTRY_PREFIX) return null;
  const [, keyId, id, version, madeAt, half, check] = parts as [string, string, string, string, string, string, string];
  if ((await entryCheck(parts.slice(0, 6).join("."))) !== check) return null;
  const personal = fromB64url(half, KEY_BYTES);
  if (!isId(keyId) || !isId(id) || !personal || !/^[1-9]\d{0,14}$/.test(version) || !/^(?:0|[1-9]\d{0,14})$/.test(madeAt)) return null;
  return { keyId, id, version: Number(version), madeAt: Number(madeAt), personal };
}
