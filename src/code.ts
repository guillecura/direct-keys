/**
 * The recovery code: 26 random symbols of Crockford's base32 (130 bits), and four more that check them, in six groups
 * of five. It is made on the device, shown once, and never leaves it: what opens the key is derived from it there.
 *
 *   7K2QX-9MZ4T-…
 *
 * It is read loosely: any case, with or without the hyphens, O as 0, I and L as 1, as Crockford's base32 asks.
 */

import { random, sha256 } from "./crypto.ts";
import { context } from "./format.ts";

/** Crockford's 32 symbols: no I, L, O or U. */
export const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** The random symbols, five bits each: 130 bits. */
export const CODE_SYMBOLS = 26;
/** The symbols that check them: a mistyped code passes once in a million. */
export const CHECK_SYMBOLS = 4;
const GROUP = 5;

/** The four check symbols: the first 20 bits of a SHA-256 of the 26. */
async function checkSymbols(symbols: string): Promise<string> {
  const h = await sha256(context("code-check", symbols));
  const bits = (h[0]! << 16) | (h[1]! << 8) | h[2]!;
  return [19, 14, 9, 4].map((shift) => ALPHABET[(bits >> shift) & 31]).join("");
}

/** The 26 symbols as the person sees them: with their check, in groups of five. */
export async function writeCode(symbols: string): Promise<string> {
  const all = symbols + (await checkSymbols(symbols));
  return all.match(new RegExp(`.{${GROUP}}`, "g"))!.join("-");
}

/** 26 new symbols. A byte's five low bits are uniform, since 256 is a multiple of 32. */
export function newSymbols(): string {
  return Array.from(random(CODE_SYMBOLS), (b) => ALPHABET[b & 31]).join("");
}

export type CodeProblem =
  /** Fewer or more symbols than a code has: still being typed, or a piece is missing. */
  | "code_incomplete"
  /** A symbol no code has (a U, a letter with an accent). */
  | "code_symbol"
  /** The right length, but the check says a symbol was misread or two were swapped. */
  | "code_typo";

/**
 * What may sit between a code's symbols: spaces and line breaks of any kind, and hyphens, with the dashes phone
 * keyboards turn them into. Written out as code points, so the three clients skip the same ones.
 */
const between = (point: number) =>
  (point >= 0x09 && point <= 0x0d) || (point >= 0x2000 && point <= 0x200d) || (point >= 0x2010 && point <= 0x2015) ||
  [0x20, 0x2d, 0x2e, 0x5f, 0x85, 0xa0, 0xad, 0xb7, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x2060, 0x2212, 0x3000, 0xfeff].includes(point);

/** What a person typed, as the 26 symbols it stands for, or what is wrong with it. Nothing is asked of a server. */
export async function readCode(typed: string): Promise<{ ok: true; symbols: string } | { ok: false; reason: CodeProblem }> {
  let text = "";
  for (const c of typed) {
    if (between(c.codePointAt(0)!)) continue;
    const at = c.length === 1 ? c.charCodeAt(0) : 0;
    // By hand and only over ASCII: a language's own upper case has surprises (a dotless i).
    const up = at >= 97 && at <= 122 ? String.fromCharCode(at - 32) : c;
    const symbol = up === "O" ? "0" : up === "I" || up === "L" ? "1" : up;
    if (!ALPHABET.includes(symbol)) return { ok: false, reason: "code_symbol" };
    text += symbol;
  }
  if (text.length !== CODE_SYMBOLS + CHECK_SYMBOLS) return { ok: false, reason: "code_incomplete" };
  const symbols = text.slice(0, CODE_SYMBOLS);
  return (await checkSymbols(symbols)) === text.slice(CODE_SYMBOLS) ? { ok: true, symbols } : { ok: false, reason: "code_typo" };
}
