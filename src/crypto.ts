/**
 * The platform's crypto and nothing else: WebCrypto's random numbers, SHA-256, HKDF and AES-GCM, as Node, Deno, Bun,
 * Workers and browsers have them. No cipher, hash or curve is written here.
 */

import { concat, utf8, type Bytes } from "./bytes.ts";

/** HKDF's salt, the same everywhere: what tells one key from another is the context (format.ts). */
export const SALT = utf8("direct-keys/v1");

export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;

export function random(bytes: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(bytes));
}

export async function sha256(bytes: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** HKDF-SHA-256 (RFC 5869): `length` bytes from `secret`, for the use `info` names. */
export async function hkdf(secret: Bytes, info: Bytes, length = 32, salt: Bytes = SALT): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

/** AES-256-GCM: the nonce, the ciphertext and the 16-byte tag, in that order. The nonce is random unless a test fixes it. */
export async function sealBox(key: Bytes, plain: Bytes, aad: Bytes, nonce: Bytes = random(NONCE_BYTES)): Promise<Bytes> {
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 }, k, plain);
  return concat(nonce, new Uint8Array(sealed));
}

/** What `sealBox` sealed; null when the key, the associated data or a single bit is another. */
export async function openBox(key: Bytes, box: Bytes, aad: Bytes): Promise<Bytes | null> {
  if (box.length < NONCE_BYTES + TAG_BYTES) return null;
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
  try {
    const iv = box.slice(0, NONCE_BYTES);
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, k, box.slice(NONCE_BYTES)));
  } catch {
    return null;
  }
}
