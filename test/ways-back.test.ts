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
import { keyId, newId, newKey } from "../src/format.ts";
import { createKeyServer, type KeyRecord, type KeyStore } from "../src/index.ts";
import { ANA, bearer, DAY, hex, MINUTE, olderHere, opened, root, T0, world, type Device } from "./helpers.ts";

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
  const now = (await w.store.read(ANA))!;
  assert.ok(record ? await w.store.write(ANA, record, now.rev) : await w.store.remove(ANA, now.rev));
};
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
  assert.deepEqual([after.problem, after.code], [null, true]);
  assert.equal(opened(await tablet.open()).code, true);
  assert.equal(root(await w.device({ personal: null }).keys.restore(three.code)), first);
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
  assert.deepEqual([back.key.id, back.checked, back.problem, back.personal], [second.key.id, true, null, "kept"]);
  assert.equal(await newPhone(w, phone), root(second));
  assert.deepEqual((await w.server.status(ANA)).givenUp.map((k) => k.keyId), [first.key.id]);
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

test("erase() is for an account that was deleted: while the server has its key, it says no", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.open());
  assert.equal(await reasonOf(phone.keys.erase()), "not_deleted");
  assert.equal(root(await phone.open()), first);
  const real = w.server.fetch;
  w.server.fetch = async () => { throw new TypeError("no network"); };
  assert.equal(await reasonOf(phone.keys.erase()), "offline", "nor when it can't be asked");
  w.server.fetch = real;
  await w.server.deleteUser(ANA);
  // The session goes with the account in most sign-ins: nobody's session is what a deletion looks like.
  const session = { ...phone.session };
  phone.session.userId = "";
  await phone.keys.erase();
  assert.deepEqual([(phone.local as Memory).text, (phone.personal as Cloud).entries.size], [null, 0]);
  const again = w.device({ personal: memoryPersonal(), store: memoryDevice() });
  again.session.signedInAt = session.signedInAt;
  await again.keys.erase();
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
    (d) => d.keys.erase(),
    async (_w, d) => {
      await d.keys.erase();
      assert.deepEqual([(d.local as Memory).text, (d.personal as Cloud).entries.size], [null, 0]);
    },
  ));
});

// MARK: Every way a phone may find things

test("whatever a phone has, its app brings, the server says and the cloud holds: the account's key at hand is used, and none is dropped or left unsaid", async () => {
  const foreign = world().device();
  await foreign.open();
  const damaged = memoryPersonal();
  for (const [name, text] of (foreign.personal as Cloud).entries) damaged.entries.set(name, text.slice(0, -9));
  let ways = 0;
  for (const account of ["none", "one", "one, and another given up"]) {
    for (const cloud of ["none", "empty", "its", "the given up's", "both", "foreign", "damaged", "refused"]) {
      for (const has of ["", "own", "given", "stray", "own stray", "given stray", "own given", "own given stray"]) {
        for (const current of ["", ...has.split(" ").filter(Boolean)]) {
          for (const brings of ["", "own", "given", "stray", "new"]) {
            const named = `${has} ${brings} ${cloud === "its" || cloud === "both" ? "own" : ""} ${cloud === "the given up's" || cloud === "both" ? "given" : ""}`;
            if ((account === "none" && named.includes("own")) || (account !== "one, and another given up" && named.includes("given"))) continue;
            // Only an account with no key has one to make, and only a half asks for a recent sign-in.
            for (const create of account === "none" ? [true, false] : [true]) {
              for (const fresh of ["its", "the given up's", "both"].includes(cloud) ? [true, false] : [true]) {
                // The account as another phone made it, and what this one has of it.
                const w = world();
                const other = w.device();
                const key: Record<string, Uint8Array> = { stray: newKey(), new: newKey() };
                if (account !== "none") key.own = opened(await other.open()).key.bytes;
                if (account === "one, and another given up") [key.given, key.own] = [key.own!, opened(await other.keys.startOver()).key.bytes];
                const id = Object.fromEntries(await Promise.all(Object.entries(key).map(async ([name, bytes]) => [name, await keyId(new Uint8Array(bytes), ANA)]))) as Record<string, string>;
                const names = has.split(" ").filter(Boolean);
                const local = memoryDevice(has ? JSON.stringify({ v: 1, current: id[current] ?? null, keys: names.map((n) => ({ id: id[n], root: b64url(new Uint8Array(key[n]!)) })), making: null, seen: null }) : null);
                const personal = cloud === "foreign" ? foreign.personal as Cloud : cloud === "damaged" ? damaged : memoryPersonal();
                for (const [name, text] of (other.personal as Cloud).entries) {
                  if (cloud === "both" || (cloud === "its" && text.includes(id.own!)) || (cloud === "the given up's" && text.includes(id.given!))) personal.entries.set(name, text);
                }
                w.clock.now += 11 * MINUTE;
                const phone = w.device({
                  store: local, signedInAt: fresh ? w.clock.now : T0 - DAY,
                  personal: cloud === "none" ? null : cloud === "refused" ? { ...personal, list: () => Promise.reject(new Error("no")) } : personal,
                });
                const adopt = brings ? { adopt: key[brings]! } : {};
                const way = `account ${account}; cloud ${cloud}; has ${has || "nothing"}, uses ${current || "none"}; brings ${brings || "nothing"}; create ${create}; ${fresh ? "just signed in" : "an old session"}`;
                const r = await phone.open({ create, ...adopt });
                const s = await w.server.status(ANA);
                const atHand = [...names, ...(brings ? [brings] : [])];
                const kept = (local.text ?? "") + (r.state === "sign-in" ? id[brings] : "");
                const said = [...r.older.map((k) => k.id), r.state === "open" ? r.key.id : "", r.state === "sign-in" ? id[brings] : ""];
                for (const n of atHand) assert.ok(kept.includes(id[n]!) && said.includes(id[n]!), `${way}: ${n} is dropped, or not said`);
                if (r.state !== "sign-in") for (const k of s.givenUp) assert.ok(said.includes(k.keyId), `${way}: nobody hears of the one given up`);
                if (atHand.includes("own")) assert.equal(r.state === "open" && r.key.id, id.own, `${way}: ${r.state}`);
                if (account !== "none") assert.equal(s.key!.keyId, id.own, `${way}: another key in its place`);
                else if (!create && !brings && !current) assert.equal(s.key, null, `${way}: a key was made`);
                // And the next start says the same.
                const next = await phone.open({ create, ...adopt });
                assert.deepEqual([next.state, next.state === "open" && next.key.id], [r.state, r.state === "open" && r.key.id], way);
                ways += 1;
              }
            }
          }
        }
      }
    }
  }
  assert.ok(ways > 1000, String(ways));
});

// MARK: Histories at random

/**
 * Two or three phones, a cloud each or shared, power cuts, answers lost and requests that arrive late; and besides, by
 * `kind`, people who start over and go back, or a server that has a backup put in its place and then the right data again.
 * What must hold all along: a phone still has every key it was handed. And once everything settles: whoever was handed the
 * account's key has it, the key it has is one that somebody has, and a new phone with any cloud that open() called `kept`
 * or `added` opens it.
 */
async function history(seed: number, kind: "one key" | "start overs" | "backups"): Promise<string[]> {
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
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
    // What goes at once goes for good, whatever server it gets to: a rotation still on its way arrives before the change.
    while (late.length) await late.shift()!();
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
      const what = pick(["open", "open", "open", "rotate", ...(right ? [] : ["rotate now"]), "code", ...(kind === "start overs" ? ["over", "back", "back"] : [])]);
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

/** How many of each kind: `HISTORIES=5000 node --test test/ways-back.test.ts` for a night of them. */
const HISTORIES = Number(process.env.HISTORIES ?? 150);

test("histories at random, with cuts, answers lost, requests that arrive late and servers that go back: nobody loses the key", async () => {
  for (const kind of ["one key", "start overs", "backups"] as const) {
    for (let seed = 1; seed <= HISTORIES; seed += 1) assert.deepEqual(await history(seed * 7919, kind), [], `${kind}, seed ${seed * 7919}`);
  }
});
