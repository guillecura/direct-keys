/**
 * The ways a key could be lost, or its way back closed without a word, that the review of 27 December 2026 found by
 * trying, and those found after it: each is here as it was shown then, and as it has to go now.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { b64url } from "../src/bytes.ts";
import {
  createKeys, httpKeys, KeysError, memoryDevice, memoryPersonal,
  type DeviceStore, type KeyCall, type Keys, type OlderKey, type Opened, type PersonalStore,
} from "../src/client.ts";
import { newId, newKey } from "../src/format.ts";
import { createKeyServer, type KeyRecord, type KeyStore } from "../src/index.ts";
import { ANA, bearer, DAY, dice, hex, MINUTE, olderHere, opened, root, T0, world, type Device } from "./helpers.ts";
import { phoneIn, ways } from "./ways.ts";

type World = ReturnType<typeof world>;
type Cloud = ReturnType<typeof memoryPersonal>;
type Memory = ReturnType<typeof memoryDevice>;
type Older = Awaited<ReturnType<Device["open"]>>["older"][number];

const reasonOf = (work: Promise<unknown>) => work.then(() => "done", (e: unknown) => (e instanceof KeysError ? e.reason : String(e)));
const why = async (d: Device) => { const r = await d.open(); return r.state === "locked" ? r.why : r.state; };
const brief = (o: Older) => ({ here: o.key !== null, until: o.until, half: o.half, code: o.code });
/** The server's record of Ana, and another put in its place: a backup restored, or the wrong database for a while. */
const backup = async (w: World) => (await w.store.read(ANA))!.record;
const restored = async (w: World, record: Awaited<ReturnType<typeof backup>> | null) => {
  const now = await w.store.read(ANA);
  assert.ok(record ? await w.store.write(ANA, record, now?.rev ?? null) : !now || (await w.store.remove(ANA, now.rev)));
};
/** What a cloud has reaches another phone's. */
const arrives = (from: Device, to: Device) => { for (const [k, v] of (from.personal as Cloud).entries) (to.personal as Cloud).entries.set(k, v); };
const newPhone = async (w: World, from: Device) => root(await w.device({ personal: from.personal }).open());

test("the app's own key, adopted once, is the account's again the day somebody else starts over", async () => {
  const w = world();
  const own = newKey();
  const phone = w.device();
  const first = opened(await phone.open({ adopt: own }));
  await w.device().keys.startOver();
  const r = await phone.open({ adopt: own });
  assert.deepEqual([r.state, r.older.map((k) => k.id)], ["locked", [first.key.id]]);
  const before = w.requests.length;
  const back = opened(await phone.keys.takeBack({ bytes: own }));
  assert.deepEqual([root(back), back.key.id, back.personal], [hex(own), first.key.id, "kept"]);
  assert.deepEqual(w.requests.slice(before).map((x) => [x.method, x.path, x.status]), [["GET", "", 200], ["POST", "/key", 200]]);
  assert.equal(await newPhone(w, phone), hex(own));
});

test("a key given up that can still be brought back is said at every start, until when and with what", async () => {
  const w = world();
  const lost = w.device();
  const first = root(await lost.open());
  const paper = await lost.keys.newCode();
  await paper.save();
  // A new phone whose cloud didn't bring the half yet, and an impatient person.
  const cloud = memoryPersonal();
  const next = w.device({ personal: cloud });
  assert.equal(await why(next), "no-half");
  const second = opened(await next.keys.startOver());
  const until = T0 + 30 * DAY;
  assert.deepEqual(second.older.map(brief), [{ here: false, until, half: false, code: true }], "its code opens it");
  // The half arrives the next day.
  w.clock.now += DAY;
  for (const [k, v] of (lost.personal as Cloud).entries) cloud.entries.set(k, v);
  for (let day = 1; day < 28; day += 9) {
    const r = opened(await next.open());
    assert.deepEqual(r.older.map(brief), [{ here: false, until, half: true, code: true }], `day ${day}`);
    w.clock.now += 9 * DAY;
  }
  // An old session is asked to sign in, not told that something failed.
  assert.equal((await next.keys.openOlder()).state, "sign-in");
  next.signIn();
  const r = opened(await next.keys.openOlder());
  assert.deepEqual([root(r), olderHere(r)], [root(second), [first]]);
  // Too late for whoever didn't: it is said to be gone from everywhere but here.
  w.clock.now = until;
  next.signIn();
  assert.deepEqual(opened(await next.open()).older.map(brief), [{ here: true, until: null, half: false, code: false }]);
  assert.equal(await reasonOf(w.device({ personal: null }).keys.restore(paper.code)), "no_code");
});

test("a thief started over: the person's half and their code still open their key, and both are said", async () => {
  const w = world();
  const lost = w.device();
  const first = root(await lost.open());
  const paper = await lost.keys.newCode();
  await paper.save();
  await w.device().keys.startOver();
  // The half in the cloud is of the key that was given up, which isn't a stranger's half.
  const next = w.device({ personal: lost.personal });
  const r = await next.open();
  assert.ok(r.state === "locked");
  assert.deepEqual([r.why, r.code, r.older.map(brief)], ["given-up", true, [{ here: false, until: T0 + 30 * DAY, half: true, code: true }]]);
  const older = await next.keys.openOlder();
  assert.deepEqual([older.state, olderHere(older)], ["locked", [first]]);
  assert.equal(root(await next.keys.takeBack(older.older[0]!.key!)), first);
  // And with the paper alone, in a browser.
  await w.device().keys.startOver();
  const web = w.device({ personal: null });
  assert.deepEqual((({ state, ...x }) => [state, "why" in x && x.why, "code" in x && x.code])(await web.open()), ["locked", "no-store", true]);
  const byCode = await web.keys.restore(paper.code);
  assert.deepEqual([byCode.state, olderHere(byCode)], ["locked", [first]]);
  assert.equal(root(await web.keys.takeBack(byCode.older[0]!.key!)), first);
});

test("the account's key is on this phone among the older ones: used, not asked for", async () => {
  const w = world();
  // Two phones whose cloud said no, so all they have is the key. Somebody starts over; one of them takes it back.
  const [one, two] = [w.device({ personal: null }), w.device({ personal: null })];
  const first = root(await one.open());
  const code = await one.keys.newCode();
  await code.save();
  await two.keys.restore(code.code);
  await w.device().keys.startOver();
  assert.deepEqual([await why(one), await why(two)], ["no-store", "no-store"]);
  await one.keys.takeBack((await one.open()).older[0]!.key!);
  const r = opened(await two.open());
  assert.deepEqual([root(r), r.how, r.checked], [first, "here", true]);
  // The same with a cloud, and a session of days ago: it isn't asked to sign in for a key it has.
  const v = world();
  const phone = v.device();
  const key = opened(await phone.open()).key;
  await v.device().keys.startOver();
  assert.equal(await why(phone), "given-up");
  await v.device({ personal: null }).keys.takeBack(key);
  v.clock.now += DAY;
  assert.equal(root(await phone.open()), hex(key.bytes));
  // And a phone that has the one from before, when the app brings the account's (unwrapped with a passkey, say).
  const u = world();
  const [late, other] = [u.device({ personal: null }), u.device({ personal: null })];
  const [before, its] = [root(await late.open()), newKey()];
  await other.keys.startOver();
  await other.keys.takeBack({ bytes: its });
  const s = opened(await late.open({ create: false, adopt: its }));
  assert.deepEqual([root(s), s.how, s.checked, olderHere(s)], [hex(its), "adopted", true, [before]]);
});

test("a sign-out leaves a key that nobody else has, and one whose only way back is about to end", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.open());
  const second = opened(await phone.keys.startOver());
  assert.deepEqual(olderHere(second), [root(first)]);
  assert.deepEqual(await phone.keys.forget(), { done: false, last: [first.key.id] }, "the server gives it back for a month, and then nobody");
  assert.deepEqual(await phone.keys.forget({ evenIfLast: true }), { done: true });
  // The account's own key, with no other copy than one that waits to go: its cloud is full.
  const v = world();
  const old = v.device();
  opened(await old.open());
  const code = await old.keys.newCode();
  await code.save();
  const tablet = v.device();
  await tablet.keys.restore(code.code);
  await tablet.keys.rotate({ everywhere: true });
  const record = await backup(v);
  record.keys[0]!.code = null;
  await restored(v, record);
  (old.personal as { add: unknown }).add = async () => { throw new Error("full"); };
  v.clock.now += 30 * DAY - MINUTE;
  const r = opened(await old.open());
  assert.deepEqual([r.personal, r.personalProblem], ["failed", "failed"]);
  assert.deepEqual(await old.keys.forget(), { done: false, last: [r.key.id] });
});

test("whoever has a session can't use up the person's changes: the key comes back the same minute, a month long", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.open());
  const thief = opened(await w.device().keys.startOver());
  const stolen = { userId: ANA, signedInAt: w.clock.now };
  for (let day = 0; day < 29; day += 4) {
    w.clock.now = T0 + day * DAY + MINUTE;
    for (let i = 0; i < 61; i += 1) await w.send(stolen, "POST", "/copies", { proof: b64url(newKey()), version: 2 });
    for (let i = 0; i < 61; i += 1) await w.send(stolen, "POST", "/key", { proof: b64url(newKey()), replaces: null });
  }
  phone.signIn();
  assert.equal(root(await phone.keys.takeBack((await phone.open()).older[0]!.key!)), first);
  const draft = await phone.keys.newCode();
  await draft.save();
  await phone.keys.rotate({ now: true });
  assert.equal(await newPhone(w, phone), first);
  assert.notEqual(thief.key.id, (await w.server.status(ANA)).key!.keyId);
  // An old session is told to sign in, the twentieth time as the first.
  const next = w.device({ personal: phone.personal, signedInAt: T0 });
  for (let i = 0; i < 25; i += 1) assert.equal((await next.open()).state, "sign-in");
});

test("the wrong database for an hour: no half is taken out of the cloud for what it doesn't know", async () => {
  const w = world();
  const phone = w.device();
  const cloud = phone.personal as Cloud;
  const first = root(await phone.open());
  w.clock.now = T0 + 9 * DAY;
  const old = await backup(w);
  w.clock.now = T0 + 10 * DAY;
  await phone.keys.rotate();
  w.clock.now = T0 + 18 * DAY;
  const right = await backup(w);
  await restored(w, old);
  // The phone that rotated knows that this server went back; another with the same cloud doesn't, and sees it in the half.
  const tablet = w.device({ personal: cloud, store: memoryDevice() });
  assert.equal(opened(await phone.open()).problem, "behind");
  assert.equal(opened(await tablet.open()).problem, null);
  assert.equal(opened(await tablet.open()).personal, "kept");
  assert.equal(cloud.entries.size, 2);
  await restored(w, right);
  w.clock.now = T0 + 19 * DAY;
  assert.equal(opened(await phone.open()).problem, null);
  // The phone is lost, and the person buys another weeks later.
  w.clock.now = T0 + 45 * DAY;
  assert.equal(await newPhone(w, phone), first);
});

test("nor while others go on changing things there: this phone knows that it isn't up to what it was", async () => {
  const w = world();
  const phone = w.device();
  const cloud = phone.personal as Cloud;
  const first = root(await phone.open());
  const code = await phone.keys.newCode();
  await code.save();
  const other = w.device();
  await other.keys.restore(code.code);
  const old = await backup(w);
  await phone.keys.rotate();
  for (let i = 0; i < 4; i += 1) await (await phone.keys.newCode()).save();
  const right = await backup(w);
  w.clock.now += 9 * DAY;
  await restored(w, old);
  // The other phone, which had seen nothing later, takes the key past the version that the half of the good copy has.
  for (let i = 0; i < 3; i += 1) await (await other.keys.newCode()).save();
  assert.equal(opened(await phone.open()).problem, "behind");
  assert.equal(cloud.entries.size, 2);
  await restored(w, right);
  w.clock.now += 22 * DAY;
  assert.equal(await newPhone(w, phone), first, "the copy that was replaced is gone, and the one that took its place has its half");
});

test("nor for weeks on it, with what the person changes there: a half goes only when its server says that it destroyed its copy", async () => {
  const w = world();
  const phone = w.device();
  const cloud = phone.personal as Cloud;
  const first = root(await phone.open());
  const old = await backup(w);
  await phone.keys.rotate();
  const right = await backup(w);
  await restored(w, old);
  // The app is told that there is no code now, and the person saves one: from here on this is the server.
  for (let i = 0; i < 4; i += 1) {
    await (await phone.keys.newCode()).save();
    w.clock.now += 8 * DAY;
    assert.equal(opened(await phone.open()).problem, null);
  }
  assert.equal(cloud.entries.size, 2, "the half this one says nothing of is still there");
  await restored(w, right);
  assert.equal((await w.server.status(ANA)).key!.copies.length, 1, "the first copy's wait is over there too");
  assert.equal(await newPhone(w, phone), first);
});

test("a server restored from before the last recovery code: the phone says that the paper doesn't open it", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.open());
  const one = await phone.keys.newCode();
  await one.save();
  const old = await backup(w);
  w.clock.now += DAY;
  const two = await phone.keys.newCode();
  await two.save();
  await restored(w, old);
  const r = opened(await phone.open());
  assert.deepEqual([r.checked, r.problem, r.code], [true, "behind", false], "the server has a code: not the one the person wrote down last");
  assert.equal(await reasonOf(w.device({ personal: null }).keys.restore(two.code)), "code_wrong");
  // The app offers another, which is what puts it right: here, and on a phone that had heard of the second one.
  phone.signIn();
  const tablet = w.device({ personal: phone.personal });
  await tablet.open();
  const three = await phone.keys.newCode();
  await three.save();
  const after = opened(await phone.open());
  assert.deepEqual([after.problem, after.code], ["behind", true], "it isn't the server this phone knew, for all that");
  assert.equal(opened(await tablet.open()).code, true);
  assert.equal(root(await w.device({ personal: null }).keys.restore(three.code)), first);
  // It is there to stay: after a week it is taken for good.
  w.clock.now += 7 * DAY;
  assert.deepEqual([opened(await phone.open()).problem, opened(await phone.open()).code], [null, true]);
});

test("a code saved on the wrong database isn't taken for one that opens the key, and a sign-out doesn't count on it", async () => {
  // Somebody with no cloud (a browser, or who said no to Drive): the paper is all there is.
  const w = world();
  const phone = w.device({ personal: null });
  const first = root(await phone.open());
  const code = async () => { const c = await phone.keys.newCode(); await c.save(); w.clock.now += DAY; return c.code; };
  await code();
  const old = await backup(w);
  for (let i = 0; i < 3; i += 1) await code();
  const right = await backup(w);
  // Yesterday's data for an hour: the app is told that there is no code, offers one, and the person throws the others away.
  await restored(w, old);
  const during = opened(await phone.open());
  assert.deepEqual([during.code, during.problem], [false, "behind"]);
  const paper = await code();
  phone.signIn();
  assert.equal(opened(await phone.open()).code, true);
  assert.deepEqual(await phone.keys.forget(), { done: false, last: [during.key.id] }, "it goes with this server, if the other one comes back");
  await restored(w, right);
  phone.signIn();
  const after = opened(await phone.open());
  assert.deepEqual([after.problem, after.code], [null, false], "the server is the one it knew, and the paper isn't");
  assert.equal(await reasonOf(w.device({ personal: null, signedInAt: w.clock.now }).keys.restore(paper)), "code_wrong");
  assert.deepEqual(await phone.keys.forget(), { done: false, last: [after.key.id] });
  const last = await code();
  assert.equal(opened(await phone.open()).code, true);
  assert.deepEqual(await phone.keys.forget(), { done: true });
  assert.equal(root(await w.device({ personal: null, signedInAt: w.clock.now }).keys.restore(last)), first);

  // The same with what another phone saves there, for one that hears of it; and an older paper that turns up is one.
  const v = world();
  const [one, two] = [v.device(), v.device()];
  await one.open();
  const shared = await one.keys.newCode();
  await shared.save();
  await two.keys.restore(shared.code);
  const before = await backup(v);
  v.clock.now += MINUTE;
  await (await two.keys.newCode()).save();
  await one.open();
  const good = await backup(v);
  await restored(v, before);
  v.clock.now += MINUTE;
  await (await two.keys.newCode()).save();
  assert.equal(opened(await one.open()).code, true);
  await restored(v, good);
  for (const d of [one, two]) assert.equal(opened(await d.open()).code, false);
  await restored(v, before);
  assert.equal(opened(await one.keys.restore(shared.code)).code, true, "they have just typed it");
  assert.equal(opened(await one.open()).code, true);
});

test("a code that another phone saves is news, though it is of the same millisecond or the server's clock was put back", async () => {
  const w = world();
  const [one, two] = [w.device(), w.device()];
  await one.open();
  const code = await one.keys.newCode();
  await code.save();
  await two.keys.restore(code.code);
  for (const later of [0, -60 * MINUTE]) {
    w.clock.now += later;
    await (await two.keys.newCode()).save();
    assert.equal(opened(await one.open()).code, true);
  }
});

test("a rotation on a server that went back doesn't make its old code good", async () => {
  const w = world();
  const phone = w.device();
  await phone.open();
  await (await phone.keys.newCode()).save();
  const old = await backup(w);
  w.clock.now += DAY;
  const two = await phone.keys.newCode();
  await two.save();
  await restored(w, old);
  for (let i = 0; i < 3; i += 1) {
    const r = opened(await phone.open());
    assert.deepEqual([r.code, r.problem], [false, "behind"]);
    assert.equal(await reasonOf(phone.keys.rotate({ now: true })), "no_code");
    await phone.keys.rotate();
  }
  w.clock.now += 8 * DAY;
  assert.deepEqual([opened(await phone.open()).problem, opened(await phone.open()).code], [null, false], "nor does the time that makes the server good");
  assert.equal(await reasonOf(w.device({ personal: null }).keys.restore(two.code)), "code_wrong");
});

test("a code whose saving was never answered may be on nobody's paper: another is offered", async () => {
  const w = world();
  const phone = w.device({ personal: null });
  const first = root(await phone.open());
  await (await phone.keys.newCode()).save();
  w.clock.now += DAY;
  const real = w.server.fetch;
  w.server.fetch = async (req) => { const r = await real(req); if (new URL(req.url).pathname === "/keys/code") throw new TypeError("the answer was lost"); return r; };
  const lost = await phone.keys.newCode();
  assert.equal(await reasonOf(lost.save()), "offline", "the app says that it couldn't, and the person throws it away");
  w.server.fetch = real;
  assert.equal((await w.server.status(ANA)).key!.version, 3, "but it got there, and the one before is no more");
  assert.equal(opened(await phone.open()).code, false);
  assert.equal((await phone.keys.forget()).done, false);
  // The same paper, tried again, is good.
  await lost.save();
  assert.equal(opened(await phone.open()).code, true);
  assert.equal(root(await w.device({ personal: null }).keys.restore(lost.code)), first);

  // One that didn't get there, and another that did, and is the paper the person has. The data of before is put back, and the
  // first one arrives after all.
  const before = await backup(w);
  w.clock.now += DAY;
  let lands: (() => Promise<Response>) | null = null;
  w.server.fetch = async (req) => { const copy = req.clone(); if (new URL(req.url).pathname !== "/keys/code") return real(req); lands = () => real(copy as Request); throw new TypeError("timed out"); };
  assert.equal(await reasonOf((await phone.keys.newCode()).save()), "offline");
  w.server.fetch = real;
  await (await phone.keys.newCode()).save();
  await restored(w, before);
  w.clock.now += MINUTE;
  assert.equal((await lands!()).status, 200);
  assert.equal(opened(await phone.open()).code, false, "nobody has it");
});

test("however many more fail after it, a code that got there without an answer stays nobody's", async () => {
  const w = world();
  const phone = w.device({ personal: null });
  const first = opened(await phone.open());
  const real = w.server.fetch;
  let sent = 0;
  w.server.fetch = async (req) => {
    if (new URL(req.url).pathname !== "/keys/code") return real(req);
    if ((sent += 1) === 1) await real(req);
    throw new TypeError("no answer");
  };
  for (let i = 0; i < 40; i += 1) assert.equal(await reasonOf((await phone.keys.newCode()).save()), "offline");
  w.server.fetch = real;
  assert.equal(opened(await phone.open()).code, false);
  assert.deepEqual(await phone.keys.forget(), { done: false, last: [first.key.id] });
});

test("a server restored from before a start over: the key in use stays in use, and the app is told", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.open());
  const old = await backup(w);
  w.clock.now += DAY;
  phone.signIn();
  const second = opened(await phone.keys.startOver());
  const right = await backup(w);
  await restored(w, old);
  for (let i = 0; i < 3; i += 1) {
    const r = opened(await phone.open());
    assert.deepEqual([r.key.id, r.checked, r.problem, r.code, r.personal], [second.key.id, false, "behind", null, "unknown"]);
    assert.ok(olderHere(r).includes(root(first)));
    w.clock.now += MINUTE;
  }
  assert.equal((phone.personal as Cloud).entries.size, 2, "nothing is done with a server that doesn't know");
  const its = newKey();
  assert.ok(olderHere(await phone.open({ adopt: its })).includes(hex(its)), "nor is the app's own key forgotten meanwhile");
  // The right one comes back: nothing happened.
  const wrong = await backup(w);
  await restored(w, right);
  assert.deepEqual([opened(await phone.open()).checked, opened(await phone.open()).problem], [true, null]);
  // Or the backup is there to stay: the person signs in, and the app puts the key back.
  await restored(w, wrong);
  const back = opened(await phone.keys.takeBack(opened(await phone.open()).key));
  assert.deepEqual([back.key.id, back.checked, back.problem, back.personal], [second.key.id, true, "behind", "kept"]);
  w.clock.now += 7 * DAY;
  assert.equal(opened(await phone.open()).problem, null);
  phone.signIn();
  assert.equal(await newPhone(w, phone), root(second));
  assert.deepEqual((await w.server.status(ANA)).givenUp.map((k) => k.keyId), [first.key.id]);
});

test("nor does a phone set up after the start over, however long after, take the new key for the account's first", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.open());
  const old = await backup(w);
  w.clock.now += DAY;
  phone.signIn();
  const second = opened(await phone.keys.startOver());
  // The first one can still be brought back; or it was destroyed, and only its name is left.
  for (const day of [0, 31]) {
    w.clock.now += day * DAY;
    const next = w.device({ personal: phone.personal });
    assert.equal(opened(await next.open()).how, "restored");
    const right = await backup(w);
    await restored(w, old);
    const r = opened(await next.open());
    assert.deepEqual([r.key.id, r.checked, r.problem, r.older.map((k) => k.id)], [second.key.id, false, "behind", [first.key.id]], `${day} days after`);
    await restored(w, right);
  }
});

test("however much others change on the backup, it isn't the server this phone knew: the key in use stays in use", async () => {
  for (const more of [0, 1, 2, 3, 20]) {
    const w = world();
    const [phone, other] = [w.device(), w.device()];
    await phone.open();
    const code = await phone.keys.newCode();
    await code.save();
    await other.keys.restore(code.code);
    const old = await backup(w);
    w.clock.now += DAY;
    phone.signIn();
    const second = opened(await phone.keys.startOver());
    await (await phone.keys.newCode()).save();
    const right = await backup(w);
    await restored(w, old);
    for (let i = 0; i < more; i += 1) { w.clock.now += MINUTE; if (i % 2) await (await other.keys.newCode()).save(); else await other.keys.rotate(); }
    const r = opened(await phone.open());
    assert.deepEqual([r.key.id, r.checked, r.problem, r.code], [second.key.id, false, "behind", null], `${more} changes`);
    await restored(w, right);
    assert.deepEqual([opened(await phone.open()).problem, opened(await phone.open()).code], [null, true]);
  }
});

test("a start over on the wrong database: what was sealed since is sealed with a key that only this phone has, and it says so", async () => {
  // Heard of at once, or at the next start when the answer was lost.
  for (const lost of [false, true]) {
    const w = world();
    const phone = w.device();
    const first = opened(await phone.open());
    const old = await backup(w);
    for (let i = 0; i < 5; i += 1) { w.clock.now += MINUTE; await phone.keys.rotate(); }
    const right = await backup(w);
    await restored(w, old);
    await phone.open();
    const real = w.server.fetch;
    if (lost) w.server.fetch = async (req) => { const r = await real(req); if (req.method === "POST") throw new TypeError("the answer was lost"); return r; };
    assert.equal((await phone.keys.startOver()).state, lost ? "later" : "open");
    w.server.fetch = real;
    const third = opened(await phone.open());
    assert.notEqual(third.key.id, first.key.id);
    w.clock.now += 50 * MINUTE;
    await restored(w, right);
    phone.signIn();
    const r = opened(await phone.open());
    assert.deepEqual([r.key.id, r.checked, r.problem], [third.key.id, false, "behind"]);
    assert.deepEqual(r.older.map((k) => [k.id, brief(k)]), [[first.key.id, { here: true, until: null, half: true, code: false }]], "the server's own");
    assert.deepEqual(await phone.keys.forget(), { done: false, last: [third.key.id] }, "the other one's half is in the cloud");
    const back = opened(await phone.keys.takeBack(r.key));
    assert.deepEqual([back.key.id, back.checked, back.problem, back.older.map((k) => k.id)], [third.key.id, true, null, [first.key.id]]);
    assert.equal(await newPhone(w, phone), root(third));
  }
});

test("a phone set up while the server has no data at all: with the right data back it goes on to the account's key, and what it made is said", async () => {
  for (const cloud of [true, false]) {
    for (const how of ["the first start", "a start over", "the app's own key"] as const) {
      const w = world();
      const before = w.device(cloud ? {} : { personal: null });
      const first = root(await before.open());
      const paper = await before.keys.newCode();
      await paper.save();
      w.clock.now += 40 * DAY;
      const right = await backup(w);
      await restored(w, null);
      w.clock.now += MINUTE;
      // The app's own data isn't there either, so the app says that the account has none; and nor is its half, on this phone.
      const next = w.device(cloud ? {} : { personal: null });
      const made = opened(await (how === "a start over" ? next.keys.startOver() : next.open(how === "the first start" ? {} : { adopt: newKey() })));
      assert.equal(made.how, how === "the app's own key" ? "adopted" : "created");
      const hour = await backup(w);
      await restored(w, right);
      w.clock.now += 50 * MINUTE;
      if (cloud) arrives(before, next);
      next.signIn();
      let r = await next.open({ create: false });
      if (!cloud) {
        assert.deepEqual([r.state, r.state === "locked" && r.code], ["locked", true], "the paper opens it, and it is asked for");
        r = await next.keys.restore(paper.code);
      }
      assert.deepEqual([root(r), opened(r).checked, opened(r).code], [first, true, true], how);
      assert.deepEqual(r.older.map((k) => [k.id, k.key !== null, k.until]), [[made.key.id, true, null]], "what was sealed in that hour still opens");
      assert.deepEqual([(await w.server.status(ANA)).givenUp, (await next.keys.forget()).done], [[], false], "nothing was given up for it, and nobody else has that hour's");
      // That hour once more, and then the right data for good: both keys are here all along, and the account's is the one in use.
      for (const data of [hour, right]) {
        await restored(w, data);
        r = opened(await next.open({ create: false }));
        assert.deepEqual([root(r), ...olderHere(r)].sort(), [first, root(made)].sort());
      }
      assert.equal(root(r), first);
    }
  }
});

test("a phone set up on a backup, where the person starts over: with the right data back the server's own key is said, and opens, before anybody gives it up", async () => {
  const w = world();
  const before = w.device();
  const first = opened(await before.open());
  const old = await backup(w);
  w.clock.now += DAY;
  const paper = await before.keys.newCode();
  await paper.save();
  const right = await backup(w);
  await restored(w, old);
  const next = w.device();
  assert.equal(await why(next), "no-half");
  const second = opened(await next.keys.startOver());
  await restored(w, right);
  w.clock.now += 50 * MINUTE;
  arrives(before, next);
  next.signIn();
  const r = opened(await next.open());
  assert.deepEqual([r.key.id, r.checked, r.problem], [second.key.id, false, "behind"], "it was asked for on this phone");
  assert.deepEqual(r.older.map((k) => [k.id, brief(k)]), [[first.key.id, { here: false, until: null, half: true, code: true }]]);
  assert.deepEqual(await next.keys.forget(), { done: false, last: [second.key.id] });
  const [its] = (await next.keys.openOlder()).older;
  assert.deepEqual([its!.id, brief(its!)], [first.key.id, { here: true, until: null, half: true, code: true }]);
  // By the paper too, which leaves the server's in use.
  const other = w.device({ store: memoryDevice((next.local as Memory).text), personal: null });
  const typed = opened(await other.keys.restore(paper.code));
  assert.deepEqual([typed.key.id, typed.checked, typed.older.map((k) => k.id)], [first.key.id, true, [second.key.id]]);
  const back = opened(await next.keys.takeBack(its!.key!));
  assert.deepEqual([back.key.id, back.checked, back.older.map((k) => k.id), olderHere(back)], [first.key.id, true, [second.key.id], [root(second)]]);
  assert.deepEqual((await w.server.status(ANA)).givenUp, [], "and nothing was given up for it");
  // It was chosen here, so it stays before a server that never heard of it, though this phone has known no other than the backup.
  const stranger = world();
  await stranger.device().open();
  await restored(w, await backup(stranger));
  const s = opened(await next.open());
  assert.deepEqual([s.key.id, s.checked, s.problem], [first.key.id, false, "behind"]);
});

test("the phones that only heard of that hour's key go back to theirs with the right data, and keep it", async () => {
  // The server is empty, a new phone makes a key, and the one that always had the good one is opened in that hour.
  {
    const w = world();
    const phone = w.device();
    const first = root(await phone.open());
    w.clock.now += 40 * DAY;
    const right = await backup(w);
    await restored(w, null);
    const next = w.device();
    const made = root(await next.open());
    arrives(next, phone);
    w.clock.now += MINUTE;
    phone.signIn();
    const there = opened(await phone.open());
    assert.deepEqual([root(there), there.problem, olderHere(there)], [made, "behind", [first]], "the server says so, and it is news");
    await restored(w, right);
    w.clock.now += 50 * MINUTE;
    const r = opened(await phone.open());
    assert.deepEqual([root(r), r.checked, r.problem, olderHere(r)], [first, true, null, [made]]);
  }
  // A backup, on which another phone starts over.
  const w = world();
  const cloud = memoryPersonal();
  const [phone, other] = [w.device({ personal: cloud }), w.device({ personal: cloud })];
  const first = root(await phone.open());
  await other.open();
  const old = await backup(w);
  w.clock.now += DAY;
  await phone.keys.rotate();
  await phone.open();
  const right = await backup(w);
  await restored(w, old);
  w.clock.now += MINUTE;
  other.signIn();
  phone.signIn();
  const over = root(await other.keys.startOver());
  w.clock.now += MINUTE;
  assert.equal(root(await phone.open()), over);
  await restored(w, right);
  w.clock.now += MINUTE;
  const r = opened(await phone.open());
  assert.deepEqual([root(r), r.checked, r.problem, olderHere(r)], [first, true, null, [over]]);
  // Once a server is taken for good, what it said is what this phone knows: a backup of before it doesn't undo it.
  await restored(w, old);
  other.signIn();
  const third = root(await other.keys.startOver());
  for (const day of [0, 8]) {
    w.clock.now += day * DAY + MINUTE;
    phone.signIn();
    assert.equal(root(await phone.open()), third);
  }
  await restored(w, old);
  const s = opened(await phone.open());
  assert.deepEqual([root(s), s.checked, s.problem], [third, false, "behind"]);
});

test("the other data twice, or two servers that take turns: a sign-out counts on nothing that wasn't there when the known one was last seen", async () => {
  for (const news of [false, true]) {
    const w = world();
    const phone = w.device({ personal: null });
    await phone.open();
    const code = async () => { const c = await phone.keys.newCode(); await c.save(); w.clock.now += DAY; return c.code; };
    await code();
    let other = await backup(w);
    await code();
    let right = await backup(w);
    await restored(w, other);
    assert.deepEqual([opened(await phone.open()).code, opened(await phone.open()).problem], [false, "behind"]);
    // The app offers a code, and the person writes this one down and throws the others away.
    const paper = await code();
    other = await backup(w);
    await restored(w, right);
    w.clock.now += MINUTE;
    assert.equal(opened(await phone.open()).code, false, "the paper is of the other one");
    if (news) {
      await w.device().open({ adopt: opened(await phone.open()).key.bytes });
      right = await backup(w);
      w.clock.now += MINUTE;
      assert.equal(opened(await phone.open()).problem, null);
    }
    await restored(w, other);
    w.clock.now += MINUTE;
    phone.signIn();
    assert.deepEqual([opened(await phone.open()).problem, (await phone.keys.forget()).done], ["behind", false], news ? "with news in between" : "with none");
    await restored(w, right);
    assert.equal(await reasonOf(w.device({ personal: null }).keys.restore(paper)), "code_wrong", "nothing else would have brought it back");
  }
  // The same with the copy that a phone puts on the other one, whose half is still in its cloud.
  const w = world();
  const store = memoryDevice();
  await w.device({ personal: null, store }).open();
  let other = await backup(w);
  await (await w.device({ personal: null, store }).keys.newCode()).save();
  const right = await backup(w);
  await restored(w, other);
  const phone = w.device({ store });
  assert.equal(opened(await phone.open()).personal, "added");
  other = await backup(w);
  await restored(w, right);
  assert.equal(opened(await w.device({ personal: null, store }).open()).code, true);
  await restored(w, other);
  assert.deepEqual([opened(await phone.open()).personal, opened(await phone.open()).problem], ["kept", "behind"]);
  assert.equal((await phone.keys.forget()).done, false);
  // Nor on a copy that is in use there, and waits to go on the one it knew.
  const v = world();
  const rotated = v.device();
  await rotated.open();
  const before = await backup(v);
  await rotated.keys.rotate();
  assert.deepEqual(await v.device({ personal: rotated.personal, store: memoryDevice((rotated.local as Memory).text) }).keys.forget(), { done: true });
  await restored(v, before);
  assert.equal(opened(await rotated.open()).personal, "kept");
  assert.equal((await rotated.keys.forget()).done, false);
  // It does on a code that both have.
  const u = world();
  const bare = u.device({ personal: null });
  await bare.open();
  const code = await bare.keys.newCode();
  await code.save();
  const same = await backup(u);
  await u.device().keys.restore(code.code);
  assert.equal(opened(await bare.open()).problem, null);
  await restored(u, same);
  assert.deepEqual([opened(await bare.open()).problem, (await bare.keys.forget()).done], ["behind", true]);
});

test("what the person chose on this phone stays in use, whichever server comes next: only its own word moves it", async () => {
  // On a server that never heard of either: another person's work with the same id, a database of tests.
  const elsewhere = world();
  await elsewhere.device().open();
  const strange = await backup(elsewhere);
  const w = world();
  const cloud = memoryPersonal();
  const [phone, other] = [w.device({ personal: cloud }), w.device({ personal: cloud })];
  const first = opened(await phone.open());
  await other.open();
  const old = await backup(w);
  await phone.keys.rotate();
  const right = await backup(w);
  await restored(w, old);
  // There the other phone starts over twice, and this one goes back to the first of the two.
  const over = opened(await other.keys.startOver());
  w.clock.now += MINUTE;
  assert.equal(opened(await phone.open()).key.id, over.key.id);
  await other.keys.startOver();
  w.clock.now += MINUTE;
  assert.notEqual(opened(await phone.open()).key.id, over.key.id);
  phone.signIn();
  assert.equal(opened(await phone.keys.takeBack(over.key)).key.id, over.key.id);
  await restored(w, right);
  const r = opened(await phone.open());
  assert.deepEqual([r.key.id, r.checked, r.older[0]!.id], [over.key.id, false, first.key.id]);
  // Its own server's key, chosen in turn, stays before a stranger too.
  assert.equal(opened(await phone.keys.takeBack(r.older[0]!.key!)).checked, true);
  await restored(w, strange);
  const s = opened(await phone.open());
  assert.deepEqual([s.key.id, s.checked, s.problem], [first.key.id, false, "behind"]);
});

test("a key that its server destroyed isn't one that it never had: the phone goes on, though the server's clock was ahead once", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.open());
  const code = await phone.keys.newCode();
  await code.save();
  const other = w.device();
  await other.keys.restore(code.code);
  // The clock is a day ahead when this phone last looks, and right again when the other one starts over that same day.
  w.clock.now += DAY;
  await phone.keys.rotate();
  w.clock.now -= DAY - 60 * MINUTE;
  other.signIn();
  const second = opened(await other.keys.startOver());
  w.clock.now += 33 * DAY;
  arrives(other, phone);
  phone.signIn();
  assert.deepEqual((await w.server.status(ANA)).endedKeys, [first.key.id]);
  const r = opened(await phone.open());
  assert.deepEqual([root(r), r.how, r.checked, r.problem, olderHere(r)], [root(second), "restored", true, null, [root(first)]]);
});

test("a rotation now, and then the data of an hour before: what was left of the old pair opens the key for a month", async () => {
  for (const everywhere of [false, true]) {
    const w = world();
    const phone = w.device();
    const cloud = phone.personal as Cloud;
    const first = root(await phone.open());
    await (await phone.keys.newCode()).save();
    const before = await backup(w);
    w.clock.now += DAY;
    await phone.keys.rotate({ everywhere, now: true });
    const after = await backup(w);
    // The phone is lost before it is opened again.
    for (const day of [0, 28]) {
      w.clock.now += day * DAY;
      await restored(w, before);
      assert.equal(await newPhone(w, phone), first);
      await restored(w, after);
      assert.equal(await newPhone(w, phone), first);
    }
    w.clock.now += 2 * DAY;
    await phone.open();
    assert.equal(cloud.entries.size, 1, "and then it goes");
    assert.equal(await newPhone(w, phone), first);
  }
});

test("somebody new, whose first start was cut and who installed the app again: lost, with nothing to lose, and they start over", async () => {
  const w = world();
  const [cloud, local] = [memoryPersonal(), memoryDevice()];
  const real = w.server.fetch;
  w.server.fetch = async (req) => { if (req.method === "POST") throw new TypeError("no network"); return real(req); };
  assert.equal((await w.device({ personal: cloud, store: local }).open()).state, "later");
  w.server.fetch = real;
  w.clock.now += 11 * MINUTE;
  // An old session will do: there is no key to take the place of.
  const again = w.device({ personal: cloud, signedInAt: 0 });
  assert.equal(await why(again), "lost");
  const over = opened(await again.keys.startOver());
  assert.deepEqual([over.how, w.events.map((e) => e.type)], ["created", ["created"]], "nobody is told that a key was replaced");
  // And the first phone comes back, with its own still under way.
  assert.equal(root(await w.device({ personal: cloud, store: local, signedInAt: w.clock.now }).open()), root(over));
});

test("after a server went back, what another phone does there is news, not the past", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const [phone, tablet] = [w.device({ personal: cloud }), w.device({ personal: cloud })];
  opened(await phone.open());
  opened(await tablet.open());
  const old = await backup(w);
  for (let i = 0; i < 5; i += 1) await (await phone.keys.newCode()).save();
  await restored(w, old);
  w.clock.now += MINUTE;
  // The tablet, which had heard nothing later, saves a code and then starts over: the phone follows.
  const code = await tablet.keys.newCode();
  await code.save();
  assert.deepEqual([opened(await phone.open()).problem, opened(await phone.open()).code], ["behind", true]);
  w.clock.now += MINUTE;
  tablet.signIn();
  const over = opened(await tablet.keys.startOver());
  phone.signIn();
  const r = opened(await phone.open());
  assert.deepEqual([r.key.id, r.how], [over.key.id, "restored"]);

  // And a phone whose own key the backup never knew: what was started over there since is the account's all the same.
  const v = world();
  const shared = memoryPersonal();
  const [mine, theirs] = [v.device({ personal: shared }), v.device({ personal: shared })];
  opened(await mine.open());
  opened(await theirs.open());
  const before = await backup(v);
  const second = opened(await mine.keys.startOver());
  for (let i = 0; i < 4; i += 1) await (await mine.keys.newCode()).save();
  await restored(v, before);
  v.clock.now += MINUTE;
  theirs.signIn();
  const third = opened(await theirs.keys.startOver());
  mine.signIn();
  const s = opened(await mine.open());
  assert.deepEqual([s.key.id, olderHere(s).includes(root(second))], [third.key.id, true]);
});

test("a server that lost the key, or never had it: none is made while the cloud says that there was one", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.open());
  const right = await backup(w);
  w.clock.now += DAY;
  phone.signIn();
  await restored(w, null);
  const next = w.device({ personal: phone.personal });
  for (const create of [true, false]) {
    const r = await next.open({ create });
    assert.deepEqual([r.state, "why" in r && [r.why, r.code]], ["locked", ["lost", false]]);
  }
  // Nor for the app's own key, which isn't the one of that half: it comes back among the older ones.
  const its = newKey();
  const other = w.device({ personal: phone.personal });
  const r = await other.open({ adopt: its });
  assert.deepEqual([r.state, "why" in r && r.why, olderHere(r)], ["locked", "lost", [hex(its)]]);
  assert.equal(await w.store.read(ANA), null);
  // A phone that has the key puts it back by itself, and says that the server had lost it.
  const back = opened(await phone.open());
  assert.deepEqual([root(back), back.problem, back.code], [first, "behind", false]);
  next.signIn();
  assert.equal(root(await next.open()), first);
  // The right table comes back: everybody has the same key.
  await restored(w, right);
  assert.deepEqual([root(await phone.open()), root(await next.open())], [first, first]);
  // Or nobody has it any more, and the person says so.
  w.clock.now += MINUTE * 10;
  await restored(w, null);
  const only = w.device({ personal: phone.personal });
  assert.equal(await why(only), "lost");
  const over = opened(await only.keys.startOver());
  assert.equal(over.how, "created");
  assert.equal(await newPhone(w, only), root(over));
});

test("a first key another phone is making right now is waited for, and isn't taken for one that was lost", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const [one, two] = [w.device({ personal: cloud }), w.device({ personal: cloud })];
  // Its half is in the cloud, and the rest isn't on the server yet.
  const real = w.server.fetch;
  w.server.fetch = async (req) => { if (req.method === "POST") throw new TypeError("no network"); return real(req); };
  assert.equal((await one.open()).state, "later");
  w.server.fetch = real;
  const r = await two.open();
  assert.deepEqual([r.state, "reason" in r && r.reason, cloud.entries.size], ["later", "under_way", 1]);
  const first = root(await one.open());
  assert.deepEqual([root(await two.open()), w.events.filter((e) => e.type === "created").length], [first, 1]);
  // One that never came back: minutes later it is said to be lost, and the person decides.
  const v = world();
  const left = memoryPersonal();
  const serve = v.server.fetch;
  v.server.fetch = async (req) => { if (req.method === "POST") throw new TypeError("no network"); return serve(req); };
  await v.device({ personal: left }).open();
  v.server.fetch = serve;
  const next = v.device({ personal: left });
  assert.equal((await next.open()).state, "later");
  v.clock.now += 10 * MINUTE;
  assert.equal(await why(next), "lost");
});

test("erase() is for an account that was deleted, and a session that ended doesn't say that it was: the server does, or the app", async () => {
  const w = world();
  const phone = w.device();
  const { keys, session, personal, local } = phone;
  const first = root(await phone.open());
  const reasons = async () => [await reasonOf(keys.erase({ confirmed: true })), await reasonOf(keys.erase({ confirmed: false }))];
  assert.deepEqual(await reasons(), ["not_deleted", "not_deleted"], "the account is alive, whatever the app says");
  // "Delete my account" didn't go through because the session had ended: the likeliest reason of all.
  session.userId = "";
  assert.equal(await reasonOf(keys.erase({ confirmed: false })), "unauthorized");
  session.userId = ANA;
  const real = w.server.fetch;
  w.server.fetch = async () => { throw new TypeError("no network"); };
  assert.deepEqual(await reasons(), ["offline", "offline"], "nor when nobody can be asked");
  w.server.fetch = real;
  assert.deepEqual([root(await phone.open()), (personal as Cloud).entries.size], [first, 1]);
  await assert.rejects((keys.erase as () => Promise<void>)(), /confirmed/);

  // Deleted: the server says it to a session from before, for a day.
  const other = w.device({ personal: memoryPersonal(), store: memoryDevice((local as Memory).text) });
  await w.server.deleteUser(ANA);
  await other.keys.erase({ confirmed: false });
  assert.equal((other.local as Memory).text, null);
  // But in most sign-ins the session goes with the account, and only the app has heard it.
  session.userId = "";
  assert.equal(await reasonOf(keys.erase({ confirmed: false })), "unauthorized");
  await keys.erase({ confirmed: true });
  assert.deepEqual([(local as Memory).text, (personal as Cloud).entries.size], [null, 0]);
  // A server that has no key and no note of it: a row taken away by a trigger, or a table that was lost.
  const v = world();
  const third = v.device();
  await third.open();
  await v.store.remove(ANA, (await v.store.read(ANA))!.rev);
  assert.equal(await reasonOf(third.keys.erase({ confirmed: false })), "not_deleted");
  await third.keys.erase({ confirmed: true });
  assert.equal((third.local as Memory).text, null);
});

test("a rotation that failed isn't done days later: its copy goes in, and nothing else ends", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.open());
  const code = await phone.keys.newCode();
  await code.save();
  const tablet = w.device({ personal: memoryPersonal("huawei-drive") });
  await tablet.keys.restore(code.code);
  const real = w.server.fetch;
  w.server.fetch = async (req) => { if (req.method === "POST") throw new TypeError("no network"); return real(req); };
  assert.equal(await reasonOf(phone.keys.rotate({ everywhere: true, now: true })), "offline");
  w.server.fetch = real;
  w.clock.now += 6 * DAY;
  opened(await phone.open());
  assert.deepEqual((await w.server.status(ANA)).key!.copies.map((c) => [c.place, c.endsAt]), [["memory", null], ["huawei-drive", null], ["memory", null]]);
  assert.equal(await newPhone(w, tablet), first);
  // Asked for again, it is done.
  await phone.keys.rotate({ everywhere: true, now: true });
  assert.equal((await w.server.status(ANA)).key!.copies.length, 1);
});

test("a start over that reaches the server after the phone gave up waiting: the phone has its key, with a cloud or without", async () => {
  for (const personal of [memoryPersonal(), null]) {
    const w = world();
    const phone = w.device({ personal });
    const first = opened(await phone.open());
    const real = w.server.fetch;
    let lands: (() => Promise<Response>) | null = null;
    w.server.fetch = async (req) => {
      if (req.method !== "POST" || new URL(req.url).pathname !== "/keys/key") return real(req);
      const copy = req.clone();
      lands = () => real(copy as Request);
      throw new TypeError("timed out");
    };
    assert.equal((await phone.keys.startOver()).state, "later");
    const meanwhile = opened(await phone.open());
    assert.deepEqual([meanwhile.key.id, meanwhile.older], [first.key.id, []], "a key that sealed nothing isn't handed out as one");
    assert.deepEqual(await phone.keys.forget(), personal ? { done: true } : { done: false, last: [first.key.id] }, "nor is it one that would be lost");
    assert.equal(root(await phone.open()), root(first));
    assert.equal((await phone.keys.startOver()).state, "later");
    opened(await phone.open());
    await lands!();
    w.server.fetch = real;
    const after = opened(await phone.open());
    assert.notEqual(after.key.id, first.key.id);
    assert.equal(after.key.id, (await w.server.status(ANA)).key!.keyId);
    assert.deepEqual([olderHere(after), after.personal], [[root(first)], personal ? "kept" : "none"], "and its half was left where it was");
    if (personal) assert.equal(await newPhone(w, phone), root(after));
  }
});

test("the user id is for ever: under another one, neither the cloud nor the right code opens anything", async () => {
  const w = world();
  const phone = w.device({ userId: "1001" });
  opened(await phone.open());
  const code = await phone.keys.newCode();
  await code.save();
  // The app moves her row to an id of another sign-in.
  await w.store.write("2002", (await w.store.read("1001"))!.record, null);
  const next = w.device({ userId: "2002", personal: phone.personal });
  assert.equal(await why(next), "no-half");
  assert.equal(await reasonOf(next.keys.restore(code.code)), "code_wrong");
});

test("the sign-in server is down, or the session ended: the key on the phone is the app's all the same", async () => {
  let down = false;
  const w = world({
    authorize: (req) => {
      if (down) throw new Error("connect ECONNREFUSED: the auth server");
      const [user, at] = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "").split("|");
      return user ? { userId: user, signedInAt: Number(at) } : null;
    },
  });
  const phone = w.device();
  const first = root(await phone.open());
  down = true;
  const r = opened(await phone.open());
  assert.deepEqual([root(r), r.checked, r.problem], [first, false, "authorize_failed"]);
  assert.equal((await w.device({ personal: phone.personal }).open()).state, "later");
  down = false;
  phone.session.userId = "";
  const s = opened(await phone.open());
  assert.deepEqual([root(s), s.checked, s.problem], [first, false, "unauthorized"], "a document in front of an inspector, with the session over");
  const next = w.device({ personal: phone.personal });
  next.session.userId = "";
  assert.equal((await next.open()).state, "sign-in");
  assert.equal((await next.keys.restore((await phone.keys.newCode()).code)).state, "sign-in");
});

test("a key on the phone waits for nobody: neither a network that swallows the request nor a cloud that hangs", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.open());
  const never = <T>() => new Promise<T>(() => undefined);
  const text = () => (phone.local as Memory).text!;
  const server = httpKeys({ url: "https://api.example.com/keys", headers: () => bearer(phone.session), fetch: (async (u: string, i: RequestInit) => w.server.fetch(new Request(u, i))) as unknown as typeof fetch });
  const quick = async (work: Promise<Awaited<ReturnType<Device["open"]>>>) => {
    const r = await Promise.race([work, new Promise<null>((ok) => setTimeout(() => ok(null), 200))]);
    assert.ok(r, "it waited");
    return r;
  };
  const mute = createKeys({ userId: ANA, server: () => never(), device: memoryDevice(text()), personal: phone.personal });
  const a = opened(await quick(mute.open({ create: false })));
  assert.deepEqual([root(a), a.how, a.checked, a.problem, a.code, a.personal], [first, "here", false, null, false, "unknown"]);
  // The next start of the app, with the last check still waiting: at once again.
  assert.equal(root(await quick(mute.open({ create: false }))), first);

  // One whose session hangs while it renews itself: the call gives up like any other.
  const renewing = createKeys({ userId: ANA, server: httpKeys({ url: "https://api.example.com/keys", headers: () => never(), timeoutMs: 50 }), device: memoryDevice(text()), personal: phone.personal });
  assert.equal(opened((await opened(await quick(renewing.open({ create: false }))).check)!).problem, "offline");

  const hung: PersonalStore = { ...phone.personal!, list: () => never() };
  const stuck = createKeys({ userId: ANA, server, device: memoryDevice(text()), personal: hung, patienceMs: 50 });
  const b = opened(await quick(stuck.open({ create: false })));
  assert.equal(root(b), first);
  const c = opened((await b.check)!);
  assert.deepEqual([c.checked, c.personal, c.personalProblem], [true, "failed", "timeout"], "and what came after says what hangs");
  assert.equal((await stuck.status()).userId, ANA, "nothing else waits for it");
  // On a new phone there is nothing to hand over: it says what it couldn't read.
  const next = createKeys({ userId: ANA, server, device: memoryDevice(), personal: hung, patienceMs: 50 });
  const d = await next.open({ create: false });
  assert.deepEqual([d.state, "why" in d && [d.why, d.personalProblem]], ["locked", ["no-store", "timeout"]]);
  // One that hangs while it takes a half may have taken it: the same one is tried again, never another.
  const inner = memoryPersonal();
  let hangs = true;
  const half: PersonalStore = { ...inner, add: async (account, entry) => { await inner.add(account, entry); if (hangs) await never(); } };
  const slow = createKeys({ userId: ANA, server, device: memoryDevice(text()), personal: half, patienceMs: 50 });
  const last = async () => opened((await opened(await slow.open({ create: false })).check)!);
  assert.equal((await last()).personalProblem, "timeout");
  assert.equal((await last()).personalProblem, "pending");
  hangs = false;
  assert.deepEqual([(await last()).personal, inner.entries.size], ["kept", 1]);
});

test("what check says when the account went on, or was deleted, comes as open() would say it", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.open());
  await w.device().keys.startOver();
  const r = opened(await phone.keys.open({ create: true }));
  assert.equal(root(r), first, "handed over before anybody knows");
  assert.equal((await r.check)!.state, "locked");
  assert.equal((await phone.keys.open({ create: true })).state, "locked", "and from then on, known");
  await phone.keys.takeBack((await phone.open()).older[0]!.key!);
  await w.server.deleteUser(ANA);
  const s = opened(await phone.keys.open({ create: true }));
  assert.equal(await reasonOf(s.check!), "gone");
  // Nobody has to wait for it, and one that fails with nobody waiting breaks nothing.
  opened(await phone.keys.open({ create: true }));
});

test("a thief's five start overs don't keep the person who lost everything from beginning again", async () => {
  const w = world();
  const first = opened(await w.device().open());
  const thief = w.device();
  for (let i = 0; i < 7; i += 1) opened(await thief.keys.startOver());
  const person = w.device();
  const over = opened(await person.keys.startOver());
  assert.equal(await newPhone(w, person), root(over));
  assert.ok((await w.server.status(ANA)).givenUp.some((k) => k.keyId === first.key.id));
});

test("the phone in daily use keeps its copy, however many others come: the one that goes is one nobody uses, and it is told", async () => {
  const w = world();
  const main = w.device();
  const first = root(await main.open());
  const code = await main.keys.newCode();
  await code.save();
  const mine = [...(main.personal as Cloud).entries.values()][0]!.split(".")[2];
  for (let i = 0; i < 10; i += 1) {
    w.clock.now += DAY;
    main.signIn();
    opened(await main.open());
    opened(await w.device({ personal: memoryPersonal("block-store") }).keys.restore(code.code));
  }
  const copies = (await w.server.status(ANA)).key!.copies;
  assert.deepEqual(copies.filter((c) => c.endsAt !== null).map((c) => c.createdAt), [T0 + DAY], "the first of the others, never opened again");
  assert.equal(copies.find((c) => c.id === mine)!.usedAt, w.clock.now);
  assert.equal(w.events.filter((e) => e.type === "copies_ended").length, 1);
  assert.equal(await newPhone(w, main), first);
  // One request more a day, and only that.
  const before = w.requests.length;
  await main.open();
  assert.deepEqual(w.requests.slice(before).map((r) => r.method), ["GET"]);
  // It takes the half's proof to say so, and there is nothing to learn by asking.
  assert.equal((await w.send(main.session, "POST", "/used", { id: mine, proof: b64url(newKey()) })).status, 403);
  assert.equal((await w.send(main.session, "POST", "/used", { id: newId() })).status, 400);
});

/** What a caller's compiler stops (`npm run typecheck`): each of these compiled once, and did something else than it seemed. */
export function mistakes(keys: Keys, older: OlderKey[], store: KeyStore, device: DeviceStore, server: KeyCall) {
  // @ts-expect-error whether a first key may be made
  void keys.open();
  // @ts-expect-error a key to bring back, given to the call that makes a new one
  void keys.startOver(older[0]);
  // @ts-expect-error a key that this device may not have
  void keys.takeBack(older[0]!.key);
  // @ts-expect-error whether the server has confirmed that the account is deleted
  void keys.erase();
  // @ts-expect-error where the person's half goes
  createKeys({ userId: ANA, server, device });
  // @ts-expect-error who hears of it
  createKeyServer({ store, authorize: () => null });
  // @ts-expect-error when they signed in
  createKeyServer({ store, audit: null, authorize: () => ({ userId: ANA }) });
}

test("the calls that invited a mistake: a key to take back is never left out, and whether to make one has to be said", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.open());
  const { keys } = phone;
  const none = first.older[0]?.key;
  await assert.rejects((keys.takeBack as (k: unknown) => Promise<unknown>)(none), TypeError);
  await assert.rejects((keys.startOver as (k: unknown) => Promise<unknown>)(none), TypeError, "what the call was once");
  for (const how of [undefined, {}, { adopt: newKey() }]) await assert.rejects((keys.open as (how: unknown) => Promise<unknown>)(how), /create/);
  assert.equal((await w.server.status(ANA)).key!.keyId, first.key.id);
  const how = { userId: ANA, server: httpKeys({ url: "https://x" }), device: memoryDevice() };
  assert.throws(() => createKeys(how as unknown as Parameters<typeof createKeys>[0]), /personal/);
  // The app's own key when the account has another: not a word, once. Now it is in `older`, on this phone.
  const its = newKey();
  const two = w.device({ personal: phone.personal });
  const r = opened(await two.open({ adopt: its }));
  assert.deepEqual([root(r), olderHere(r)], [root(first), [hex(its)]]);
  assert.deepEqual(olderHere(opened(await two.keys.open({ create: false, adopt: its }))), [hex(its)], "in the answer that waits for nobody too");
  assert.equal(root(await two.keys.takeBack(r.older[0]!.key!)), hex(its));
});

test("an account with no key says which ones this phone has", async () => {
  const w = world();
  const phone = w.device({ personal: null });
  const first = root(await phone.open());
  await w.device().keys.startOver();
  assert.equal(await why(phone), "no-store");
  await restored(w, null);
  const r = await phone.open({ create: false });
  assert.deepEqual([r.state, olderHere(r)], ["empty", [first]]);
  assert.equal(root(await phone.keys.takeBack(r.older[0]!.key!)), first);
});

// MARK: Power cuts in the calls that had none

type Act = (d: Device, carry: { key: string; code: string; older: Device }) => Promise<unknown>;

/** `act` on a phone whose power is cut at each of its operations, before it and after it, and what must hold once it starts again. */
async function cutEverywhere(setup: (w: World) => Promise<{ phone: Device; key: string; code?: string }>, act: Act, check: (w: World, d: Device, key: string, code: string) => Promise<void>) {
  const run = async (cut?: { at: number; after: boolean }) => {
    const w = world();
    const { phone, key, code = "" } = await setup(w);
    const d = w.device({ personal: phone.personal, store: phone.local, cut });
    await act(d, { key, code, older: phone }).catch((e) => { if (!cut) throw e; });
    return { w, d, key, code };
  };
  const { d: dry } = await run();
  assert.ok(dry.count >= 2);
  for (let at = 1; at <= dry.count; at += 1) {
    for (const after of [false, true]) {
      const { w, d, key, code } = await run({ at, after });
      try {
        await check(w, d.restarted(), key, code);
      } catch (e) {
        throw new Error(`power cut ${after ? "after" : "before"} operation ${at} of ${dry.count}`, { cause: e });
      }
    }
  }
}

const withCode = async (w: World, d = w.device()) => {
  const key = root(await d.open());
  const draft = await d.keys.newCode();
  await draft.save();
  return { phone: d, key, code: draft.code };
};

test("the recovery code, a key taken back, one the app brings, a rotation everywhere, a sign-out, an older key, a deletion: cut anywhere", async (t) => {
  await t.test("restore(code)", () => cutEverywhere(
    async (w) => { const { key, code } = await withCode(w); return { phone: w.device(), key, code }; },
    (d, { code }) => d.keys.restore(code),
    async (w, d, key, code) => {
      let r = await d.open();
      if (r.state === "locked") r = await d.keys.restore(code);
      assert.equal(root(r), key);
      assert.equal(await newPhone(w, d), key);
    },
  ));
  await t.test("takeBack()", () => cutEverywhere(
    async (w) => { const phone = w.device(); const key = root(await phone.open()); await w.device().keys.startOver(); assert.equal(await why(phone), "given-up"); return { phone, key }; },
    async (d) => { const r = await d.open(); await d.keys.takeBack(r.older[0]!.key!); },
    async (w, d, key) => {
      let r = await d.open();
      if (r.state === "locked") r = await d.keys.takeBack(r.older.find((k) => k.key)!.key!);
      assert.equal(root(r), key);
      assert.equal(await newPhone(w, d), key);
    },
  ));
  const own = newKey();
  await t.test("open({ adopt })", () => cutEverywhere(
    async (w) => ({ phone: w.device(), key: hex(own) }),
    (d) => d.open({ adopt: own }),
    async (w, d, key) => {
      assert.equal(root(await d.open({ adopt: own })), key);
      assert.equal(await newPhone(w, d), key);
    },
  ));
  await t.test("rotate({ everywhere, now })", () => cutEverywhere(
    withCode,
    (d) => d.keys.rotate({ everywhere: true, now: true }),
    async (w, d, key, code) => {
      assert.equal(await newPhone(w, d), key, "before the phone starts again");
      assert.equal(root(await d.open()), key);
      assert.equal(await newPhone(w, d), key);
      assert.equal(root(await w.device({ personal: null }).keys.restore(code)), key);
    },
  ));
  await t.test("forget()", () => cutEverywhere(
    async (w) => { const phone = w.device(); return { phone, key: root(await phone.open()) }; },
    (d) => d.keys.forget(),
    async (_w, d, key) => assert.equal(root(await d.open()), key),
  ));
  await t.test("openOlder()", () => cutEverywhere(
    async (w) => { const a = w.device(); const key = root(await a.open()); const b = w.device({ personal: a.personal }); await b.keys.startOver(); return { phone: b, key }; },
    (d) => d.keys.openOlder(),
    async (_w, d, key) => assert.ok(olderHere(await d.keys.openOlder()).includes(key)),
  ));
  await t.test("erase()", () => cutEverywhere(
    async (w) => { const phone = w.device(); const key = root(await phone.open()); await w.server.deleteUser(ANA); return { phone, key }; },
    (d) => d.keys.erase({ confirmed: true }),
    async (_w, d) => {
      await d.keys.erase({ confirmed: true });
      assert.deepEqual([(d.local as Memory).text, (d.personal as Cloud).entries.size], [null, 0]);
    },
  ));
});

// MARK: Every way a phone may find things

test("from every way a phone may find things, no call loses a key: the account's at hand is used, and each is kept and said", async () => {
  for (const way of ways) {
    const { w, phone, id, local, cloud, paper, run } = await phoneIn(way);
    const r = await run();
    const s = await w.server.status(ANA);
    const line = `${JSON.stringify(way)}: ${typeof r === "string" ? r : JSON.stringify("done" in r ? r : [r.state, r.state === "locked" && r.why])}`;
    const ok = (what: unknown, message: string) => assert.ok(what, `${message}, ${line}`);
    const has = way.has.split(" ").filter(Boolean);
    // The key in use is one that this server never heard of, and it is known to be the account's: it stays in use, and the app
    // is told. But for a first key that the account's own came before.
    const elsewhere = way.uses === "stray" && way.seen !== "" && way.seen !== "first" && ["known", "first, before it"].includes(way.came);
    const stays = elsewhere && (way.call === "open" || way.call === "openOlder");
    const theirs = stays ? id.stray : id.own;
    const left = way.call === "forget" && typeof r === "object" && "done" in r && r.done;
    const next = async () => { const n = await w.device({ personal: way.cloud === "none" ? null : cloud }).open({ create: false }); return n.state === "open" ? n.key.id : n.state; };
    const typed = async () => { const n = paper && (await w.device({ personal: null }).keys.restore(paper)); return n && n.state === "open" && n.key.id; };

    // Nothing at hand is dropped, but by a sign-out that leaves a way to it; and nothing the server has.
    for (const n of has) ok(left ? (await next()) === id[n] || (await typed()) === id[n] : local.text!.includes(id[n]!), `${n} is lost`);
    // The code on the server is the person's unless this phone has heard of a later one, or was never answered when it sent it.
    const good = way.code && !["after elsewhere", "never answered"].includes(way.paper);
    if (typeof r === "object" && "state" in r && r.state === "open" && r.checked && r.how === "here" && r.key.id === id.own) assert.equal(r.code, good, line);
    if (left && !good && way.cloud === "none") ok(!has.includes("own"), "it signs out with no way back");
    if (left && way.seen.startsWith("another's,")) ok(way.seen.endsWith("code") ? good : way.cloud === "own", "it counts on what the server it knew didn't have");
    if (left) ok(way.seen !== "another's for a day", "and that one had none");
    if (way.call === "rotate now" && r === "done") ok(good, "there is no other way back");
    const there = [s.key, ...s.givenUp].map((k) => k?.keyId);
    const destroyed = way.call === "rotate everywhere now" && r === "done" && has.includes("given") ? "given" : "";
    for (const n of ["own", "given"]) if (id[n]) assert.equal(there.includes(id[n]), n !== destroyed, `${n} on the server, ${line}`);

    if (typeof r === "object" && "state" in r) {
      const said = [...r.older.map((k) => k.id), ...(r.state === "open" ? [r.key.id] : [])];
      for (const n of has) ok(said.includes(id[n]!), `nobody hears of ${n}`);
      if (r.state !== "sign-in") for (const k of [...s.givenUp.map((g) => g.keyId), ...(way.brings ? [id[way.brings]!] : [])]) ok(said.includes(k), "nobody hears of one");
      if (stays) {
        assert.deepEqual([r.state === "open" && r.key.id, "checked" in r && r.checked, "problem" in r && r.problem, "code" in r && r.code], [id.stray, false, "behind", null], line);
        // And the first of the others is the server's own, with every way to open it before anybody gives it up.
        const [its] = r.older;
        assert.deepEqual([its!.id, its!.until, its!.half, its!.code], [id.own, null, way.cloud.includes("own"), good], line);
        assert.equal(its!.key !== null, has.includes("own") || (way.call === "openOlder" && way.cloud.includes("own")), line);
      } else if (r.state === "open") assert.equal(s.key!.keyId, r.key.id, line);
      if (way.call.startsWith("take ")) assert.equal(r.state === "open" && r.key.id, id[way.call.slice(5)], line);
      if (way.call === "startOver") ok(r.state === "open" && r.how === "created" && !Object.values(id).includes(r.key.id), "it doesn't start over");
      if (way.call === "openOlder" && way.cloud.includes("given")) ok(local.text?.includes(id.given!), "the half in the cloud isn't used");
      if (way.call === "open" || way.call === "openOlder") {
        if (id.own) assert.equal(s.key!.keyId, id.own, `another key in its place, ${line}`);
        if (`${way.has} ${way.brings}`.includes("own")) assert.equal(r.state === "open" && r.key.id, theirs, line);
        if (!way.account && !way.create && !way.brings && !way.uses) assert.equal(s.key, null, `a key was made, ${line}`);
      }
    } else if (r === "done") {
      assert.equal(s.key!.keyId, id.own, line);
      if (way.call !== "code") assert.equal(await next(), id.own, line);
    }
    // And the next start uses the account's key, if it is at hand.
    if (!left) {
      const again = await phone.open({ create: false });
      const chosen = way.call.startsWith("take ");
      if (s.key && local.text?.includes(s.key.keyId)) assert.equal(again.state === "open" && again.key.id, elsewhere && !chosen ? id.stray : s.key.keyId, line);
    }
  }
});

// MARK: Histories at random

test("the dice of the histories are sound: no seed falls into a cycle, nor two into the same one", () => {
  const seeds = Array.from({ length: 3000 }, (_, i) => (i + 1) * 7919);
  const start = (seed: number) => { const next = dice(seed); return Array.from({ length: 4 }, next).join(); };
  assert.equal(new Set(seeds.map(start)).size, seeds.length);
  const next = dice(7919);
  const many = Array.from({ length: 100_000 }, next);
  assert.ok(new Set(many).size > 99_990, "and one goes on without repeating itself");
  assert.ok(Math.abs(many.reduce((a, b) => a + b) / many.length - 0.5) < 0.01);
});

/**
 * Two or three phones, a cloud each or shared, power cuts, answers lost and requests that arrive late; and besides, by
 * `kind`, people who start over and go back, or a server that has a backup put in its place and then the right data again.
 * What must hold all along: a phone still has every key it was handed. And once everything settles: whoever was handed the
 * account's key has it, the key it has is one that somebody has, and a new phone with any cloud that open() called `kept`
 * or `added` opens it.
 */
async function history(seed: number, kind: "one key" | "start overs" | "backups"): Promise<string[]> {
  const rnd = dice(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const wrong: string[] = [];
  const w = world();
  const real = w.server.fetch;
  const late: (() => Promise<unknown>)[] = [];
  let trouble = 0.25;
  w.server.fetch = async (req) => {
    const r = rnd();
    if (r < trouble / 3) throw new TypeError("never got there");
    if (r < (2 * trouble) / 3) { await real(req); throw new TypeError("the answer was lost"); }
    if (r < trouble) { const copy = req.clone(); late.push(() => real(copy as Request)); throw new TypeError("timed out"); }
    return real(req);
  };
  const shared = memoryPersonal("shared");
  const phones = Array.from({ length: 2 + Math.floor(rnd() * 2) }, () => w.device({ personal: rnd() < 0.5 ? shared : memoryPersonal(), store: memoryDevice() }));
  const kept = (d: Device) => (d.local as Memory).text ?? "";
  const had = phones.map((): string[] => []);
  const handed = (at: number, r: Opened | null) => { if (r?.state === "open") had[at]!.push(b64url(r.key.bytes)); };
  const last = (at: number) => had[at]!.at(-1) ?? null;
  const anew = (d: Device) => w.device({ personal: d.personal, signedInAt: w.clock.now }).open({ create: false });

  /** The right data while a backup is in its place, and the clouds that opened the key with it. */
  let right: { record: KeyRecord; good: Device[]; rounds: number } | null = null;
  const old: KeyRecord[] = [];
  const swap = async () => {
    const now = await w.store.read(ANA);
    if (right && (right.rounds += 1) >= 3) {
      await restored(w, right.record);
      const quiet = trouble;
      trouble = 0;
      for (const d of right.good) if ((await anew(d)).state !== "open") wrong.push("a cloud that opened the key before the backup doesn't after it");
      [right, trouble] = [null, quiet];
    } else if (now && !right && old.length && rnd() < 0.4) {
      const inUse = now.record.keys.find((k) => k.endsAt === null)!.copies.filter((c) => c.endsAt === null);
      const good = phones.filter((d) => [...(d.personal as Cloud).entries.values()].some((e) => inUse.some((c) => c.id === e.split(".")[2])));
      right = { record: now.record, good, rounds: 0 };
      await restored(w, pick(old));
    } else if (now) old.push(now.record);
  };

  for (let i = 0; i < 8; i += 1) {
    for (let n = 1 + Math.floor(rnd() * 3); n > 0; n -= 1) {
      const at = Math.floor(rnd() * phones.length);
      const { personal, local } = phones[at]!;
      const d = w.device({ personal, store: local, signedInAt: w.clock.now, cut: rnd() < 0.3 ? { at: 1 + Math.floor(rnd() * 10), after: rnd() < 0.5 } : undefined });
      const what = pick(["open", "open", "open", "rotate", "rotate now", "code", ...(kind === "start overs" ? ["over", "back", "back"] : [])]);
      // An app that keeps backups of nothing but its server's data knows that the account has a key.
      const create = kind !== "backups" || !had.some((x) => x.length);
      try {
        let r: Opened | null = null;
        if (what === "open") r = await d.open({ create });
        else if (what === "rotate") await d.keys.rotate();
        else if (what === "rotate now") await d.keys.rotate({ now: true, withoutCode: true });
        else if (what === "over") r = await d.keys.startOver();
        else if (what === "back") { const s = await d.open(); const mine = s.older.find((k) => k.key); r = s.state === "locked" && mine ? await d.keys.takeBack(mine.key!) : s; }
        else await (await d.keys.newCode()).save();
        handed(at, r);
      } catch {
        // A cut, or a refusal: the app would try later.
      }
      for (const [p, x] of phones.entries()) if (had[p]!.some((key) => !kept(x).includes(key))) wrong.push(`${what}: a key that a phone was handed isn't on it any more`);
    }
    if (rnd() < 0.5) while (late.length) await late.splice(Math.floor(rnd() * late.length), 1)[0]!();
    if (kind === "backups") await swap();
    w.clock.now += pick([MINUTE, DAY, 8 * DAY]);
  }
  while (late.length) await late.shift()!();
  trouble = 0;
  const said: (string | null)[] = [];
  for (const [i, { personal, local }] of phones.entries()) {
    const d = w.device({ personal, store: local, signedInAt: w.clock.now });
    try {
      let r = await d.open({ create: kind !== "backups" });
      if (r.state === "later") r = await d.open({ create: kind !== "backups" });
      said.push(r.state === "open" && r.checked ? r.personal : null);
      const s = await w.server.status(ANA);
      if (r.state !== "open" && kept(d).includes(`"id":"${s.key?.keyId}"`)) wrong.push(`${r.state} on a phone that has the account's key`);
      else if (r.state !== "open" && kind !== "start overs" && last(i)) wrong.push(`a phone that was handed the key is ${r.state}`);
      handed(i, r);
    } catch (e) {
      said.push(null);
      wrong.push(`open() throws ${e instanceof KeysError ? e.reason : e}`);
    }
  }
  const s = await w.server.status(ANA);
  const keys = new Set(had.flat());
  if (kind !== "start overs" && keys.size > 1) wrong.push(`${keys.size} keys were handed out`);
  if (!s.key && keys.size) wrong.push("the account has no key");
  if (s.key) {
    const inHand = phones.some((p) => kept(p).includes(s.key!.keyId));
    const inClouds = phones.some((p) => [...(p.personal as Cloud).entries.values()].some((e) => s.key!.copies.some((c) => c.id === e.split(".")[2])));
    if (!inHand && !inClouds) wrong.push("the account's key is one nobody has: not a phone, not a cloud");
  }
  for (const [i, p] of phones.entries()) {
    if (said[i] !== "kept" && said[i] !== "added") continue;
    const next = await anew(p);
    if (next.state !== "open") wrong.push(`the cloud was said to be ${said[i]}, and a new phone is ${next.state}`);
    else if (b64url(next.key.bytes) !== last(i)) wrong.push("a new phone opens another key");
  }
  return wrong;
}

/**
 * The same, for what the app is told, taken at its word: people go on using it as its README says while the server has a
 * backup in its place, and then the right data. A code that a phone says there is opens the key, a sign-out that says it is
 * done leaves a way back, and the key in use never becomes an earlier one with nothing said.
 */
async function promises(seed: number): Promise<string[]> {
  const rnd = dice(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const wrong: string[] = [];
  const many = { max: 1e9, windowMs: 3_600_000 };
  const w = world({ limits: { releases: many, misses: many, changes: many } });
  const real = w.server.fetch;
  const late: (() => Promise<unknown>)[] = [];
  let trouble = 0.12;
  w.server.fetch = async (req) => {
    const r = rnd();
    if (r < trouble / 3) throw new TypeError("never got there");
    if (r < (2 * trouble) / 3) { await real(req); throw new TypeError("the answer was lost"); }
    if (r < trouble) { const copy = req.clone(); late.push(() => real(copy as Request)); throw new TypeError("timed out"); }
    return real(req);
  };
  const shared = memoryPersonal();
  const phones = [0, 1].map(() => ({ personal: pick([shared, memoryPersonal(), null]), store: memoryDevice() }));
  const theCode = async () => (await w.store.read(ANA))?.record.keys.find((k) => k.endsAt === null)?.code?.id;
  // The paper the person keeps: the last code a phone said it saved, and of which key. Who has heard of it, and who failed to save another since.
  let paper: { code: string; id: string; of: string } | null = null;
  let [heard, failed] = [new Set<number>(), new Set<number>()];
  let started = false;
  const old: KeyRecord[] = [];
  let right: KeyRecord | null = null;
  for (let step = 0; step < 10; step += 1) {
    const i = Math.floor(rnd() * 2);
    const cut = rnd() < 0.1 ? { at: 1 + Math.floor(rnd() * 10), after: rnd() < 0.5 } : undefined;
    const d = w.device({ ...phones[i]!, signedInAt: w.clock.now, cut });
    const what = pick(["open", "open", "open", "code", "code", "rotate", "rotate now", ...(rnd() < 0.3 ? ["over", "back"] : [])]);
    let saving = false;
    try {
      if (what === "rotate") await d.keys.rotate();
      else if (what === "rotate now") await d.keys.rotate({ now: true, withoutCode: true });
      else if (what === "over") { [started, paper] = [true, null]; await d.keys.startOver(); }
      else {
        const r = await d.open({ create: step < 2 });
        const mine = r.older.find((k) => k.key);
        if (what === "back" && mine) { [started, paper] = [true, null]; await d.keys.takeBack(mine.key!); }
        // As the README's sample does: a code is offered when there is none.
        if (what === "code" && r.state === "open" && (r.code === false || rnd() < 0.3)) {
          const c = await d.keys.newCode();
          saving = true;
          await c.save();
          [paper, heard, failed] = [{ code: c.code, id: (await theCode())!, of: root(r) }, new Set([i]), new Set()];
        } else if (r.state === "open" && r.checked && paper && paper.id === (await theCode())) heard.add(i);
      }
    } catch {
      // The app says that it couldn't, and the person keeps the paper they had; or the phone died, and nobody said anything.
      if (saving && cut && d.count >= cut.at) paper = null;
      else if (saving) failed.add(i);
    }
    while (late.length && rnd() < 0.7) await late.shift()!();
    const now = await w.store.read(ANA);
    if (now && right && rnd() < 0.5) { await restored(w, right); right = null; }
    else if (now && !right && old.length && rnd() < 0.2) { right = now.record; await restored(w, pick(old)); }
    else if (now && !right) old.push(now.record);
    w.clock.now += pick([MINUTE, DAY, 3 * DAY]);
  }
  while (late.length) await late.shift()!();
  trouble = 0;
  const now = () => ({ signedInAt: w.clock.now });
  const opens = (key: string, ways: Promise<Opened>) => ways.then((x) => x.state === "open" && root(x) === key, () => false);
  /** The person's paper is of that key, the last code this phone knows of, and nobody else failed to save another since. */
  const knows = (key: string, i: number) => paper?.of === key && heard.has(i) && [...failed].every((j) => j === i);
  /** Whether a new phone has that key, by this one's cloud or by the paper; null when this one can't know of the last. */
  const again = async (key: string, i: number) =>
    (await opens(key, w.device({ personal: phones[i]!.personal, ...now() }).open({ create: false }))) || (knows(key, i) ? opens(key, w.device({ personal: null, ...now() }).keys.restore(paper!.code)) : null);
  // The first phone signs out: now and then while the backup is still there, and then the right data comes back.
  const signsOut = async (knowing = false) => {
    const d = w.device({ ...phones[0]!, ...now() });
    const r = await d.open({ create: false });
    // A backup of the very last thing it saw is, for all it can tell, the server it knew.
    if (knowing && !phones[0]!.store.text?.includes('"away"')) return null;
    return r.state === "open" && (await d.keys.forget()).done ? root(r) : null;
  };
  const early = right && rnd() < 0.5 ? await signsOut(true) : null;
  if (right) await restored(w, right);
  if (early && (await again(early, 0)) === false) wrong.push("a sign-out on the wrong server said it was done, and nothing brings the key back");
  if (early) heard.delete(0); // It starts as a new phone from here.
  for (const [i, p] of phones.entries()) {
    const d = w.device({ ...p, ...now() });
    const using = p.store.text ? (JSON.parse(p.store.text) as { current: string | null }).current : null;
    let r = await d.open({ create: false });
    if (r.state === "later") r = await d.open({ create: false });
    if (using && !started && !(r.state === "open" && r.key.id === using)) wrong.push(`the key in use became an earlier one, and phone ${i} says ${r.state}`);
    if (r.state !== "open") continue;
    const key = root(r);
    if (r.code === true && knows(key, i) && !(await opens(key, w.device({ personal: null, ...now() }).keys.restore(paper!.code)))) wrong.push(`phone ${i} says that there is a code, and the person's opens nothing`);
    if (r.checked && r.problem === null && (r.personal === "kept" || r.personal === "added") && !(await opens(key, w.device({ personal: p.personal, ...now() }).open({ create: false })))) wrong.push(`the cloud is ${r.personal}, and a new phone doesn't open it`);
  }
  const late0 = await signsOut();
  if (late0 && (await again(late0, 0)) === false) wrong.push("a sign-out says it is done, and nothing brings the key back");
  return wrong;
}

/**
 * The same again, while the server has no data at all, or a backup's, or what was left there the last time; and new phones are
 * set up then, which make a key, or hear of one that another made. Once the right data is back every phone uses the
 * account's key, or asks for it, and says each key it was handed: but one where the person chose another, or that never knew
 * the right data, which stays with its own and says which is the account's.
 */
async function hours(seed: number): Promise<string[]> {
  const rnd = dice(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const wrong: string[] = [];
  const many = { max: 1e9, windowMs: 3_600_000 };
  const w = world({ limits: { releases: many, misses: many, changes: many } });
  const real = w.server.fetch;
  let trouble = 0.1;
  w.server.fetch = async (req) => {
    const r = rnd();
    if (r < trouble / 2) throw new TypeError("never got there");
    if (r < trouble) { await real(req); throw new TypeError("the answer was lost"); }
    return real(req);
  };
  const shared = memoryPersonal();
  const phones: { personal: Cloud | null; store: Memory; had: Set<string>; excused: boolean }[] = [];
  const setUp = () => { const p = { personal: pick([shared, shared, memoryPersonal(), null]), store: memoryDevice(), had: new Set<string>(), excused: false }; phones.push(p); return p; };
  setUp();
  const papers: string[] = [];
  const old: KeyRecord[] = [];
  let [right, other]: (KeyRecord | null)[] = [null, null];
  for (let step = 0; step < 12; step += 1) {
    const p = step && phones.length < 4 && rnd() < 0.25 ? setUp() : pick(phones);
    const d = w.device({ ...p, signedInAt: w.clock.now });
    const what = step ? pick(["open", "open", "open", "code", "rotate", "over", "back", "forget"]) : "open";
    const handed = (r: Opened | null) => {
      if (r?.state !== "open") return;
      if (!p.had.size) p.excused ||= right !== null;
      p.had.add(r.key.id);
    };
    try {
      let r: Opened | null = null;
      if (what === "rotate") await d.keys.rotate();
      else if (what === "over" && rnd() < 0.3) { p.excused = true; r = await d.keys.startOver(); }
      else {
        // Where the server has nothing, the app's own data isn't there either: it says that the account has no key.
        r = await d.open({ create: (await w.store.read(ANA)) === null });
        handed(r);
        const mine = r.older.find((k) => k.key);
        if (what === "forget" && r.state === "open" && (await d.keys.forget()).done) { [r, p.had, p.excused] = [null, new Set(), false]; }
        else if (what === "back" && mine && rnd() < 0.3) { p.excused = true; r = await d.keys.takeBack(mine.key!); }
        else if (what === "code" && r.state === "open" && r.code === false) { const c = await d.keys.newCode(); await c.save(); papers.push(c.code); }
        else if (r.state === "locked" && r.code) for (const code of papers) r = await d.keys.restore(code).catch(() => r);
      }
      handed(r);
    } catch (e) {
      if (!(e instanceof KeysError)) throw e;
    }
    for (const q of phones) for (const id of q.had) if (!q.store.text?.includes(`"id":"${id}"`)) wrong.push(`${what}: a key that a phone was handed isn't on it any more`);
    const now = (await w.store.read(ANA))?.record ?? null;
    if (right && rnd() < 0.4) { [other, right] = [now, (await restored(w, right), null)]; }
    else if (!right && now) {
      old.push(now);
      if (rnd() < 0.3) {
        right = now;
        const to = pick([null, null, pick(old), other]);
        await restored(w, to);
        // A backup of the very last thing it saw is, for all a phone can tell, the server it knew.
        for (const q of phones) if (to?.marks.some((m) => q.store.text?.includes(`"seen":{"change":${to.marks.indexOf(m) + 1},"mark":"${m}"`))) q.excused = true;
      }
    }
    w.clock.now += pick([MINUTE, 60 * MINUTE, DAY]);
  }
  trouble = 0;
  if (right) await restored(w, right);
  const its = (await w.server.status(ANA)).key?.keyId;
  for (const p of its ? phones : []) {
    const d = w.device({ ...p, signedInAt: w.clock.now });
    let r = await d.open({ create: false });
    if (r.state === "later") r = await d.open({ create: false });
    if (r.state !== "open" && p.store.text?.includes(`"id":"${its}"`)) wrong.push(`${r.state} on a phone that has the account's key`);
    const said = [...(r.state === "open" ? [r.key.id] : []), ...r.older.map((k) => k.id)];
    if ([...p.had].some((id) => !said.includes(id))) wrong.push("a key that a phone was handed isn't said");
    if (r.state !== "open") continue;
    if (r.key.id === its ? !r.checked : r.checked || r.problem !== "behind" || r.older[0]?.id !== its) wrong.push("it doesn't say which key is the account's");
    if (r.key.id !== its && !p.excused) wrong.push("a phone stays with a key that the account's own server never heard of");
  }
  return wrong;
}

/** How many of each kind: `HISTORIES=5000 node --test test/ways-back.test.ts` for a night of them. */
const HISTORIES = Number(process.env.HISTORIES ?? 150);

test("histories at random, with cuts, answers lost, requests that arrive late and servers that go back: nobody loses the key", async () => {
  for (const kind of ["one key", "start overs", "backups"] as const) {
    for (let seed = 1; seed <= HISTORIES; seed += 1) assert.deepEqual(await history(seed * 7919, kind), [], `${kind}, seed ${seed * 7919}`);
  }
});

test("histories at random over a server that has a backup in its place for a while: what the app is told is so", async () => {
  for (let seed = 1; seed <= HISTORIES * 2; seed += 1) assert.deepEqual(await promises(seed * 7919), [], `seed ${seed * 7919}`);
});

test("histories at random while the server has no data, or not its own, and phones are set up then: with the right data back, each is on the account's key", async () => {
  for (let seed = 1; seed <= HISTORIES * 2; seed += 1) assert.deepEqual(await hours(seed * 7919), [], `seed ${seed * 7919}`);
});
