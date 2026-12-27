import { after, test } from "node:test";
import assert from "node:assert/strict";
import { b64url, fromB64url, type Bytes } from "../src/bytes.ts";
import { checkOf, codeProof, halfProof, keyId as idOf, newId, newKey, openWithHalves, rootProof, sealWithCode, sealWithHalves } from "../src/format.ts";
import { newSymbols } from "../src/code.ts";
import { createKeyServer, memoryStore, RELEASE_BYTES, type KeyServerOptions, type KeyStore } from "../src/index.ts";
import { emptyRecord } from "../src/record.ts";
import { ANA, bearer, DAY, freshPg, LEO, MINUTE, pglite, T0, world } from "./helpers.ts";

const db = await pglite();
after(() => db.close());

/** A key made by hand, as a device would send it: what the API takes, and what opens it. */
async function made(o: { userId?: string; root?: Bytes } = {}) {
  const userId = o.userId ?? ANA;
  const root = o.root ?? newKey();
  const keyId = await idOf(root, userId);
  const proof = b64url(await rootProof(root, userId));
  const copy = async (version = 1, place = "icloud-keychain") => {
    const [personal, server, id] = [newKey(), newKey(), newId()];
    const at = { userId, keyId, id, version };
    const half = b64url(await halfProof(personal, at));
    return {
      at, personal, server,
      ask: { id, proof: half },
      body: { id, place, half: b64url(server), proof: half, sealed: await sealWithHalves(root, personal, server, at) },
    };
  };
  const code = async (version: number) => {
    const [symbols, id] = [newSymbols(), newId()];
    const at = { userId, keyId, id, version };
    const p = b64url(await codeProof(symbols, at));
    return { symbols, at, ask: { id, proof: p }, body: { id, proof: p, sealed: await sealWithCode(root, symbols, at) } };
  };
  return { userId, keyId, root, proof, copy, code };
}

const ana = (signedInAt: number | null = T0) => ({ userId: ANA, signedInAt });

/** The same tests over each store: what the server promises can't depend on where it keeps things. */
function suite(name: string, make: () => KeyStore) {
  const it = (what: string, run: () => Promise<void>) => test(`${name}: ${what}`, run);

  it("a key is made, its status says no half, and its half B comes back with the proof of the other", async () => {
    const w = world({ store: make() });
    const k = await made();
    const c = await k.copy();
    assert.deepEqual(await (await w.send(ana(), "GET", "")).json(), { userId: ANA, now: T0, change: 0, key: null, givenUp: [], marks: [], ended: [], endedKeys: [] });
    const r = await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body, code: null, replaces: null });
    assert.equal(r.status, 200);
    const answer = await r.json();
    assert.deepEqual(answer.copy, { id: c.at.id, version: 1, half: c.body.half, sealed: c.body.sealed });
    const status = await (await w.send(ana(), "GET", "/")).json();
    assert.deepEqual(status, answer.status);
    assert.deepEqual([status.change, status.key.keyId, status.key.since], [1, k.keyId, T0]);
    assert.deepEqual(status.key.copies, [{ id: c.at.id, version: 1, check: await checkOf(fromB64url(c.body.proof, 32)!), place: "icloud-keychain", createdAt: T0, releasedAt: null, usedAt: null, endsAt: null }]);
    const text = JSON.stringify(status);
    for (const secret of [c.body.half, c.body.sealed, c.body.proof, k.proof]) assert.ok(!text.includes(secret), "the status gives nothing away");

    w.clock.now += MINUTE;
    const got = await (await w.send(ana(), "POST", "/release", { copies: [c.ask] })).json();
    assert.deepEqual(got, { copies: [{ id: c.at.id, half: c.body.half, sealed: c.body.sealed }], codes: [] });
    const first = got.copies[0]!;
    assert.deepEqual(await openWithHalves(first.sealed, c.personal, fromB64url(first.half, 32)!, c.at), k.root);
    assert.equal((await w.server.status(ANA)).key!.copies[0]!.releasedAt, T0 + MINUTE);
    assert.deepEqual(w.events, [
      { type: "created", userId: ANA, at: T0, keyId: k.keyId, ways: ["icloud-keychain"] },
      { type: "released", userId: ANA, at: T0 + MINUTE, keyId: k.keyId, ways: ["icloud-keychain"] },
    ]);
  });

  it("half B is only for a session that signed in within five minutes, and an old one learns nothing", async () => {
    const w = world({ store: make() });
    const k = await made();
    const c = await k.copy();
    // Before there is a key, and after: the same answer, to the byte.
    const before = await w.send(ana(T0 - 6 * MINUTE), "POST", "/release", { copies: [c.ask] });
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body });
    const ask = (signedInAt: number | null) => w.send(ana(signedInAt), "POST", "/release", { copies: [c.ask] });
    const old = await ask(T0 - 5 * MINUTE - 1);
    assert.deepEqual([old.status, await old.text()], [before.status, await before.text()]);
    assert.equal(old.status, 401);
    assert.equal((await ask(T0 - 5 * MINUTE)).status, 200, "five minutes to the millisecond");
    assert.equal((await ask(T0 + MINUTE)).status, 200, "a clock a minute ahead");
    assert.equal((await ask(T0 + MINUTE + 1)).status, 401, "nobody signed in later than that");
    assert.equal((await ask(null)).status, 401, "a session that doesn't say when");
    assert.equal((await ask(T0 / 1000)).status, 401, "seconds in place of milliseconds");
    assert.deepEqual(w.observed.map((o) => (o as { reason: string }).reason), ["signed_in_at", "signed_in_at"], "and the app is told of both mistakes");
    assert.deepEqual(w.events.filter((e) => e.type === "refused").map((e) => e.reason), Array(5).fill("reauth_needed"));
  });

  it("a stolen session without the person's half gets nothing, and nobody else's copies exist for it", async () => {
    const w = world({ store: make() });
    const [mine, theirs] = [await made(), await made({ userId: LEO })];
    const [c, d] = [await mine.copy(), await theirs.copy()];
    await w.send(ana(), "POST", "/key", { proof: mine.proof, copy: c.body });
    await w.send({ userId: LEO, signedInAt: T0 }, "POST", "/key", { proof: theirs.proof, copy: d.body });
    const nothing = async (copies: unknown[], codes: unknown[] = []) => {
      const r = await w.send(ana(), "POST", "/release", { copies, codes });
      assert.equal(r.status, 200);
      const b = await r.json();
      for (const x of [...b.copies, ...b.codes]) assert.equal(x.sealed, null);
      for (const x of b.copies) assert.equal(x.half, null);
    };
    // The id is in the status for any session: what it needs is the proof, which only half A gives.
    await nothing([{ id: c.at.id, proof: b64url(newKey()) }]);
    await nothing([{ id: c.at.id, proof: mine.proof }]);
    await nothing([d.ask]);
    await nothing([], [{ id: newId(), proof: b64url(newKey()) }]);
    assert.equal((await w.server.status(ANA)).key!.copies[0]!.releasedAt, null);
    assert.deepEqual(w.events.filter((e) => e.type === "refused").map((e) => [e.userId, e.reason]), Array(4).fill([ANA, "no_match"]));
  });

  it("every answer to a release has the same length, whatever it says", async () => {
    const w = world({ store: make(), limits: { releases: { max: 1, windowMs: 3_600_000 }, misses: { max: 2, windowMs: 3_600_000 } } });
    const k = await made();
    const c = await k.copy();
    const code = await k.code(1);
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body, code: code.body });
    const wrong = { id: c.at.id, proof: b64url(newKey()) };
    const answers = [
      await w.send(ana(), "POST", "/release", { copies: [c.ask], codes: [code.ask] }),
      await w.send(ana(), "POST", "/release", { copies: [c.ask] }),
      await w.send(ana(), "POST", "/release", { copies: Array(8).fill(wrong) }),
      await w.send(ana(T0 - DAY), "POST", "/release", { copies: [c.ask] }),
      await w.send(ana(), "POST", "/release", { copies: [wrong, { ...wrong, id: newId() }] }),
      await w.send(ana(), "POST", "/release", { copies: [wrong] }),
      await w.send(ana(), "POST", "/release", { copies: [] }),
      await w.send(ana(), "POST", "/release", "{"),
    ];
    assert.deepEqual(answers.map((r) => r.status), [200, 429, 200, 401, 200, 429, 400, 400]);
    for (const r of answers) {
      assert.equal(r.headers.get("cache-control"), "no-store, no-transform");
      const text = await r.text();
      assert.equal(new TextEncoder().encode(text).length, RELEASE_BYTES);
      assert.ok(typeof JSON.parse(text) === "object");
    }
  });

  it("a session uses up nothing of another's: neither what each copy may be asked for, nor starting over", async () => {
    const w = world({ store: make() });
    const [k, theirs] = [await made(), await made()];
    const [c, d] = [await k.copy(), await theirs.copy()];
    const code = await k.code(2);
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body });
    await w.send(ana(), "POST", "/code", { proof: k.proof, version: 2, code: code.body });
    // A thief who has just signed in starts over, and asks for their own half as many times as they are let, and more.
    const [thief, person] = [ana(T0), ana(T0 + MINUTE)];
    w.clock.now += MINUTE;
    await w.send(thief, "POST", "/key", { proof: theirs.proof, copy: d.body, replaces: k.keyId });
    const asks: number[] = [];
    for (let i = 0; i < 12; i += 1) asks.push((await w.send(thief, "POST", "/release", { copies: [d.ask] })).status);
    assert.deepEqual(asks, [...Array(10).fill(200), 429, 429]);
    for (let i = 0; i < 25; i += 1) await w.send(thief, "POST", "/release", { copies: [{ id: c.at.id, proof: b64url(newKey()) }] });
    for (let i = 0; i < 65; i += 1) await w.send(thief, "POST", "/used", { id: newId(), proof: b64url(newKey()) });
    let replaces = theirs.keyId;
    for (let i = 0; i < 61; i += 1) {
      const next = await made();
      if ((await w.send(thief, "POST", "/key", { proof: next.proof, copy: null, replaces })).status === 200) replaces = next.keyId;
    }
    // The person signs in, on a new phone: their half, their code, saying which copy is in use, and beginning again.
    const got = await (await w.send(person, "POST", "/release", { copies: [c.ask, d.ask], codes: [code.ask] })).json();
    assert.deepEqual([got.copies[0].half, got.codes[0].sealed !== null], [c.body.half, true]);
    assert.equal((await w.send(person, "POST", "/release", { copies: [{ id: c.at.id, proof: b64url(newKey()) }] })).status, 200, "nor a wrong one of theirs");
    assert.equal((await w.send(person, "POST", "/used", c.ask)).status, 200);
    assert.equal((await w.send(person, "POST", "/key", { proof: (await made()).proof, copy: null, replaces })).status, 200);
    // One of two that is asked for too much is left out, and doesn't keep the other from being given.
    const [two, code2] = [ana(w.clock.now), [code.ask]];
    for (let i = 0; i < 10; i += 1) await w.send(two, "POST", "/release", { copies: [c.ask] });
    const part = await (await w.send(two, "POST", "/release", { copies: [c.ask], codes: code2 })).json();
    assert.deepEqual([part.copies[0].half, part.codes[0].sealed !== null], [null, true]);
  });

  it("ten releases an hour each, twenty refusals that never use them up, and the wait said", async () => {
    const w = world({ store: make() });
    const k = await made();
    const c = await k.copy();
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body });
    const ask = async (proof: string, signedInAt = w.clock.now) => (await w.send(ana(signedInAt), "POST", "/release", { copies: [{ id: c.at.id, proof }] })).status;
    // An old session is told to sign in however many times it asks: it is the one thing that gets it further.
    for (let i = 0; i < 25; i += 1) assert.equal(await ask(c.ask.proof, T0 - DAY), 401);
    assert.equal(w.events.filter((e) => e.type === "refused").length, 21);
    w.events.length = 0;
    w.clock.now += 3_600_000;
    // A thief with the session but not the half: refused, and soon not even answered. The person still gets theirs.
    for (let i = 0; i < 20; i += 1) assert.equal(await ask(b64url(newKey())), 200);
    for (let i = 0; i < 5; i += 1) assert.equal(await ask(b64url(newKey())), 429);
    assert.equal(w.events.filter((e) => e.type === "refused").length, 21, "told of each, once of the limit, and no more: nobody can flood the app with them");
    for (let i = 0; i < 10; i += 1) assert.equal(await ask(c.ask.proof), 200);
    const late = await w.send(ana(w.clock.now), "POST", "/release", { copies: [c.ask] });
    assert.equal(late.status, 429);
    const wait = Number(late.headers.get("retry-after"));
    assert.ok(wait > 0 && wait <= 3600);
    w.clock.now += wait * 1000;
    assert.equal(await ask(c.ask.proof), 200, "after the wait it said");
  });

  it("a release nobody could write down doesn't happen", async () => {
    let broken = true;
    const w = world({ store: make(), audit: (e) => { if (e.type === "released" && broken) throw new Error("the log is down"); } });
    const k = await made();
    const c = await k.copy();
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body });
    const r = await w.send(ana(), "POST", "/release", { copies: [c.ask] });
    const text = await r.text();
    assert.equal(r.status, 503);
    assert.deepEqual(JSON.parse(text), { error: "audit_failed" });
    assert.ok(!text.includes(c.body.half));
    broken = false;
    assert.equal((await w.send(ana(), "POST", "/release", { copies: [c.ask] })).status, 200);
  });

  it("nor does anything the person has to hear of: a key made, replaced or taken back, and a code changed", async () => {
    let broken = "";
    const w = world({ store: make(), audit: (e) => { if (e.type === broken) throw new Error('relation "key_events" does not exist'); } });
    const [k, k2] = [await made(), await made()];
    const [c, code] = [await k.copy(), await k.code(2)];
    // Each with its log broken, and then as it was: the same request again goes in.
    const twice = async (type: string, path: string, body: unknown, still: () => Promise<unknown>) => {
      const before = await still();
      broken = type;
      const r = await w.send(ana(), "POST", path, body);
      assert.deepEqual([r.status, (await r.json()).error], [503, "audit_failed"], type);
      assert.deepEqual(await still(), before, type);
      broken = "";
      assert.equal((await w.send(ana(), "POST", path, body)).status, 200, type);
      assert.notDeepEqual(await still(), before, type);
    };
    const keys = async () => { const s = await w.server.status(ANA); return [s.key?.keyId, s.key?.version, s.givenUp.map((x) => x.keyId)]; };
    await twice("created", "/key", { proof: k.proof, copy: c.body }, keys);
    await twice("code_changed", "/code", { proof: k.proof, version: 2, code: code.body }, keys);
    await twice("replaced", "/key", { proof: k2.proof, copy: (await k2.copy()).body, replaces: k.keyId }, keys);
    await twice("taken_back", "/key", { proof: k.proof, replaces: k2.keyId }, keys);
    assert.equal(w.observed.length, 4, "and whoever runs the server is told why");
    assert.equal((await w.server.status(ANA)).change, 4, "what nobody could write down never happened");
  });

  it("the same key sent twice is made once; another one is refused, and two at once have one winner", async () => {
    const w = world({ store: make() });
    const k = await made();
    const c = await k.copy();
    const body = { proof: k.proof, copy: c.body };
    assert.equal((await w.send(ana(), "POST", "/key", body)).status, 200);
    const again = await w.send(ana(), "POST", "/key", body);
    assert.equal(again.status, 200);
    assert.equal((await again.json()).copy.half, c.body.half);
    const other = await made();
    assert.equal((await w.send(ana(), "POST", "/key", { proof: other.proof, copy: (await other.copy()).body })).status, 409);
    // With another copy it isn't the same request; without any it is, as another phone that brings the same key sends it.
    assert.equal((await w.send(ana(), "POST", "/key", { ...body, copy: (await k.copy()).body })).status, 409);
    assert.equal((await w.send(ana(), "POST", "/key", { proof: k.proof, copy: null })).status, 200);
    assert.equal(w.events.length, 1);

    const rivals = await Promise.all(Array.from({ length: 6 }, () => made({ userId: LEO })));
    const leo = { userId: LEO, signedInAt: T0 };
    const statuses = await Promise.all(rivals.map(async (r) => (await w.send(leo, "POST", "/key", { proof: r.proof, copy: (await r.copy()).body })).status));
    assert.deepEqual([...statuses].sort(), [200, 409, 409, 409, 409, 409]);
    const winner = rivals[statuses.indexOf(200)]!;
    assert.equal((await w.server.status(LEO)).key!.keyId, winner.keyId);
  });

  it("a change needs the root key's proof and the next version: a session alone changes nothing, and an old request doesn't come back", async () => {
    const w = world({ store: make() });
    const k = await made();
    const c = await k.copy();
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body });
    const c2 = await k.copy(2);
    const add = { proof: k.proof, version: 2, copy: c2.body, end: [c.at.id], when: "now" };
    const stolen = await w.send(ana(), "POST", "/copies", { ...add, proof: b64url(newKey()) });
    assert.deepEqual([stolen.status, (await stolen.json()).error], [403, "wrong_proof"]);
    assert.equal(w.events.at(-1)!.reason, "wrong_proof");
    assert.equal((await w.send(ana(), "POST", "/copies", { ...add, version: 3 })).status, 409, "a version skipped");
    assert.equal((await w.send(ana(), "POST", "/copies", { ...add, version: 1 })).status, 409, "an old one");
    assert.equal((await w.server.status(ANA)).key!.copies[0]!.id, c.at.id, "still there");

    // An old session may: whoever holds the root key has nothing to steal here.
    assert.equal((await w.send(ana(T0 - DAY), "POST", "/copies", add)).status, 200);
    const [first, second] = [await k.copy(3), await k.copy(3)];
    const both = await Promise.all([first, second].map(async (x) => (await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 3, copy: x.body })).status));
    assert.deepEqual([...both].sort(), [200, 409], "two devices at once: one goes in, the other looks again");
    // Replayed: the request that is there already is answered as it was, and changes nothing.
    const replay = await w.send(ana(), "POST", "/copies", add);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).copy.sealed, c2.body.sealed);
    const status = await w.server.status(ANA);
    assert.equal(status.key!.version, 3);
    assert.equal(status.key!.copies.length, 2);
    // One that was destroyed can't be replayed back in.
    const back = await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 1, copy: c.body });
    assert.equal(back.status, 409);
    assert.equal((await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body })).status, 409);
  });

  it("a copy that was replaced waits thirty days and is destroyed; now is now; the last way back never goes", async () => {
    const w = world({ store: make() });
    const k = await made();
    const [c, c2, c3] = [await k.copy(), await k.copy(2), await k.copy(3)];
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body });
    await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 2, copy: c2.body, end: [c.at.id] });
    const release = async (x: { ask: unknown }) => (await (await w.send(ana(w.clock.now), "POST", "/release", { copies: [x.ask] })).json()).copies[0].half;
    w.clock.now = T0 + 30 * DAY - 1;
    assert.equal(await release(c), c.body.half, "its half still opens it");
    w.clock.now += 1;
    assert.equal(await release(c), null, "not a moment longer, prune or no prune");
    assert.equal(await w.server.prune(), 1);
    assert.ok(!JSON.stringify((await w.store.read(ANA))!.record).includes(c.body.half), "destroyed, not hidden");
    assert.equal(await w.server.prune(), 0);

    await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 3, copy: c3.body, end: [c2.at.id], when: "now" });
    assert.equal(await release(c2), null);
    assert.ok(!JSON.stringify((await w.store.read(ANA))!.record).includes(c2.body.half));
    const last = await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 4, copy: null, end: [c3.at.id], when: "now" });
    assert.deepEqual([last.status, (await last.json()).error], [409, "last_way"]);
    assert.equal(await release(c3), c3.body.half);
    const code = await k.code(4);
    await w.send(ana(), "POST", "/code", { proof: k.proof, version: 4, code: code.body });
    assert.equal((await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 5, copy: null, end: [c3.at.id], when: "now" })).status, 200, "with a code there is a way");
  });

  it("what was destroyed is said, however it went: by a rotation now, when its wait was over, and with its key", async () => {
    const w = world({ store: make(), limits: { changes: { max: 1000, windowMs: 1000 } } });
    const [k, k2] = [await made(), await made()];
    const [c, c2, c3, d] = [await k.copy(), await k.copy(2), await k.copy(3), await k2.copy()];
    const ended = async () => (await w.server.status(ANA)).ended;
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body });
    await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 2, copy: c2.body, end: [c.at.id] });
    assert.deepEqual(await ended(), [], "one that waits still opens the key");
    await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 3, copy: c3.body, end: [c2.at.id], when: "now" });
    w.clock.now += 30 * DAY - 1;
    assert.deepEqual(await ended(), [], "nor is one destroyed before its time told of before it: a backup may still bring it back");
    w.clock.now += 1;
    assert.deepEqual(await ended(), [c2.at.id, c.at.id]);
    await w.send(ana(w.clock.now), "POST", "/key", { proof: k2.proof, copy: d.body, replaces: k.keyId });
    w.clock.now += 30 * DAY;
    assert.equal(await w.server.prune(), 1);
    assert.deepEqual(await ended(), [c2.at.id, c.at.id, c3.at.id]);
    for (let v = 2; v <= 70; v += 1) await w.send(ana(), "POST", "/copies", { proof: k2.proof, version: v, copy: (await k2.copy(v)).body, end: "all", when: "now" });
    w.clock.now += 30 * DAY;
    assert.equal((await ended()).length, 64, "the last ones: it doesn't grow for ever");
    const { change, marks } = await w.server.status(ANA);
    assert.deepEqual([change, marks.length, marks.at(-1)], [1 + 2 + 1 + 69, 64, (await w.store.read(ANA))!.record.marks.at(-1)], "nor do the names of the changes");
  });

  it("a key that was destroyed is said too, at once and however it went, until somebody who has it brings it back", async () => {
    const w = world({ store: make() });
    const keys = await Promise.all(Array.from({ length: 8 }, () => made()));
    const [k, k2] = [keys[0]!, keys[1]!];
    const ended = async () => (await w.server.status(ANA)).endedKeys;
    const put = async (i: number, replaces: number | null) =>
      assert.equal((await w.send(ana(w.clock.now), "POST", "/key", { proof: keys[i]!.proof, replaces: replaces === null ? null : keys[replaces]!.keyId })).status, 200);
    await put(0, null);
    w.clock.now += DAY;
    await put(1, 0);
    assert.deepEqual(await ended(), [], "one given up can still be brought back");
    w.clock.now += 30 * DAY;
    assert.deepEqual(await ended(), [k.keyId], "its month is over, swept or not");
    w.clock.now += MINUTE;
    assert.equal(await w.server.prune(), 1);
    assert.deepEqual((await w.store.read(ANA))!.record.endedKeys, [{ id: k.keyId, at: T0 + 31 * DAY }]);
    // By who holds it, before its time.
    await put(2, 1);
    assert.equal((await w.send(ana(), "POST", "/copies", { proof: keys[2]!.proof, version: 2, copy: (await keys[2]!.copy(2)).body, end: [], drop: [k2.proof] })).status, 200);
    assert.deepEqual(await ended(), [k.keyId, k2.keyId]);
    // Brought back by a phone that has it, it isn't gone; and it is once more when its time comes again.
    await put(0, 2);
    assert.deepEqual(await ended(), [k2.keyId]);
    // Pushed out by others.
    for (let i = 3; i < 8; i += 1) await put(i, i === 3 ? 0 : i - 1);
    const [one, other, ...none] = await ended();
    assert.deepEqual([one, keys.slice(2, 7).some((x) => x.keyId === other) || other === k.keyId, none], [k2.keyId, true, []], "one that was the account's for a moment");
    await w.server.deleteUser(ANA);
    assert.deepEqual((await w.store.read(ANA))!.record.endedKeys, [], "nothing is left of an account that was deleted");
  });

  it("copies are bounded: the one used longest ago waits to go, and past twice as many no more are taken", async () => {
    const w = world({ store: make(), maxCopies: 2 });
    const k = await made();
    const copies = [await k.copy(1)];
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: copies[0]!.body });
    for (let v = 2; v <= 5; v += 1) copies.push(await k.copy(v));
    const add = async (v: number) => {
      w.clock.now += MINUTE;
      return (await w.send(ana(w.clock.now), "POST", "/copies", { proof: k.proof, version: v, copy: copies[v - 1]!.body })).status;
    };
    assert.equal(await add(2), 200);
    // The first is used: the second is the one longest unused.
    w.clock.now += MINUTE;
    await w.send(ana(w.clock.now), "POST", "/release", { copies: [copies[0]!.ask] });
    assert.equal(await add(3), 200);
    const ends = async () => (await w.server.status(ANA)).key!.copies.map((c) => c.endsAt !== null);
    assert.deepEqual(await ends(), [false, true, false]);
    assert.deepEqual(w.events.slice(-2).map((e) => e.type), ["copy_added", "copies_ended"], "and the app hears that one waits to go");
    assert.equal(await add(4), 200);
    assert.equal(await add(5), 409);
    assert.equal((await w.server.status(ANA)).key!.copies.length, 4);
  });

  it("starting over needs a recent sign-in, keeps the key given up for thirty days, and whoever holds that one can take it back", async () => {
    const w = world({ store: make() });
    const [k, k2] = [await made(), await made()];
    const [c, d] = [await k.copy(), await k2.copy()];
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body });
    const over = { proof: k2.proof, copy: d.body, replaces: k.keyId };
    assert.equal((await w.send(ana(T0 - DAY), "POST", "/key", over)).status, 401);
    assert.equal((await w.send(ana(), "POST", "/key", { ...over, replaces: newId() })).status, 409, "it names the key it gives up");
    assert.equal((await w.send(ana(), "POST", "/key", over)).status, 200);
    assert.deepEqual(w.events.slice(-1).map((e) => [e.type, e.keyId]), [["replaced", k2.keyId]]);
    const status = await w.server.status(ANA);
    assert.deepEqual([status.key!.keyId, status.givenUp.map((x) => [x.keyId, x.endsAt])], [k2.keyId, [[k.keyId, T0 + 30 * DAY]]]);
    // The half of the first still opens it: a start over that was a mistake, or a thief's, destroys nothing for a month.
    assert.equal((await (await w.send(ana(), "POST", "/release", { copies: [c.ask] })).json()).copies[0].half, c.body.half);
    // Changes are for the account's key alone.
    assert.equal((await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 2, copy: (await k.copy(2)).body })).status, 409);

    const back = { proof: k.proof, replaces: k2.keyId };
    assert.equal((await w.send(ana(), "POST", "/key", { ...back, copy: (await k.copy()).body })).status, 409, "it comes back as it was");
    assert.equal((await w.send(ana(T0 - DAY), "POST", "/key", back)).status, 401);
    assert.equal((await w.send(ana(), "POST", "/key", back)).status, 200);
    assert.equal(w.events.at(-1)!.type, "taken_back");
    const after = await w.server.status(ANA);
    assert.deepEqual([after.key!.keyId, after.key!.endsAt, after.key!.copies.length, after.givenUp.map((x) => x.keyId)], [k.keyId, null, 1, [k2.keyId]]);
  });

  it("over and over, whoever has the session neither pushes the person's key out nor keeps them from starting over", async () => {
    const w = world({ store: make() });
    const k = await made();
    const c = await k.copy();
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body });
    let current = k.keyId;
    const over = async () => {
      const next = await made();
      const r = await w.send(ana(w.clock.now), "POST", "/key", { proof: next.proof, copy: null, replaces: current });
      if (r.ok) current = next.keyId;
      return r.status;
    };
    // The very minute the account was made, and its key held for less time than any of the thief's.
    for (let i = 0; i < 12; i += 1) {
      w.clock.now += MINUTE * (i + 1);
      assert.equal(await over(), 200);
    }
    const status = await w.server.status(ANA);
    assert.equal(status.givenUp.length, 5);
    assert.ok(status.givenUp.some((x) => x.keyId === k.keyId), "the first one stays its thirty days");
    assert.equal((await w.send(ana(w.clock.now), "POST", "/key", { proof: k.proof, replaces: current })).status, 200, "and can be taken back");
    // Keys that were the account's for a day or more are never pushed out: with five of them, the sixth is refused.
    current = k.keyId;
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      w.clock.now += DAY;
      statuses.push(await over());
    }
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 409, 409]);
    assert.ok((await w.server.status(ANA)).givenUp.some((x) => x.keyId === k.keyId));
  });

  it("only who holds a key given up can destroy it before its time: not the one who gave it up", async () => {
    const w = world({ store: make() });
    const [k, thief] = [await made(), await made()];
    const c = await k.copy();
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: c.body });
    await w.send(ana(), "POST", "/key", { proof: thief.proof, copy: (await thief.copy()).body, replaces: k.keyId });
    const sweep = { proof: thief.proof, end: "all", when: "now" };
    assert.equal((await w.send(ana(), "POST", "/copies", { ...sweep, version: 2, copy: (await thief.copy(2)).body })).status, 200);
    assert.equal((await w.send(ana(), "POST", "/copies", { ...sweep, version: 3, copy: (await thief.copy(3)).body, drop: [b64url(newKey()), thief.proof] })).status, 200);
    const after = await w.server.status(ANA);
    assert.deepEqual([after.key!.keyId, after.givenUp.map((x) => [x.keyId, x.copies.length])], [thief.keyId, [[k.keyId, 1]]]);
    assert.equal((await w.send(ana(), "POST", "/copies", { ...sweep, version: 4, copy: (await thief.copy(4)).body, drop: [k.proof] })).status, 200);
    assert.deepEqual((await w.server.status(ANA)).givenUp, []);
    assert.equal((await w.send(ana(), "POST", "/copies", { ...sweep, version: 5, copy: (await thief.copy(5)).body, drop: ["x"] })).status, 400);
  });

  it("an old session, a wrong proof or a fresh one, over and over, use up nothing of who has the key", async () => {
    const w = world({ store: make() });
    const [k, thief] = [await made(), await made()];
    await w.send(ana(), "POST", "/key", { proof: k.proof, copy: (await k.copy()).body });
    await w.send(ana(), "POST", "/key", { proof: thief.proof, copy: (await thief.copy()).body, replaces: k.keyId });
    const told = () => w.events.filter((e) => e.type === "refused").map((e) => e.reason);
    // What any session can send: changes with a proof of nothing, a key with an old sign-in, a first key where there is one.
    for (let i = 0; i < 70; i += 1) {
      assert.ok([403, 429].includes((await w.send(ana(T0 - DAY), "POST", "/copies", { proof: b64url(newKey()), version: 2 })).status));
      assert.equal((await w.send(ana(T0 - DAY), "POST", "/key", { proof: b64url(newKey()), replaces: thief.keyId })).status, 401);
      assert.equal((await w.send(ana(T0 - DAY), "POST", "/key", { proof: b64url(newKey()) })).status, 409);
      assert.equal((await w.send(ana(), "POST", "/key", { proof: b64url(newKey()), replaces: newId() })).status, 409);
    }
    assert.deepEqual([told().length, told().at(-1), told().filter((r) => r === "rate_limited").length], [21, "rate_limited", 1], "told of twenty, once of the limit, and no more");
    // And with the thief's own key: its limit is its own.
    for (let v = 2; v <= 70; v += 1) await w.send(ana(), "POST", "/code", { proof: thief.proof, version: 2, code: { id: "x" } });
    let v = 2;
    while ((await w.send(ana(), "POST", "/copies", { proof: thief.proof, version: v, end: [newId()], copy: null })).ok) v += 1;
    assert.equal((await w.send(ana(), "POST", "/copies", { proof: thief.proof, version: v, end: [newId()], copy: null })).status, 429);
    assert.equal((await w.send(ana(), "POST", "/key", { proof: k.proof, replaces: thief.keyId })).status, 200, "the person takes it back");
    assert.equal((await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 2, copy: (await k.copy(2)).body })).status, 200);
  });

  it("deleting the account destroys everything, and a device whose token outlived it puts nothing back", async () => {
    const w = world({ store: make() });
    const k = await made();
    const [c, code] = [await k.copy(), await k.code(1)];
    const create = { proof: k.proof, copy: c.body, code: code.body };
    await w.send(ana(), "POST", "/key", create);
    assert.equal(await w.server.deleteUser(ANA), true);
    assert.equal(w.events.at(-1)!.type, "deleted");
    const left = JSON.stringify((await w.store.read(ANA))!.record);
    for (const x of [c.body.half, c.body.sealed, code.body.sealed, k.keyId]) assert.ok(!left.includes(x));
    assert.deepEqual((await (await w.send(ana(), "POST", "/release", { copies: [c.ask], codes: [code.ask] })).json()), { copies: [{ id: c.at.id, half: null, sealed: null }], codes: [{ id: code.at.id, sealed: null }] });
    for (const r of [await w.send(ana(), "GET", ""), await w.send(ana(), "POST", "/key", create), await w.send(ana(), "POST", "/copies", { proof: k.proof, version: 2, copy: c.body })]) {
      assert.deepEqual([r.status, (await r.json()).error], [410, "gone"]);
    }
    assert.equal(await w.server.deleteUser(ANA), false, "nothing left to destroy");
    // The same id signed up again: a new account, that very minute. The old one's sessions are still nobody's.
    w.clock.now += MINUTE;
    const again = await made();
    assert.equal((await w.send(ana(w.clock.now), "GET", "")).status, 200);
    assert.equal((await w.send(ana(w.clock.now), "POST", "/key", { proof: again.proof })).status, 200);
    const status = await w.server.status(ANA);
    assert.equal(status.key!.keyId, again.keyId);
    assert.deepEqual([status.marks.length, new Set(status.marks).size], [status.change, status.change], "each change with a name of its own, the deletions too");
    await w.server.deleteUser(ANA);
    w.clock.now += DAY;
    assert.equal(await w.server.prune(), 1);
    assert.equal(await w.store.read(ANA), null, "a day later not even the note that it was deleted");
    // An account that never had a key gets the note too: its first one could be on its way.
    assert.equal(await w.server.deleteUser(LEO), false);
    assert.equal((await w.send({ userId: LEO, signedInAt: w.clock.now }, "GET", "")).status, 410);
  });

  it("a counter counts each hit once, however many come at the same moment", async () => {
    const s = make();
    const counts = await Promise.all(Array.from({ length: 12 }, () => s.hit("k", 1000, T0)));
    assert.deepEqual([...counts].sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i + 1));
    assert.equal(await s.hit("k", 1000, T0 + 1000), 1);
    await s.pruneHits(T0 + 1000);
    assert.equal(await s.hit("k", 1000, T0), 1, "the window that was over is gone");
    assert.equal(await s.hit("k", 1000, T0 + 1000), 2);
  });

  it("a write over a record that moved on doesn't happen", async () => {
    const s = make();
    const r = emptyRecord();
    assert.equal(await s.write(ANA, r, 1), false);
    assert.equal(await s.write(ANA, r, null), true);
    assert.equal(await s.write(ANA, r, null), false);
    const { rev } = (await s.read(ANA))!;
    assert.deepEqual((await Promise.all([s.write(ANA, r, rev), s.write(ANA, r, rev)])).sort(), [false, true]);
    assert.equal(await s.remove(ANA, rev), false);
    assert.equal(await s.remove(ANA, rev + 1), true);
    assert.equal(await s.read(ANA), null);
  });
}

suite("memory", memoryStore);
suite("Postgres", () => freshPg(db));

test("what isn't a request: the path, the method, the body, its size and its type", async () => {
  const w = world();
  const k = await made();
  const c = await k.copy();
  const status = async (r: Promise<Response>) => (await r).status;
  assert.equal(await status(w.send(ana(), "GET", "/nothing")), 404);
  assert.equal(await status(w.send(ana(), "DELETE", "/key")), 404);
  assert.equal(await status(w.send({ userId: "", signedInAt: T0 }, "GET", "")), 401);
  assert.equal(await status(w.send(ana(), "POST", "/key", "x=1", { "content-type": "application/x-www-form-urlencoded" })), 415, "what another site can make a browser send");
  assert.equal(await status(w.send(ana(), "POST", "/key", "[]")), 400);
  assert.equal(await status(w.send(ana(), "POST", "/key", { pad: "x".repeat(20_000) })), 413);
  // No length said, and a body that goes on: read no further than what is allowed.
  let pulled = 0;
  const endless = new ReadableStream({ pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(4096)); } });
  const r = await w.server.fetch(new Request("https://api.example.com/keys/key", { method: "POST", body: endless, headers: { "content-type": "application/json", ...bearer(ana()) }, duplex: "half" } as RequestInit));
  assert.equal(r.status, 413);
  assert.ok(pulled < 10);
  const good = { proof: k.proof, copy: c.body };
  const bad: unknown[] = [
    { ...good, proof: 7 }, { ...good, proof: k.proof.slice(1) }, { ...good, proof: `${k.proof}=` }, { ...good, replaces: 7 }, { ...good, replaces: k.keyId },
    { ...good, copy: { ...c.body, half: c.body.half.slice(1) } }, { ...good, copy: { ...c.body, sealed: "dk1." } }, { ...good, copy: { ...c.body, sealed: c.body.sealed.replace("dk1.", "dk9.") } },
    { ...good, copy: { ...c.body, place: "Over here" } }, { ...good, copy: { ...c.body, id: null } }, { ...good, copy: "copy" }, { ...good, code: { id: newId() } },
  ];
  for (const b of bad) assert.equal(await status(w.send(ana(), "POST", "/key", b)), 400, JSON.stringify(b));
  for (const b of [{ copies: [c.ask], codes: "x" }, { copies: Array(9).fill(c.ask) }, { copies: Array(5).fill(c.ask), codes: Array(4).fill(c.ask) }, { copies: [{ id: c.at.id }] }]) assert.equal(await status(w.send(ana(), "POST", "/release", b)), 400);
  assert.equal(await w.store.read(ANA), null, "none of it left a mark");
});

test("a store that fails is a failure, never an account with no key", async () => {
  const down = { ...memoryStore(), read: async () => { throw new Error("connection refused"); } };
  const w = world({ store: down });
  const r = await w.send(ana(), "GET", "");
  assert.deepEqual([r.status, await r.json()], [500, { error: "internal" }]);
  assert.deepEqual(w.observed, [{ route: "GET /keys", reason: "internal", detail: "connection refused" }]);
});

test("nobody is a 401, one with an id that isn't text too; an authorize that throws couldn't be asked, which is another thing", async () => {
  const who = (userId: unknown) => () => ({ userId: userId as string, signedInAt: T0 });
  for (const authorize of [() => null, () => undefined, who(7), who("a\nb"), who("x".repeat(257))]) {
    assert.equal((await world({ authorize }).send(ana(), "GET", "")).status, 401);
  }
  const w = world({ authorize: () => { throw new Error("connect ECONNREFUSED"); } });
  const r = await w.send(ana(), "GET", "");
  assert.deepEqual([r.status, await r.json()], [503, { error: "authorize_failed" }]);
  assert.deepEqual(w.observed, [{ route: "GET /", reason: "authorize", detail: "connect ECONNREFUSED" }]);
});

test("who hears of what happens to a key has to be said, even if it is nobody", async () => {
  const how = { store: memoryStore(), authorize: () => null };
  assert.throws(() => createKeyServer(how as unknown as KeyServerOptions), /audit/);
  assert.equal((await createKeyServer({ ...how, audit: null }).fetch(new Request("https://api.example.com/keys"))).status, 401);
  assert.throws(() => createKeyServer({ ...how, audit: null, graceMs: NaN }), /graceMs/);
});

test("browsers: only the origins listed, and the preflight answered", async () => {
  const w = world({ origins: ["https://example.com"] });
  const yes = await w.send(ana(), "GET", "", undefined, { origin: "https://example.com" });
  assert.equal(yes.headers.get("access-control-allow-origin"), "https://example.com");
  assert.equal(yes.headers.get("access-control-expose-headers"), "retry-after", "or a page can't read how long to wait");
  assert.equal((await w.send(ana(), "GET", "", undefined, { origin: "https://evil.example" })).headers.get("access-control-allow-origin"), null);
  const pre = await w.server.fetch(new Request("https://api.example.com/keys/release", { method: "OPTIONS", headers: { origin: "https://example.com" } }));
  assert.deepEqual([pre.status, pre.headers.get("access-control-allow-headers")], [204, "authorization, content-type"]);
});
