/**
 * What each side can do when it lies: a server that hands over something else, a cloud somebody else can write in, a
 * session that was stolen, requests sent again. What has to hold: nobody gets a key with half of what it takes, a
 * device never takes a key for another, and nothing that opened before stops opening for good.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { b64url, fromB64url, type Bytes } from "../src/bytes.ts";
import { memoryDevice, memoryPersonal } from "../src/client.ts";
import {
  accountTag, halfProof, newId, newKey, openWithCode, openWithHalves, readHalf, rootProof, sealWithCode, sealWithHalves, writeHalf,
} from "../src/format.ts";
import { memoryStore, type KeyStore } from "../src/index.ts";
import { ANA, bearer, DAY, LEO, MINUTE, olderHere, opened, root, T0, world, type Device } from "./helpers.ts";

type World = ReturnType<typeof world>;
type Cloud = ReturnType<typeof memoryPersonal>;
type Json = Record<string, any>;

/** The server's answers to one route, changed on their way. */
function lying(w: World, path: string, change: (body: Json) => Json) {
  const real = w.server.fetch;
  w.server.fetch = async (req) => {
    const res = await real(req);
    if (!res.ok || new URL(req.url).pathname !== `/keys${path}`) return res;
    return Response.json(change((await res.json()) as Json));
  };
  return () => void (w.server.fetch = real);
}

const locked = async (d: Device) => {
  const r = await d.open();
  assert.equal(r.state, "locked", JSON.stringify(r));
  return r.state === "locked" ? r.why : null;
};

async function start(userId = ANA) {
  const w = world();
  const phone = w.device({ userId });
  const key = root(await phone.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  return { w, phone, key, code: draft.code, cloud: phone.personal as Cloud };
}
const record = async (w: World, userId = ANA) => (await w.store.read(userId))!.record;

test("the wrong half: each of them alone, or another in its place, opens nothing", async () => {
  const { w, cloud, key } = await start();
  const copy = (await record(w)).keys[0]!.copies[0]!;
  const half = (await readHalf([...cloud.entries.values()][0]!))!;
  const at = { userId: ANA, keyId: half.keyId, id: half.id, version: half.version };
  const server = fromB64url(copy.half, 32)!;
  assert.equal(Buffer.from((await openWithHalves(copy.sealed, half.personal, server, at))!).toString("hex"), key, "both open it");
  const zeros = new Uint8Array(32) as Bytes;
  // The database whole, with a guess for the other half; the cloud whole, with a guess for this one.
  for (const [a, b] of [[zeros, server], [server, server], [newKey(), server], [half.personal, zeros], [half.personal, half.personal], [half.personal, newKey()], [server, half.personal]] as [Bytes, Bytes][]) {
    assert.equal(await openWithHalves(copy.sealed, a, b, at), null);
  }
  // What a device shows the server of its half isn't the half, nor opens anything in its place.
  assert.equal(await openWithHalves(copy.sealed, await halfProof(half.personal, at), server, at), null);
});

test("a swapped user: one person's copy handed to another, by the server or in the database, opens nothing", async () => {
  const w = world();
  const [ana, leo] = [w.device(), w.device({ userId: LEO })];
  const [a, l] = [root(await ana.open()), root(await leo.open())];
  const theirs = (await record(w, LEO)).keys[0]!.copies[0]!;
  const undo = lying(w, "/release", (b) => ({ ...b, copies: b.copies.map((c: Json) => ({ ...c, half: theirs.half, sealed: theirs.sealed })) }));
  assert.equal(await locked(w.device({ personal: ana.personal })), "mismatch");
  undo();
  // The rows swapped whole, as an update without its `where` would.
  const [ra, rl] = [(await w.store.read(ANA))!, (await w.store.read(LEO))!];
  await w.store.write(ANA, rl.record, ra.rev);
  await w.store.write(LEO, ra.record, rl.rev);
  assert.equal(await locked(w.device({ personal: ana.personal })), "other-half");
  // Even with Leo's own cloud in hand: the seal is to his id.
  const leosCloud = memoryPersonal();
  const [name, text] = [...(leo.personal as Cloud).entries][0]!;
  leosCloud.entries.set(name.replace(await accountTag("default", LEO), await accountTag("default", ANA)), text);
  assert.notEqual(await locked(w.device({ personal: leosCloud })), null);
  // Ana's phone still has hers; put right again, everything opens as before.
  const back = await w.store.read(ANA);
  const back2 = await w.store.read(LEO);
  await w.store.write(ANA, ra.record, back!.rev);
  await w.store.write(LEO, rl.record, back2!.rev);
  assert.equal(root(await w.device({ personal: ana.personal }).open()), a);
  assert.equal(root(await w.device({ userId: LEO, personal: leo.personal }).open()), l);
});

test("an old version: an earlier copy under a newer one's name, or its number changed, opens nothing", async () => {
  const { w, phone, cloud, key } = await start();
  const old = (await record(w)).keys[0]!.copies[0]!;
  await phone.keys.rotate();
  const current = (await record(w)).keys[0]!.copies[1]!;
  const onlyNew = memoryPersonal();
  for (const [k, v] of cloud.entries) if (k.endsWith(current.id)) onlyNew.entries.set(k, v);
  const undo = lying(w, "/release", (b) => ({ ...b, copies: b.copies.map((c: Json) => ({ ...c, half: old.half, sealed: old.sealed })) }));
  assert.equal(await locked(w.device({ personal: onlyNew })), "mismatch");
  undo();
  // The status naming the new copy with the old version: the half says which one it is, and it isn't that.
  const undo2 = lying(w, "", (b) => ({ ...b, key: { ...b.key, copies: b.key.copies.map((c: Json) => ({ ...c, version: 1 })) } }));
  assert.equal(await locked(w.device({ personal: onlyNew })), "other-half");
  undo2();
  assert.equal(root(await w.device({ personal: onlyNew }).open()), key);
});

test("a tampered seal or half B, any bit of any byte: refused, the cloud untouched, and the code still opens it", async () => {
  const { w, cloud, key, code } = await start();
  const before = [...cloud.entries];
  const flip = (text: string, at: number, prefix = 0) => {
    const bytes = new Uint8Array(Buffer.from(text.slice(prefix), "base64url"));
    bytes[at % bytes.length]! ^= 1 << (at % 8);
    return text.slice(0, prefix) + b64url(bytes);
  };
  for (let i = 0; i < 60; i += 7) {
    w.clock.now += 3 * 3_600_000;
    for (const change of [(c: Json) => ({ ...c, sealed: flip(c.sealed, i, 4) }), (c: Json) => ({ ...c, half: flip(c.half, i) })]) {
      const undo = lying(w, "/release", (b) => ({ ...b, copies: b.copies.map(change) }));
      const next = w.device({ personal: cloud });
      assert.equal(await locked(next), "mismatch");
      assert.equal((next.local as ReturnType<typeof memoryDevice>).text, null);
      undo();
    }
  }
  assert.deepEqual([...cloud.entries], before);
  w.clock.now += DAY;
  assert.equal(root(await w.device({ personal: null }).keys.restore(code)), key);
});

test("a server that keeps something else than the copy it was given is found out at once", async () => {
  const w = world();
  const undo = lying(w, "/copies", (b) => ({ ...b, copy: { ...b.copy, half: b64url(newKey()) } }));
  const undo2 = lying(w, "/key", (b) => ({ ...b, copy: { ...b.copy, sealed: b.copy.sealed.slice(0, -2) + "AA" } }));
  const phone = w.device();
  assert.equal((await phone.open()).state, "later", "no key is handed out that nobody could bring back");
  undo2();
  assert.equal(opened(await phone.open()).personal, "failed", "and a copy that doesn't open isn't said to be one");
  undo();
  assert.equal(opened(await phone.open()).personal, "kept");
});

test("replay: a request seen once and sent again brings back no old copy, no old code, no old key", async () => {
  const { w, phone, code } = await start();
  const seen = () => w.requests.filter((r) => r.method === "POST");
  await phone.keys.rotate({ now: true });
  const second = await phone.keys.newCode();
  await second.save();
  const settledRecord = JSON.stringify(await record(w));
  const old = seen();
  assert.deepEqual(old.map((r) => r.path), ["/key", "/code", "/copies", "/code"]);
  for (const r of old) {
    const res = await w.send(phone.session, r.method, r.path, r.body);
    assert.ok([200, 409].includes(res.status), `${r.path} ${res.status}`);
  }
  assert.equal(JSON.stringify(await record(w)), settledRecord);
  await assert.rejects(w.device({ personal: null }).keys.restore(code), { reason: "code_wrong" });
  // A release sent again within the five minutes is the same release; after them, nothing.
  await w.device({ personal: phone.personal }).open();
  const release = seen().at(-1)!;
  assert.equal(release.path, "/release");
  assert.equal((await w.send(phone.session, "POST", "/release", release.body)).status, 200);
  w.clock.now += 5 * MINUTE + 1;
  assert.equal((await w.send(phone.session, "POST", "/release", release.body)).status, 401);
  // The account's start over sent again: the key it gave up is given up already.
  phone.signIn();
  await phone.keys.startOver();
  const over = seen().at(-1)!;
  const third = opened(await phone.keys.startOver());
  await w.send(phone.session, "POST", over.path, over.body);
  assert.equal((await w.server.status(ANA)).key!.keyId, third.key.id);
});

test("a stolen session, fresh, without the cloud: nothing to open, nothing it can break for good", async () => {
  const { w, phone, key, cloud, code } = await start();
  const thief = w.device({ personal: memoryPersonal() });
  assert.equal(await locked(thief), "no-half");
  await assert.rejects(thief.keys.restore("0".repeat(30)), { reason: "code_typo" });
  await assert.rejects(thief.keys.newCode().then((c) => c.save()), { reason: "no_key" });
  await assert.rejects(thief.keys.rotate({ everywhere: true, now: true }), { reason: "no_key" });
  const session = thief.session;
  const { key: k } = await w.server.status(ANA);
  for (const [path, body] of [
    ["/copies", { keyId: k!.keyId, proof: b64url(newKey()), version: k!.version + 1, end: "all", when: "now" }],
    ["/code", { keyId: k!.keyId, proof: b64url(newKey()), version: k!.version + 1, code: { id: k!.code!.id, proof: b64url(newKey()), sealed: (await record(w)).keys[0]!.code!.sealed } }],
  ] as const) assert.equal((await w.send(session, "POST", path, body)).status, 403);
  // The worst it can do: start over, with a key of its own. The person is told, and goes back to theirs.
  opened(await thief.keys.startOver());
  assert.equal(w.events.at(-1)!.type, "replaced");
  const r = await phone.open();
  assert.ok(r.state === "locked" && r.older.length === 1);
  assert.equal(root(await phone.keys.takeBack(r.older[0]!.key!)), key);
  assert.equal(root(await w.device({ personal: cloud }).open()), key);
  assert.equal(root(await w.device({ personal: null }).keys.restore(code)), key);
});

test("the person's cloud in somebody else's hands: without a session it opens nothing; with one, it is the person", async () => {
  const { w, cloud, key } = await start();
  const half = (await readHalf([...cloud.entries.values()][0]!))!;
  const ask = { copies: [{ id: half.id, proof: b64url(await halfProof(half.personal, { userId: ANA, keyId: half.keyId, id: half.id })) }] };
  const as = async (session: Record<string, string>) => (await w.server.fetch(new Request("https://api.example.com/keys/release", { method: "POST", headers: { "content-type": "application/json", ...session }, body: JSON.stringify(ask) }))).status;
  assert.equal(await as({}), 401);
  assert.equal(await as(bearer({ userId: ANA, signedInAt: T0 - DAY })), 401);
  const other = await (await w.send({ userId: LEO, signedInAt: T0 }, "POST", "/release", ask)).json();
  assert.equal(other.copies[0].half, null);
  // What the README says plainly: both together are enough.
  assert.equal(root(await w.device({ personal: cloud }).open()), key);
});

test("a cloud somebody else writes in: a forged half with the right names is told from the real one", async () => {
  const { w, phone, cloud, key } = await start();
  const [name, text] = [...cloud.entries][0]!;
  const real = (await readHalf(text))!;
  cloud.entries.set(name, await writeHalf({ ...real, personal: newKey() }));
  assert.equal(await locked(w.device({ personal: cloud })), "other-half");
  assert.ok(!w.events.some((e) => e.type === "refused"), "the device sees it by itself, and asks for nothing");
  assert.equal(opened(await phone.open()).personal, "added", "and the phone with the key doesn't count on it");
  assert.equal(root(await w.device({ personal: cloud }).open()), key);
});

test("a server that says there is no key: a phone that has it puts it back, and a new one never touches what is in the cloud", async () => {
  const { w, phone, cloud, key } = await start();
  w.clock.now += DAY;
  phone.signIn();
  const before = new Map(cloud.entries);
  const undo = lying(w, "", (b) => ({ ...b, key: null, givenUp: [] }));
  const next = w.device({ personal: cloud });
  assert.equal(await locked(next), "lost", "the half in the cloud says that there was one: no key is made in its place");
  // The phone with the key offers it again; the server, which has it, says so. While its half is on the way, a new phone waits.
  for (let i = 0; i < 4; i += 1) {
    assert.equal(root(await phone.open()), key);
    assert.equal((await next.open()).state, "later");
  }
  // Nor with nothing in the cloud, where it would look like a first day: the server refuses what it says it wants.
  const bare = w.device();
  for (let i = 0; i < 4; i += 1) assert.equal((await bare.open()).state, "later");
  for (const [k, v] of before) assert.equal(cloud.entries.get(k), v);
  assert.equal(cloud.entries.size, 2, "one half under way, however many times it tries");
  undo();
  assert.equal(root(await phone.open()), key);
  assert.equal(root(await next.open()), key);
  assert.equal(await locked(bare), "no-half", "the key it was making was never handed out, and gives way");
  assert.equal(cloud.entries.size, 2, "the half it was putting there opens nothing, and does no harm");
  assert.equal((await w.server.status(ANA)).givenUp.length, 0);
});

test("a server that names another key doesn't make a device take one for the other: a key's id comes from the key", async () => {
  const { w, phone, cloud, key } = await start();
  const undo = lying(w, "", (b) => ({ ...b, key: { ...b.key, keyId: newId() } }));
  const r = opened(await phone.open());
  assert.deepEqual([root(r), r.checked, r.problem], [key, false, "behind"], "it was this one when it last looked: that server isn't the one it knew");
  assert.equal(await locked(w.device({ personal: cloud })), "other-half", "and a half is only for the key it names");
  undo();
  assert.equal(root(await phone.open()), key);
  // Nobody can put another key under the id of one: the server takes the id from the proof, whatever it is told.
  const { key: k } = await w.server.status(ANA);
  const other = newKey();
  const stolen = { proof: b64url(await rootProof(other, ANA)), keyId: k!.keyId, replaces: k!.keyId };
  assert.equal((await w.send(phone.session, "POST", "/key", stolen)).status, 200);
  assert.notEqual((await w.server.status(ANA)).key!.keyId, k!.keyId);
  const back = await phone.open();
  assert.equal(root(await phone.keys.takeBack(back.older[0]!.key!)), key);
});

test("who has a half and the server too can make a seal that opens, with a key of theirs in it: it isn't taken for the person's", async () => {
  const { w, cloud, code } = await start();
  const half = (await readHalf([...cloud.entries.values()][0]!))!;
  const [theirs, server] = [newKey(), newKey()];
  const at = { userId: ANA, keyId: half.keyId, id: half.id, version: half.version };
  const sealed = await sealWithHalves(theirs, half.personal, server, at);
  assert.deepEqual(await openWithHalves(sealed, half.personal, server, at), theirs, "with both halves it opens");
  const paper = (await w.server.status(ANA)).key!.code!;
  const byCode = await sealWithCode(theirs, code.replaceAll("-", "").slice(0, 26), { ...at, id: paper.id, version: paper.version });
  lying(w, "/release", (b) => ({ copies: b.copies.map((c: Json) => ({ ...c, half: b64url(server), sealed })), codes: b.codes.map((c: Json) => ({ ...c, sealed: byCode })) }));
  const next = w.device({ personal: cloud });
  assert.equal(await locked(next), "mismatch");
  await assert.rejects(next.keys.restore(code), /code/);
  assert.equal((next.local as ReturnType<typeof memoryDevice>).text, null, "nothing of it stays");
});

test("a database that dies right after a write, or before: the answer is lost, and nothing else", async () => {
  for (const after of [true, false]) {
    for (let at = 1; at <= 3; at += 1) {
      const inner = memoryStore();
      let writes = 0;
      const dying: KeyStore = {
        ...inner,
        async write(userId, r, rev) {
          writes += 1;
          if (writes !== at) return inner.write(userId, r, rev);
          if (after) await inner.write(userId, r, rev);
          throw new Error("connection reset");
        },
      };
      const w = world({ store: dying });
      const phone = w.device();
      let r = await phone.open();
      if (r.state !== "open") r = await phone.open();
      const key = root(r);
      const draft = await phone.keys.newCode();
      await draft.save().catch(() => draft.save());
      await phone.keys.rotate().catch(() => phone.keys.rotate());
      assert.equal(root(await phone.open()), key);
      let next = await w.device({ personal: phone.personal }).open();
      if (next.state !== "open") next = await w.device({ personal: phone.personal }).open();
      assert.equal(root(next), key);
      assert.equal(root(await w.device({ personal: null }).keys.restore(draft.code)), key);
      assert.ok((phone.personal as Cloud).entries.size <= 3);
      const told = w.events.map((e) => e.type);
      assert.ok(told.includes("created") && told.includes("code_changed"), "what happened was told, though nobody heard the answer");
    }
  }
});

test("the database copied whole: a code is all there is to guess, and a wrong one says nothing", async () => {
  const { w, code } = await start();
  const stored = (await record(w)).keys[0]!;
  const at = { userId: ANA, keyId: stored.keyId, id: stored.code!.id, version: stored.code!.version };
  const symbols = code.replaceAll("-", "").slice(0, 26);
  assert.ok(await openWithCode(stored.code!.sealed, symbols, at));
  assert.ok(26 * 5 >= 128, "130 bits, all of them random");
  assert.equal(await openWithCode(stored.code!.sealed, symbols.slice(0, 25) + (symbols[25] === "0" ? "1" : "0"), at), null, "24 of 26 right is as good as none");
});
