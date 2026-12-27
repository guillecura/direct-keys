import { test } from "node:test";
import assert from "node:assert/strict";
import { createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { FILE, text } from "../scripts/vectors.ts";
import { fromB64url, utf8, type Bytes } from "../src/bytes.ts";
import { readCode } from "../src/code.ts";
import { hkdf, openBox, sealBox } from "../src/crypto.ts";
import { openWithCode, openWithHalves, readHalf } from "../src/format.ts";
import { copyStep, follow, goesOn, stands, step, strays, underWay, type HalvesSeen, type LastSeen, type Seen } from "../src/rules.ts";

const file = readFileSync(FILE, "utf8");
const v = JSON.parse(file);
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex")) as Bytes;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

test("the code gives what vectors/v1.json says, to the byte (npm run vectors writes it again)", async () => {
  assert.equal(await text(), file);
});

test("HKDF and AES-GCM give their specifications' own examples", async () => {
  for (const c of v.hkdf) assert.equal(hex(await hkdf(bytes(c.secret), bytes(c.info), c.length, bytes(c.salt))), c.out, c.from);
  for (const c of v.aesGcm) {
    const box = await sealBox(bytes(c.key), bytes(c.plain), bytes(c.aad), bytes(c.nonce));
    assert.equal(hex(box), c.nonce + c.sealed, c.from);
    assert.equal(hex((await openBox(bytes(c.key), box, bytes(c.aad)))!), c.plain);
  }
});

/** The context as docs/FORMAT.md words it, written again with nothing of this package's. */
const context = (label: string, ...fields: string[]) =>
  Buffer.concat([`direct-keys/v1/${label}`, ...fields].flatMap((f) => {
    const b = Buffer.from(f, "utf8");
    const n = Buffer.alloc(4);
    n.writeUInt32BE(b.length);
    return [n, b];
  }));
const derive = (secret: Buffer, info: Buffer) => Buffer.from(hkdfSync("sha256", secret, "direct-keys/v1", info, 32));
const open = (key: Buffer, sealed: string, aad: Buffer) => {
  const box = Buffer.from(sealed.slice(4), "base64url");
  const d = createDecipheriv("aes-256-gcm", key, box.subarray(0, 12)).setAAD(aad);
  d.setAuthTag(box.subarray(-16));
  return Buffer.concat([d.update(box.subarray(12, -16)), d.final()]).toString("hex");
};
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest();

test("node:crypto, following docs/FORMAT.md alone, opens the copies and the codes and gives their proofs", () => {
  for (const c of v.copies) {
    const at = [c.userId, c.keyId, c.id, String(c.version)];
    const [a, b] = [Buffer.from(c.personalHalf, "hex"), Buffer.from(c.serverHalf, "hex")];
    const key = derive(Buffer.concat([a, b]), context("halves", ...at));
    assert.equal(key.toString("hex"), c.wrappingKey);
    assert.equal(open(key, c.sealed, context("root", ...at)), c.root);
    const proof = derive(a, context("proof/half", c.userId, c.keyId, c.id));
    assert.deepEqual([proof.toString("base64url"), sha256(proof).toString("base64url")], [c.halfProof, c.halfCheck]);
    const body = `dk1a.${c.keyId}.${c.id}.${c.version}.${c.madeAt}.${a.toString("base64url")}`;
    assert.equal(c.entry, `${body}.${sha256(Buffer.from(body)).subarray(0, 6).toString("base64url")}`);
  }
  for (const c of v.codes) {
    const at = [c.userId, c.keyId, c.id, String(c.version)];
    const secret = Buffer.from(c.symbols, "ascii");
    const key = derive(secret, context("code", ...at));
    assert.equal(key.toString("hex"), c.codeKey);
    assert.equal(open(key, c.sealed, context("root-by-code", ...at)), c.root);
    const proof = derive(secret, context("proof/code", c.userId, c.keyId, c.id));
    assert.deepEqual([proof.toString("base64url"), sha256(proof).toString("base64url")], [c.codeProof, c.codeCheck]);
    // The check symbols: 20 bits of a hash, in the same alphabet.
    const bits = sha256(context("code-check", c.symbols)).readUIntBE(0, 3) >> 4;
    const check = [15, 10, 5, 0].map((n) => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[(bits >> n) & 31]).join("");
    assert.equal(c.code.replaceAll("-", ""), c.symbols + check);
  }
  const r = v.root;
  const rootProof = (userId: string) => derive(Buffer.from(r.root, "hex"), context("proof/root", userId));
  // The key's id is what its proof gives: sixteen bytes of a hash of it.
  const id = (userId: string) => sha256(rootProof(userId)).subarray(0, 16).toString("base64url");
  assert.deepEqual([rootProof(r.userId).toString("base64url"), id(r.userId)], [r.rootProof, r.keyId]);
  for (const other of r.others) assert.equal(id(other.userId), other.keyId);
  for (const c of [...v.copies, ...v.codes]) assert.equal(c.keyId, id(c.userId));
  for (const k of r.appKeys) assert.equal(derive(Buffer.from(r.root, "hex"), context("app", k.name)).toString("hex"), k.key);
  for (const a of v.accounts) assert.equal(sha256(context("account", a.namespace, a.userId)).subarray(0, 16).toString("base64url"), a.tag);
});

test("every copy opens with its halves, and with nothing changed", async () => {
  for (const c of v.copies) {
    const at = { userId: c.userId, keyId: c.keyId, id: c.id, version: c.version };
    assert.equal(hex((await openWithHalves(c.sealed, bytes(c.personalHalf), bytes(c.serverHalf), at))!), c.root);
    assert.equal(hex((await readHalf(c.entry))!.personal), c.personalHalf);
  }
  assert.equal(v.refusedCopies.length, 16);
  for (const c of v.refusedCopies) {
    assert.equal(await openWithHalves(c.sealed, bytes(c.personalHalf), bytes(c.serverHalf), c), null, c.why);
  }
});

test("a sealed code opens with its code, never with halves, nor a copy with a code: each has its own context", async () => {
  const [c, copy] = [v.codes[0], v.copies[0]];
  assert.equal(hex((await openWithCode(c.sealed, c.symbols, c))!), c.root);
  assert.equal(await openWithCode(c.sealed, c.symbols, { ...c, version: 3 }), null);
  assert.equal(await openWithCode(c.sealed, c.symbols.replace("0", "1"), c), null);
  assert.equal(await openWithCode(copy.sealed, c.symbols, copy), null);
  assert.equal(await openWithHalves(c.sealed, bytes(copy.personalHalf), bytes(copy.serverHalf), c), null);
});

test("codes as people type them, and the entries of a cloud, whole or damaged", async () => {
  for (const c of v.typedCodes) {
    const r = await readCode(c.typed);
    assert.deepEqual(r.ok ? { symbols: r.symbols } : { reason: r.reason }, "symbols" in c ? { symbols: c.symbols } : { reason: c.reason }, c.typed);
  }
  assert.equal((await readHalf(v.entries.good))!.version, 3);
  for (const d of v.entries.damaged) assert.equal(await readHalf(d), null, d);
});

test("the rules decide what the table in rules.ts says", () => {
  for (const c of v.steps as (Seen & { name: string; then: unknown })[]) assert.deepEqual(step(c), c.then, c.name);
  for (const c of v.copySteps as { name: string; halves: HalvesSeen; copies: { id: string; endsAt: number | null }[]; now: number; then: string }[]) assert.equal(copyStep(c), c.then, c.name);
  for (const c of v.strays) assert.deepEqual(strays(c.halves, c.copies, c.ended), c.then, c.name);
  for (const c of v.follow as { name: string; seen: LastSeen | null; server: { now: number; change: number; marks: string[]; ways: string[] }; goesOn: boolean; then: LastSeen | null }[]) {
    assert.equal(goesOn(c.seen, c.server), c.goesOn, c.name);
    assert.deepEqual(follow(c.seen, c.server), c.then, c.name);
  }
  for (const c of v.stands) assert.equal(stands(c.key, c.seenAt === null ? null : { change: 3, mark: "m3", at: c.seenAt, ways: [] }, c.since), c.then, c.name);
  for (const c of v.underWay) assert.equal(underWay(c.madeAt, c.now), c.then, String(c.now - c.madeAt));
});

test("base64url is read one way only: no padding, no other alphabet, no spare bits", () => {
  assert.equal(hex(fromB64url("AAECAw", 4)!), "00010203");
  for (const bad of ["AAECAw==", "AAECAx", "AAEC+w", "AAECA", "AAECAwA", "", 4, null, "AAE AAw"]) assert.equal(fromB64url(bad, 4), null, String(bad));
  assert.equal(utf8("ñ").length, 2);
});
