/**
 * vectors/v1.json: the values the TypeScript, Swift and Kotlin code all have to give, byte for byte, so what one seals
 * the others open; and the cases of rules.ts they all have to decide alike.
 *
 *   npm run vectors      # writes it again
 *
 * Format 1 has shipped once a version is published: from then on this file only gains cases. `test/vectors.test.ts`
 * fails when the code gives anything else than what is written there, and checks it with node:crypto as well, which
 * this package doesn't use.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { b64url, utf8, type Bytes } from "../src/bytes.ts";
import { readCode, writeCode } from "../src/code.ts";
import {
  accountTag, appKey, checkOf, codeKey, codeProof, context, halfProof, rootProof, sealWithCode, sealWithHalves, wrappingKey, writeHalf, type Place,
} from "../src/format.ts";
import { copyStep, RENEW_MS, step, STRAY_MS, strays, type HalvesSeen, type Seen } from "../src/rules.ts";

export const FILE = new URL("../vectors/v1.json", import.meta.url);

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
/** `n` bytes counting up from `from`: easy to see, and nobody's key. */
const run = (from: number, n: number): Bytes => Uint8Array.from({ length: n }, (_, i) => (from + i) & 255);

const ID = { key: b64url(run(0x10, 16)), copy: b64url(run(0x20, 16)), code: b64url(run(0x30, 16)), other: b64url(run(0x40, 16)) };
const ROOT = run(0x01, 32);
const PERSONAL = run(0x61, 32);
const SERVER = run(0xa1, 32);
const NONCE = run(0xf0, 12);
const SYMBOLS = "0123456789ABCDEFGHJKMNPQRS";

async function copyVector(userId: string, version: number) {
  const p: Place = { userId, keyId: ID.key, id: ID.copy, version };
  const proof = await halfProof(PERSONAL, p);
  return {
    userId, keyId: p.keyId, id: p.id, version,
    root: hex(ROOT), personalHalf: hex(PERSONAL), serverHalf: hex(SERVER), nonce: hex(NONCE),
    wrappingKey: hex(await wrappingKey(PERSONAL, SERVER, p)),
    sealed: await sealWithHalves(ROOT, PERSONAL, SERVER, p, NONCE),
    halfProof: b64url(proof),
    halfCheck: await checkOf(proof),
    madeAt: 1764700000000,
    entry: await writeHalf({ keyId: p.keyId, id: p.id, version, madeAt: 1764700000000, personal: PERSONAL }),
  };
}

async function codeVector(userId: string, version: number) {
  const p: Place = { userId, keyId: ID.key, id: ID.code, version };
  const proof = await codeProof(SYMBOLS, p);
  return {
    userId, keyId: p.keyId, id: p.id, version, symbols: SYMBOLS, code: await writeCode(SYMBOLS),
    root: hex(ROOT), nonce: hex(NONCE),
    codeKey: hex(await codeKey(SYMBOLS, p)),
    sealed: await sealWithCode(ROOT, SYMBOLS, p, NONCE),
    codeProof: b64url(proof),
    codeCheck: await checkOf(proof),
  };
}

async function typedCodes() {
  const code = await writeCode(SYMBOLS);
  const [first, second, ...rest] = code.split("-") as [string, string, ...string[]];
  const dash = String.fromCharCode(0x2013);
  const typed = [
    code,
    code.toLowerCase(),
    code.replaceAll("-", ""),
    code.replaceAll("-", " "),
    `  ${code.replaceAll("-", dash)}\n`,
    // What Crockford's base32 reads as another symbol: O as 0, I and L as 1.
    code.replace("01", "Oi"),
    code.replace("01", "oL"),
    // Mistakes: a symbol misread, two groups swapped, one missing, one too many, a symbol no code has.
    code.replace("5", "S"),
    [second, first, ...rest].join("-"),
    code.slice(0, -1),
    `${code}0`,
    code.replace("5", "U"),
    code.replace("5", String.fromCharCode(0xd1)),
    "",
  ];
  return Promise.all(typed.map(async (text) => {
    const r = await readCode(text);
    return { typed: text, ...(r.ok ? { symbols: r.symbols } : { reason: r.reason }) };
  }));
}

/** A copy that opens, with one thing changed at a time: none of these may open, in any language. */
async function refusedCopies() {
  const good = await copyVector("7d1f3c2e-0b7e-4e2b-9a49-3c1b8e7e2f10", 1);
  const base = { userId: good.userId, keyId: good.keyId, id: good.id, version: 1, personalHalf: good.personalHalf, serverHalf: good.serverHalf, sealed: good.sealed };
  const flip = (at: number) => {
    const body = Uint8Array.from(atob(good.sealed.slice(4).replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
    body[at]! ^= 1;
    return `dk1.${b64url(body)}`;
  };
  return [
    { why: "another half A", ...base, personalHalf: hex(run(0x62, 32)) },
    { why: "another half B", ...base, serverHalf: hex(run(0xa2, 32)) },
    { why: "the halves swapped", ...base, personalHalf: good.serverHalf, serverHalf: good.personalHalf },
    { why: "one half used twice", ...base, serverHalf: good.personalHalf },
    { why: "another person", ...base, userId: "7d1f3c2e-0b7e-4e2b-9a49-3c1b8e7e2f11" },
    { why: "the same id in upper case", ...base, userId: good.userId.toUpperCase() },
    { why: "another key", ...base, keyId: ID.other },
    { why: "another copy", ...base, id: ID.other },
    { why: "another version", ...base, version: 2 },
    { why: "a bit of the nonce", ...base, sealed: flip(0) },
    { why: "a bit of the sealed key", ...base, sealed: flip(12) },
    { why: "a bit of the tag", ...base, sealed: flip(59) },
    { why: "cut short", ...base, sealed: good.sealed.slice(0, -4) },
    { why: "another format", ...base, sealed: `dk2.${good.sealed.slice(4)}` },
    { why: "no format", ...base, sealed: good.sealed.slice(4) },
    { why: "empty", ...base, sealed: "" },
  ];
}

async function entries() {
  const good = (await copyVector("7d1f3c2e-0b7e-4e2b-9a49-3c1b8e7e2f10", 3)).entry;
  return {
    good,
    damaged: [
      "", "dk1a", good.slice(0, -1), good.slice(0, 60), `${good}.x`, good.replace("dk1a", "dk2a"), good.replace(".3.", ".4."),
      `${good.slice(0, -9)}A${good.slice(-8)}`, ` ${good}`,
    ],
  };
}

const none: HalvesSeen = { state: "read", matching: [], others: 0, damaged: 0 };
const some: HalvesSeen = { state: "read", matching: ["c1"], others: 1, damaged: 0 };
const seen: (Seen & { name: string })[] = [
  { name: "a key here, the server can't be read", here: "other", account: "unknown", halves: { state: "unreadable" }, create: true },
  { name: "nothing here, the server can't be read: nothing is made", here: "none", account: "unknown", halves: some, create: true },
  { name: "a key here, the account has none: it is put there", here: "other", account: "none", halves: none, create: true },
  { name: "the same when it may not make one: it doesn't have to", here: "other", account: "none", halves: none, create: false },
  { name: "nothing anywhere: the first key", here: "none", account: "none", halves: none, create: true },
  { name: "nothing anywhere, whatever is in the cloud", here: "none", account: "none", halves: { state: "read", matching: [], others: 1, damaged: 1 }, create: true },
  { name: "nothing anywhere, and told not to", here: "none", account: "none", halves: none, create: false },
  { name: "the account's key here", here: "same", account: "key", halves: none, create: true },
  { name: "the account's key here, whatever the cloud says", here: "same", account: "key", halves: { state: "unreadable" }, create: true },
  { name: "a new device with the right half", here: "none", account: "key", halves: some, create: true },
  { name: "an earlier key here, and the right half", here: "other", account: "key", halves: some, create: true },
  { name: "a new device, the cloud empty", here: "none", account: "key", halves: none, create: true },
  { name: "a new device, another account's cloud", here: "none", account: "key", halves: { state: "read", matching: [], others: 1, damaged: 0 }, create: true },
  { name: "a new device, a half cut short", here: "none", account: "key", halves: { state: "read", matching: [], others: 0, damaged: 1 }, create: true },
  { name: "a new device, one of each", here: "none", account: "key", halves: { state: "read", matching: [], others: 1, damaged: 1 }, create: true },
  { name: "a new device, no cloud", here: "none", account: "key", halves: { state: "no-store" }, create: true },
  { name: "a new device, a cloud that can't be read", here: "none", account: "key", halves: { state: "unreadable" }, create: true },
  { name: "an earlier key here, nothing else", here: "other", account: "key", halves: none, create: true },
];

const NOW = 1764700000000;
const copySteps: { name: string; halves: HalvesSeen; copies: { id: string; endsAt: number | null }[]; now: number }[] = [
  { name: "a half of a copy in use", halves: some, copies: [{ id: "c1", endsAt: null }], now: NOW },
  { name: "a half of a copy with time left", halves: some, copies: [{ id: "c1", endsAt: NOW + RENEW_MS + 1 }], now: NOW },
  { name: "a half of a copy about to go", halves: some, copies: [{ id: "c1", endsAt: NOW + RENEW_MS }], now: NOW },
  { name: "the cloud cleared", halves: none, copies: [{ id: "c1", endsAt: null }], now: NOW },
  { name: "another account's cloud", halves: { state: "read", matching: [], others: 2, damaged: 0 }, copies: [{ id: "c1", endsAt: null }], now: NOW },
  { name: "a half cut short", halves: { state: "read", matching: [], others: 0, damaged: 1 }, copies: [{ id: "c1", endsAt: null }], now: NOW },
  { name: "no copy yet", halves: none, copies: [], now: NOW },
  { name: "no cloud", halves: { state: "no-store" }, copies: [], now: NOW },
  { name: "a cloud that can't be read", halves: { state: "unreadable" }, copies: [{ id: "c1", endsAt: null }], now: NOW },
];
const straysCases = [
  { name: "one the server has, one it doesn't, one just made, one from tomorrow", known: ["c1"], now: NOW, halves: [
    { id: "c1", madeAt: 0 }, { id: "c2", madeAt: NOW - STRAY_MS - 1 }, { id: "c3", madeAt: NOW - STRAY_MS }, { id: "c4", madeAt: NOW + 86_400_000 },
  ] },
];

export async function vectors() {
  const root = { userId: "7d1f3c2e-0b7e-4e2b-9a49-3c1b8e7e2f10", keyId: ID.key };
  const proof = await rootProof(ROOT, root);
  const texts = [["halves", "a", "bc"], ["halves", "ab", "c"], ["app", ""], ["app", String.fromCharCode(0xf1, 0x65e5)]] as [string, ...string[]][];
  return {
    about: "direct-keys format 1 (docs/FORMAT.md). Byte strings in hex, except where the format itself writes base64url. Made by scripts/vectors.ts.",
    hkdf: [
      // RFC 5869, appendix A, the SHA-256 cases: this one isn't ours.
      { from: "RFC 5869 A.1", secret: "0b".repeat(22), salt: hex(run(0, 13)), info: hex(run(0xf0, 10)), length: 42, out: "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865" },
      { from: "RFC 5869 A.2", secret: hex(run(0, 80)), salt: hex(run(0x60, 80)), info: hex(run(0xb0, 80)), length: 82, out: "b11e398dc80327a1c8e7f78c596a49344f012eda2d4efad8a050cc4c19afa97c59045a99cac7827271cb41c65e590e09da3275600c2f09b8367793a9aca3db71cc30c58179ec3e87c14c01d5c1f3434f1d87" },
      { from: "RFC 5869 A.3", secret: "0b".repeat(22), salt: "", info: "", length: 42, out: "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8" },
    ],
    aesGcm: [
      // The GCM specification's test case 16 (AES-256 with associated data): not ours either.
      {
        from: "GCM specification, test case 16",
        key: "feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308", nonce: "cafebabefacedbaddecaf888", aad: "feedfacedeadbeeffeedfacedeadbeefabaddad2",
        plain: "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
        sealed: "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f66276fc6ece0f4e1768cddf8853bb2d551b",
      },
    ],
    contexts: texts.map(([label, ...fields]) => ({ label, fields, bytes: hex(context(label, ...fields)) })),
    copies: [
      await copyVector("7d1f3c2e-0b7e-4e2b-9a49-3c1b8e7e2f10", 1),
      await copyVector("7d1f3c2e-0b7e-4e2b-9a49-3c1b8e7e2f10", 1234567890),
      await copyVector(`ana+${String.fromCharCode(0xf1, 0x65e5)}@example.com`, 7),
    ],
    refusedCopies: await refusedCopies(),
    codes: [await codeVector("7d1f3c2e-0b7e-4e2b-9a49-3c1b8e7e2f10", 2)],
    typedCodes: await typedCodes(),
    root: {
      ...root, root: hex(ROOT), rootProof: b64url(proof), rootCheck: await checkOf(proof),
      appKeys: await Promise.all(["documents", "notes", ""].map(async (name) => ({ name, key: hex(await appKey(ROOT, name)) }))),
    },
    accounts: await Promise.all([["default", root.userId], ["staging", root.userId], ["default", "2"]].map(async ([namespace, userId]) => ({ namespace, userId, tag: await accountTag(namespace!, userId!) }))),
    entries: await entries(),
    steps: seen.map((s) => ({ ...s, then: step(s) })),
    copySteps: copySteps.map((s) => ({ ...s, then: copyStep(s) })),
    strays: straysCases.map((s) => ({ ...s, then: strays(s.halves, s.known, s.now) })),
  };
}

/** The file's text: one case a line, so a change shows as the case it is. */
export async function text(): Promise<string> {
  const v = await vectors();
  const lines = Object.entries(v).map(([name, value]) => {
    const body = Array.isArray(value) ? `[\n${value.map((x) => `    ${JSON.stringify(x)}`).join(",\n")}\n  ]` : JSON.stringify(value);
    return `  ${JSON.stringify(name)}: ${body}`;
  });
  return `{\n${lines.join(",\n")}\n}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const body = await text();
  writeFileSync(FILE, body);
  console.log(`${fileURLToPath(FILE)}: ${utf8(body).length} bytes`);
}
