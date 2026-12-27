/**
 * Bytes and base64url, with nothing but what every runtime has (`btoa`, `atob`, `TextEncoder`): Node, Deno, Bun,
 * Workers and browsers alike.
 */

/**
 * Bytes backed by a plain ArrayBuffer. WebCrypto takes ArrayBuffer-backed views, which every array made here is;
 * TypeScript 5.7 and later type a bare `Uint8Array` as possibly SharedArrayBuffer-backed, so the helpers say which
 * kind they return.
 */
export type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();

export function utf8(text: string): Bytes {
  return encoder.encode(text) as Bytes;
}

export function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** base64url without padding. Every value here is short, so there is no need to go in chunks. */
export function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * base64url read back, strictly: exactly `length` bytes, no padding, no other alphabet, and the one way of writing
 * them (the spare bits of the last character at zero). Anything else is null, so two texts never mean the same bytes.
 */
export function fromB64url(text: unknown, length: number): Bytes | null {
  if (typeof text !== "string" || text.length !== Math.ceil((length * 4) / 3) || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out.length === length && b64url(out) === text ? out : null;
}

/** Two values compared in time that doesn't depend on where they differ. */
export function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
