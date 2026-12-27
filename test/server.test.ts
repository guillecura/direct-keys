import { after, test } from "node:test";
import assert from "node:assert/strict";
import { b64url, fromB64url, type Bytes } from "../src/bytes.ts";
import { checkOf, codeProof, halfProof, newId, newKey, openWithHalves, rootProof, sealWithCode, sealWithHalves } from "../src/format.ts";
import { newSymbols } from "../src/code.ts";
import { memoryStore, RELEASE_BYTES, type KeyStore } from "../src/index.ts";
import { ANA, bearer, DAY, freshPg, LEO, MINUTE, pglite, T0, world } from "./helpers.ts";

const db = await pglite();
after(() => db.close());

/** A key made by hand, as a device would send it: what the API takes, and what opens it. */
async function made(o: { userId?: string; keyId?: string; root?: Bytes } = {}) {
  const userId = o.userId ?? ANA;
  const keyId = o.keyId ?? newId();
  const root = o.root ?? newKey();
  const proof = b64url(await rootProof(root, { userId, keyId }));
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
    assert.deepEqual(await (await w.send(ana(), "GET", "")).json(), { userId: ANA, now: T0, key: null, givenUp: [] });
    const r = await w.send(ana(), "POST", "/key", { keyId: k.keyId, proof: k.proof, copy: c.body, code: null, replaces: null });
    assert.equal(r.status, 200);
    const answer = await r.json();
    assert.deepEqual(answer.copy, { id: c.at.id, version: 1, half: c.body.half, sealed: c.body.sealed });
    const status = await (await w.send(ana(), "GET", "/")).json();
    assert.deepEqual(status, answer.status);
    assert.deepEqual(status.key.copies, [{ id: c.at.id, version: 1, check: await checkOf(fromB64url(c.body.proof, 32)!), place: "icloud-keychain", createdAt: T0, releasedAt: null, endsAt: null }]);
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
    await w.send(ana(), "POST", "/key", { keyId: k.keyId, proof: k.proof, copy: c.body });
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
    await w.send(ana(), "POST", "/key", { keyId: mine.keyId, proof: mine.proof, copy: c.body });
    await w.send({ userId: LEO, signedInAt: T0 }, "POST", "/key", { keyId: theirs.keyId, proof: theirs.proof, copy: d.body });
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
    await w.send(ana(), "POST", "/key", { keyId: k.keyId, proof: k.proof, copy: c.body, code: code.body });
    const wrong = { id: c.at.id, proof: b64url(newKey()) };
    const answers = [
      await w.send(ana(), "POST", "/release", { copies: [c.ask], codes: [code.ask] }),
      await w.send(ana(), "POST", "/release", { copies: [c.ask] }),
      await w.send(ana(), "POST", "/release", { copies: Array(8).fill(wrong) }),
      await w.send(ana(T0 - DAY), "POST", "/release", { copies: [c.ask] }),
      await w.send(ana(), "POST", "/release", { copies: [wrong] }),
      await w.send(ana(), "POST", "/release", { copies: [] }),
      await w.send(ana(), "POST", "/release", "{"),
    ];
    assert.deepEqual(answers.map((r) => r.status), [200, 429, 200, 401, 429, 400, 400]);
    for (const r of answers) {
      assert.equal(r.headers.get("cache-control"), "no-store, no-transform");
      const text = await r.text();
      assert.equal(new TextEncoder().encode(text).length, RELEASE_BYTES);
      assert.ok(typeof JSON.parse(text) === "object");
    }
  });

  it("ten releases an hour each, twenty refusals that never use them up, and the wait said", async () => {
    const w = world({ store: make() });
    const k = await made();
    const c = await k.copy();
    await w.send(ana(), "POST", "/key", { keyId: k.keyId, proof: k.proof, copy: c.body });
    const ask = async (proof: string, signedInAt = w.clock.now) => (await w.send(ana(signedInAt), "POST", "/release", { copies: [{ id: c.at.id, proof }] })).status;
    // A thief with the session but not the half: refused, and soon not even answered. The person still gets theirs.
    for (let i = 0; i < 20; i += 1) assert.equal(await ask(b64url(newKey())), 200);
    for (let i = 0; i < 5; i += 1) assert.equal(await ask(b64url(newKey())), 429);
    assert.equal(w.events.filter((e) => e.type === "refused").length, 21, "told of each, once of the limit, and no more: nobody can flood the app with them");
    for (let i = 0; i < 10; i += 1) assert.equal(await ask(c.ask.proof), 200);
    const late = await w.send(ana(), "POST", "/release", { copies: [c.ask] });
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
    await w.send(ana(), "POST", "/key", { keyId: k.keyId, proof: k.proof, copy: c.body });
    const r = await w.send(ana(), "POST", "/release", { copies: [c.ask] });
    const text = await r.text();
    assert.equal(r.status, 503);
    assert.deepEqual(JSON.parse(text), { error: "audit_failed" });
    assert.ok(!text.includes(c.body.half));
    broken = false;
    assert.equal((await w.send(ana(), "POST", "/release", { copies: [c.ask] })).status, 200);
  });

  it("the same key sent twice is made once; another one is refused, and two at once have one winner", async () => {
    const w = world({ store: make() });
    const k = await made();
    const c = await k.copy();
    const body = { keyId: k.keyId, proof: k.proof, copy: c.body };
    assert.equal((await w.send(ana(), "POST", "/key", body)).status, 200);
    const again = await w.send(ana(), "POST", "/key", body);
    assert.equal(again.status, 200);
    assert.equal((await again.json()).copy.half, c.body.half);
    const other = await made();
    assert.equal((await w.send(ana(), "POST", "/key", { keyId: other.keyId, proof: other.proof, copy: (await other.copy()).body })).status, 409);
    // Its id with another root key's proof, or another copy: not the same request.
    assert.equal((await w.send(ana(), "POST", "/key", { ...body, proof: other.proof })).status, 409);
    assert.equal((await w.send(ana(), "POST", "/key", { ...body, copy: (await k.copy()).body })).status, 409);
    assert.equal(w.events.length, 1);

    const rivals = await Promise.all(Array.from({ length: 6 }, () => made({ userId: LEO })));
    const leo = { userId: LEO, signedInAt: T0 };
    const statuses = await Promise.all(rivals.map(async (r) => (await w.send(leo, "POST", "/key", { keyId: r.keyId, proof: r.proof, copy: (await r.copy()).body })).status));
    assert.deepEqual([...statuses].sort(), [200, 409, 409, 409, 409, 409]);
    const winner = rivals[statuses.indexOf(200)]!;
    assert.equal((await w.server.status(LEO)).key!.keyId, winner.keyId);
  });

  it("a change needs the root key's proof and the next version: a session alone changes nothing, and an old request doesn't come back", async () => {
    const w = world({ store: make() });
    const k = await made();
    const c = await k.copy();
    await w.send(ana(), "POST", "/key", { keyId: k.keyId, proof: k.proof, copy: c.body });
    const c2 = await k.copy(2);
    const add = { keyId: k.keyId, proof: k.proof, version: 2, copy: c2.body, end: [c.at.id], when: "now" };
    const stolen = await w.send(ana(), "POST", "/copies", { ...add, proof: b64url(newKey()) });
    assert.deepEqual([stolen.status, (await stolen.json()).error], [403, "wrong_proof"]);
    assert.equal(w.events.at(-1)!.reason, "wrong_proof");
    assert.equal((await w.send(ana(), "POST", "/copies", { ...add, version: 3 })).status, 409, "a version skipped");
    assert.equal((await w.send(ana(), "POST", "/copies", { ...add, version: 1 })).status, 409, "an old one");
    assert.equal((await w.server.status(ANA)).key!.copies[0]!.id, c.at.id, "still there");

    // An old session may: whoever holds the root key has nothing to steal here.
    assert.equal((await w.send(ana(T0 - DAY), "POST", "/copies", add)).status, 200);
    const [first, second] = [await k.copy(3), await k.copy(3)];
    const both = await Promise.all([first, second].map(async (x) => (await w.send(ana(), "POST", "/copies", { keyId: k.keyId, proof: k.proof, version: 3, copy: x.body })).status));
    assert.deepEqual([...both].sort(), [200, 409], "two devices at once: one goes in, the other looks again");
    // Replayed: the request that is there already is answered as it was, and changes nothing.
    const replay = await w.send(ana(), "POST", "/copies", add);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).copy.sealed, c2.body.sealed);
    const status = await w.server.status(ANA);
    assert.equal(status.key!.version, 3);
    assert.equal(status.key!.copies.length, 2);
    // One that was destroyed can't be replayed back in.
    const back = await w.send(ana(), "POST", "/copies", { keyId: k.keyId, proof: k.proof, version: 1, copy: c.body });
    assert.equal(back.status, 409);
    assert.equal((await w.send(ana(), "POST", "/key", { keyId: k.keyId, proof: k.proof, copy: c.body })).status, 409);
  });

  it("a copy that was replaced waits thirty days and is destroyed; now is now; the last way back never goes", async () => {
    const w = world({ store: make() });
    const k = await made();
    const [c, c2, c3] = [await k.copy(), await k.copy(2), await k.copy(3)];
    await w.send(ana(), "POST", "/key", { keyId: k.keyId, proof: k.proof, copy: c.body });
    await w.send(ana(), "POST", "/copies", { keyId: k.keyId, proof: k.proof, version: 2, copy: c2.body, end: [c.at.id] });
    const release = async (x: { ask: unknown }) => (await (await w.send(ana(w.clock.now), "POST", "/release", { copies: [x.ask] })).json()).copies[0].half;
    w.clock.now = T0 + 30 * DAY - 1;
    assert.equal(await release(c), c.body.half, "its half still opens it");
    w.clock.now += 1;
    assert.equal(await release(c), null, "not a moment longer, prune or no prune");
    assert.equal(await w.server.prune(), 1);
    assert.ok(!JSON.stringify((await w.store.read(ANA))!.record).includes(c.body.half), "destroyed, not hidden");
    assert.equal(await w.server.prune(), 0);

    await w.send(ana(), "POST", "/copies", { keyId: k.keyId, proof: k.proof, version: 3, copy: c3.body, end: [c2.at.id], when: "now" });
    assert.equal(await release(c2), null);
    assert.ok(!JSON.stringify((await w.store.read(ANA))!.record).includes(c2.body.half));
    const last = await w.send(ana(), "POST", "/copies", { keyId: k.keyId, proof: k.proof, version: 4, copy: null, end: [c3.at.id], when: "now" });
    assert.deepEqual([last.status, (await last.json()).error], [409, "last_way"]);
    assert.equal(await release(c3), c3.body.half);
    const code = await k.code(4);
    await w.send(ana(), "POST", "/code", { keyId: k.keyId, proof: k.proof, version: 4, code: code.body });
    assert.equal((await w.send(ana(), "POST", "/copies", { keyId: k.keyId, proof: k.proof, version: 5, copy: null, end: [c3.at.id], when: "now" })).status, 200, "with a code there is a way");
  });

  it("copies are bounded: the one used longest ago waits to go, and past twice as many no more are taken", async () => {
    const w = world({ store: make(), maxCopies: 2 });
    const k = await made();
    const copies = [await k.copy(1)];
    await w.send(ana(), "POST", "/key", { keyId: k.keyId, proof: k.proof, copy: copies[0]!.body });
    for (let v = 2; v <= 5; v += 1) copies.push(await k.copy(v));
    const add = async (v: number) => {
      w.clock.now += MINUTE;
      return (await w.send(ana(w.clock.now), "POST", "/copies", { keyId: k.keyId, proof: k.proof, version: v, copy: copies[v - 1]!.body })).status;
    };
    assert.equal(await add(2), 200);
    // The first is used: the second is the one longest unused.
    w.clock.now += MINUTE;
    await w.send(ana(w.clock.now), "POST", "/release", { copies: [copies[0]!.ask] });
    assert.equal(await add(3), 200);
    const ends = (await w.server.status(ANA)).key!.copies.map((c) => c.endsAt !== null);
    assert.deepEqual(ends, [false, true, false]);
    assert.equal(await add(4), 200);
    assert.equal(await add(5), 409);
    assert.equal((await w.server.status(ANA)).key!.copies.length, 4);
  });

  it("starting over needs a recent sign-in, keeps the key given up for thirty days, and whoever holds that one can take it back", async () => {
    const w = world({ store: make() });
    const [k, k2] = [await made(), await made()];
    const [c, d] = [await k.copy(), await k2.copy()];
    await w.send(ana(), "POST", "/key", { keyId: k.keyId, proof: k.proof, copy: c.body });
    const over = { keyId: k2.keyId, proof: k2.proof, copy: d.body, replaces: k.keyId };
    assert.equal((await w.send(ana(T0 - DAY), "POST", "/key", over)).status, 401);
    assert.equal((await w.send(ana(), "POST", "/key", { ...over, replaces: newId() })).status, 409, "it names the key it gives up");
    assert.equal((await w.send(ana(), "POST", "/key", over)).status, 200);
    assert.deepEqual(w.events.slice(-1).map((e) => [e.type, e.keyId]), [["replaced", k2.keyId]]);
    const status = await w.server.status(ANA);
    assert.deepEqual([status.key!.keyId, status.givenUp.map((x) => [x.keyId, x.endsAt])], [k2.keyId, [[k.keyId, T0 + 30 * DAY]]]);
    // The half of the first still opens it: a start over that was a mistake, or a thief's, destroys nothing for a month.
    assert.equal((await (await w.send(ana(), "POST", "/release", { copies: [c.ask] })).json()).copies[0].half, c.body.half);
    // Changes are for the account's key alone.
    assert.equal((await w.send(ana(), "POST", "/copies", { keyId: k.keyId, proof: k.proof, version: 2, copy: (await k.copy(2)).body })).status, 409);

    const back = { keyId: k.keyId, proof: k.proof, replaces: k2.keyId };
    assert.equal((await w.send(ana(), "POST", "/key", { ...back, proof: k2.proof })).status, 403);
    assert.equal((await w.send(ana(T0 - DAY), "POST", "/key", back)).status, 401);
    assert.equal((await w.send(ana(), "POST", "/key", back)).status, 200);
    assert.equal(w.events.at(-1)!.type, "taken_back");
    const after = await w.server.status(ANA);
    assert.deepEqual([after.key!.keyId, after.key!.endsAt, after.key!.copies.length, after.givenUp.map((x) => x.keyId)], [k.keyId, null, 1, [k2.keyId]]);

    // Over and over, somebody with the session can't push the person's own key out: past five it is refused.
    let current = k.keyId;
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const next = await made();
      const r = await w.send(ana(), "POST", "/key", { keyId: next.keyId, proof: next.proof, copy: null, replaces: current });
      statuses.push(r.status);
      if (r.ok) current = next.keyId;
    }
    assert.deepEqual(statuses, [200, 200, 200, 200, 409, 409]);
    assert.ok((await w.server.status(ANA)).givenUp.some((x) => x.keyId === k.keyId));
    assert.equal((await w.send(ana(), "POST", "/key", { ...back, replaces: current })).status, 200, "and it can still be taken back");
  });

  it("deleting the account destroys everything, and a device whose token outlived it puts nothing back", async () => {
    const w = world({ store: make() });
    const k = await made();
    const [c, code] = [await k.copy(), await k.code(1)];
    const create = { keyId: k.keyId, proof: k.proof, copy: c.body, code: code.body };
    await w.send(ana(), "POST", "/key", create);
    assert.equal(await w.server.deleteUser(ANA), true);
    assert.equal(w.events.at(-1)!.type, "deleted");
    const left = JSON.stringify((await w.store.read(ANA))!.record);
    for (const x of [c.body.half, c.body.sealed, code.body.sealed, k.keyId]) assert.ok(!left.includes(x));
    assert.deepEqual((await (await w.send(ana(), "POST", "/release", { copies: [c.ask], codes: [code.ask] })).json()), { copies: [{ id: c.at.id, half: null, sealed: null }], codes: [{ id: code.at.id, sealed: null }] });
    for (const r of [await w.send(ana(), "GET", ""), await w.send(ana(), "POST", "/key", create), await w.send(ana(), "POST", "/copies", { keyId: k.keyId, proof: k.proof, version: 2, copy: c.body })]) {
      assert.deepEqual([r.status, (await r.json()).error], [410, "gone"]);
    }
    assert.equal(await w.server.deleteUser(ANA), false, "nothing left to destroy");
    // The same id signed up again: a new account, that very minute. The old one's sessions are still nobody's.
    w.clock.now += MINUTE;
    const again = await made();
    assert.equal((await w.send(ana(w.clock.now), "GET", "")).status, 200);
    assert.equal((await w.send(ana(w.clock.now), "POST", "/key", { keyId: again.keyId, proof: again.proof })).status, 200);
    assert.equal((await w.server.status(ANA)).key!.keyId, again.keyId);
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
    const r = { v: 1 as const, keys: [], deletedAt: null };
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
  const good = { keyId: k.keyId, proof: k.proof, copy: c.body };
  const bad: unknown[] = [
    { ...good, keyId: "short" }, { ...good, keyId: `${k.keyId}=` }, { ...good, proof: 7 }, { ...good, replaces: 7 }, { ...good, replaces: k.keyId },
    { ...good, copy: { ...c.body, half: c.body.half.slice(1) } }, { ...good, copy: { ...c.body, sealed: "dk1." } }, { ...good, copy: { ...c.body, sealed: c.body.sealed.replace("dk1.", "dk9.") } },
    { ...good, copy: { ...c.body, place: "Over here" } }, { ...good, copy: { ...c.body, id: null } }, { ...good, copy: "copy" }, { ...good, code: { id: newId() } },
  ];
  for (const b of bad) assert.equal(await status(w.send(ana(), "POST", "/key", b)), 400, JSON.stringify(b));
  for (const b of [{ copies: [c.ask], codes: "x" }, { copies: Array(9).fill(c.ask) }, { copies: [{ id: c.at.id }] }]) assert.equal(await status(w.send(ana(), "POST", "/release", b)), 400);
  assert.equal(await w.store.read(ANA), null, "none of it left a mark");
});

test("a store that fails is a failure, never an account with no key", async () => {
  const down = { ...memoryStore(), read: async () => { throw new Error("connection refused"); } };
  const w = world({ store: down });
  const r = await w.send(ana(), "GET", "");
  assert.deepEqual([r.status, await r.json()], [500, { error: "internal" }]);
  assert.deepEqual(w.observed, [{ route: "GET /keys", reason: "internal", detail: "connection refused" }]);
});

test("an authorize that throws is nobody, and one with an id that isn't text neither", async () => {
  for (const authorize of [() => { throw new Error("no"); }, () => null, () => undefined, () => ({ userId: 7 as unknown as string }), () => ({ userId: "a\nb" }), () => ({ userId: "x".repeat(257) })]) {
    const w = world({ authorize });
    assert.equal((await w.send(ana(), "GET", "")).status, 401);
  }
});

test("browsers: only the origins listed, and the preflight answered", async () => {
  const w = world({ origins: ["https://example.com"] });
  const yes = await w.send(ana(), "GET", "", undefined, { origin: "https://example.com" });
  assert.equal(yes.headers.get("access-control-allow-origin"), "https://example.com");
  assert.equal((await w.send(ana(), "GET", "", undefined, { origin: "https://evil.example" })).headers.get("access-control-allow-origin"), null);
  const pre = await w.server.fetch(new Request("https://api.example.com/keys/release", { method: "OPTIONS", headers: { origin: "https://example.com" } }));
  assert.deepEqual([pre.status, pre.headers.get("access-control-allow-headers")], [204, "authorization, content-type"]);
});
