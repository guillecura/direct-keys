import { test } from "node:test";
import assert from "node:assert/strict";
import { accountTag, newKey } from "../src/format.ts";
import { KeysError, memoryDevice, memoryPersonal, PersonalStoreError, type PersonalStore } from "../src/client.ts";
import { ANA, DAY, LEO, MINUTE, opened, root, T0, world, type Device } from "./helpers.ts";

const reasonOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (e) {
    if (e instanceof KeysError) return e.reason;
    throw e;
  }
  return "nothing thrown";
};

/** The one thing everything else is for: a new phone, with the person's cloud and a fresh sign-in, has the same key. */
async function newPhone(w: ReturnType<typeof world>, from: Device): Promise<string> {
  const phone = w.device({ userId: from.session.userId, personal: from.personal });
  const r = opened(await phone.keys.open());
  assert.equal(r.how, "restored");
  return root(r);
}

test("a first phone makes the key, keeps it, and a new one has it by itself: nothing asked", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.keys.open());
  assert.deepEqual([first.how, first.checked, first.personal, first.code, first.older], ["created", true, "kept", false, []]);
  assert.equal(first.key.bytes.length, 32);
  // Two uses, two keys; the same on every device.
  const [documents, notes] = [await first.key.derive("documents"), await first.key.derive("notes")];
  assert.notDeepEqual(documents, notes);

  const next = opened(await w.device({ personal: phone.personal }).keys.open());
  assert.deepEqual([next.how, next.key.id, next.personal], ["restored", first.key.id, "kept"]);
  assert.deepEqual(await next.key.derive("documents"), documents);
  assert.deepEqual(w.events.map((e) => e.type), ["created", "released"]);
  // The next start: the key is here, one read of the status, nothing written and nothing released.
  const before = w.requests.length;
  assert.equal(opened(await phone.restarted().keys.open()).how, "here");
  assert.deepEqual(w.requests.slice(before).map((r) => `${r.method} ${r.path}`), ["GET "]);
});

test("what the server is sent, all of it, opens nothing: not half A, not the root key, not the code", async () => {
  const w = world();
  const phone = w.device();
  const r = opened(await phone.keys.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  await phone.keys.rotate();
  opened(await w.device({ personal: phone.personal }).keys.open());
  opened(await w.device({ personal: null }).keys.restore(draft.code));
  const wire = w.requests.map((x) => x.body).join("\n");
  const halves = [...(phone.personal as ReturnType<typeof memoryPersonal>).entries.values()].map((e) => e.split(".")[5]!);
  assert.equal(halves.length, 2);
  for (const secret of [...halves, Buffer.from(r.key.bytes).toString("base64url"), draft.code, draft.code.replaceAll("-", ""), draft.code.replaceAll("-", "").slice(0, 26)]) {
    assert.ok(!wire.includes(secret));
  }
  // Nor does the cloud: an entry's name and text say nothing of whose it is, and hold no half B.
  const cloud = JSON.stringify([...(phone.personal as ReturnType<typeof memoryPersonal>).entries]);
  const kept = (await w.store.read(ANA))!.record.keys[0]!;
  for (const x of [ANA, ...kept.copies.flatMap((c) => [c.half, c.sealed])]) assert.ok(!cloud.includes(x));
});

test("the person's cloud without a recent sign-in: sign in, and the same call opens it", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.keys.open());
  const next = w.device({ personal: phone.personal, signedInAt: T0 - DAY });
  assert.deepEqual(await next.keys.open(), { state: "sign-in", older: [] });
  assert.equal(next.local instanceof Object && (next.local as ReturnType<typeof memoryDevice>).text, null, "nothing was kept");
  next.signIn();
  assert.equal(root(await next.keys.open()), first);
});

test("the recovery code opens it with the cloud gone, on a phone of another make, and only the last code does", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.keys.open());
  const draft = await phone.keys.newCode();
  assert.match(draft.code, /^([0-9A-HJKMNP-TV-Z]{5}-){5}[0-9A-HJKMNP-TV-Z]{5}$/);
  const other = w.device({ personal: memoryPersonal("huawei-drive") });
  assert.equal(await reasonOf(other.keys.restore(draft.code)), "no_code", "shown isn't saved: nothing changes until the person has it");
  await draft.save();
  assert.deepEqual(await other.keys.open(), { state: "locked", why: "no-half", code: true, older: [] });
  const r = opened(await other.keys.restore(` ${draft.code.toLowerCase().replaceAll("-", " ")} `));
  assert.deepEqual([r.how, root(r), r.personal, r.code], ["code", first, "added", true]);
  // And the new phone's own cloud has a copy from then on.
  assert.equal(await newPhone(w, other), first);
  assert.deepEqual((await phone.keys.status()).key!.copies.map((c) => c.place), ["memory", "huawei-drive"]);

  const second = await phone.keys.newCode();
  await second.save();
  const last = w.device({ personal: null });
  assert.equal(await reasonOf(last.keys.restore(draft.code)), "code_wrong", "the one before stopped working");
  const before = w.requests.length;
  assert.equal(await reasonOf(last.keys.restore(second.code.slice(0, 20))), "code_incomplete");
  assert.equal(await reasonOf(last.keys.restore(second.code.replace(/^./, (c) => (c === "7" ? "8" : "7")))), "code_typo");
  assert.equal(await reasonOf(last.keys.restore(second.code.replace(/^./, "U"))), "code_symbol");
  assert.equal(w.requests.length, before, "a typo is told on the phone: nobody is asked");
  const web = opened(await last.keys.restore(second.code));
  assert.deepEqual([root(web), web.personal], [first, "none"]);
});

test("the cloud cleared while a phone still has the key: another half goes in, the one that may be the only one is left", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  const first = root(await phone.keys.open());
  cloud.entries.clear();
  assert.deepEqual((await w.device({ personal: cloud }).keys.open()).state, "locked");
  const r = opened(await phone.restarted().keys.open());
  assert.deepEqual([r.how, r.personal], ["here", "added"]);
  assert.equal(await newPhone(w, phone), first);
  // The first copy stays on the server: its half may be in another cloud, or come back with an old backup.
  assert.equal((await phone.keys.status()).key!.copies.filter((c) => c.endsAt === null).length, 2);
});

test("a half of another cloud account, or of an old copy: told apart, left alone, and the right one beside it", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  const first = root(await phone.keys.open());
  // The same person's id on another server, or a table that was lost: a half that is well made and opens nothing here.
  const elsewhere = world();
  const stranger = memoryPersonal();
  await elsewhere.device({ personal: stranger }).keys.open();
  const odd = [...stranger.entries][0]!;
  const next = w.device({ personal: stranger });
  assert.deepEqual(await next.keys.open(), { state: "locked", why: "other-half", code: false, older: [] });
  assert.deepEqual([...stranger.entries], [odd], "a phone that can't open the key touches nothing");
  // A phone that has the key uses that cloud: it puts its own half beside the other, never over it.
  const moved = w.device({ personal: stranger, store: phone.local });
  assert.equal(opened(await moved.keys.open()).personal, "added");
  assert.equal(stranger.entries.get(odd[0]), odd[1]);
  assert.equal(await newPhone(w, moved), first);
  assert.equal(await newPhone(w, phone), first, "and the first cloud still opens it");
});

test("a half cut short or altered is said to be damaged, and never written over", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  const first = root(await phone.keys.open());
  const [name, text] = [...cloud.entries][0]!;
  for (const damaged of [text.slice(0, 40), text.replace(/.$/, (c) => (c === "A" ? "B" : "A")), "", "not a half"]) {
    cloud.entries.set(name, damaged);
    const r = await w.device({ personal: cloud }).keys.open();
    assert.deepEqual([r.state, "why" in r && r.why], ["locked", "damaged-half"], damaged);
    assert.equal(cloud.entries.get(name), damaged);
  }
  assert.equal(opened(await phone.keys.open()).personal, "added");
  assert.equal(cloud.entries.get(name), "not a half");
  assert.equal(await newPhone(w, phone), first);
});

test("rotating changes the halves and not the key; the old pair waits a month, or goes now", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  const first = root(await phone.keys.open());
  const before = new Map(cloud.entries);
  await phone.keys.rotate();
  assert.equal(root(await phone.keys.open()), first);
  const status = await phone.keys.status();
  assert.deepEqual(status.key!.copies.map((c) => c.endsAt), [T0 + 30 * DAY, null]);
  // The new half didn't reach the other phone's cloud yet: the old one opens it all the same.
  const lagging = memoryPersonal();
  for (const [k, v] of before) lagging.entries.set(k, v);
  assert.equal(root(await w.device({ personal: lagging }).keys.open()), first);

  await phone.keys.rotate({ now: true });
  assert.equal(cloud.entries.size, 1, "the halves of what was destroyed go too");
  // Somebody who copied the old half: it opens nothing any more, with any session.
  const thief = w.device({ personal: lagging, store: memoryDevice() });
  lagging.entries.forEach((_, k) => { if (!before.has(k)) lagging.entries.delete(k); });
  const r = await thief.keys.open();
  assert.deepEqual([r.state, "why" in r && r.why], ["locked", "other-half"]);
  assert.equal(await newPhone(w, phone), first);
});

test("rotating everywhere, now: only this cloud and the code are left, and the other phones put their own copy again", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.keys.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  const tablet = w.device({ personal: memoryPersonal("block-store") });
  await tablet.keys.restore(draft.code);
  await phone.keys.rotate({ everywhere: true, now: true });
  assert.equal((await phone.keys.status()).key!.copies.length, 1);
  assert.equal((await w.device({ personal: tablet.personal }).keys.open()).state, "locked");
  assert.equal(opened(await tablet.keys.open()).personal, "added");
  assert.equal(await newPhone(w, tablet), first);
  assert.equal(root(await w.device({ personal: null }).keys.restore(draft.code)), first);
});

test("two phones starting at once make one key, whichever gets there first", async () => {
  for (let i = 0; i < 8; i += 1) {
    const w = world();
    const cloud = memoryPersonal();
    const [a, b] = [w.device({ personal: cloud }), w.device({ personal: cloud })];
    const [x, y] = await Promise.all([a.keys.open(), b.keys.open()]);
    // The one that lost finds the winner's half in the cloud they share.
    assert.equal(root(x), root(y));
    assert.deepEqual([opened(x).how, opened(y).how].sort(), ["created", "restored"]);
    assert.equal(w.events.filter((e) => e.type === "created").length, 1);
    assert.equal(cloud.entries.size, 1, "and took its own half back out");
  }
  // With a cloud each, the second one is locked out until it is given a way: never a second key.
  const w = world();
  const [a, b] = [w.device(), w.device()];
  const states = (await Promise.all([a.keys.open(), b.keys.open()])).map((r) => r.state);
  assert.deepEqual(states.sort(), ["locked", "open"]);
  assert.equal((await w.server.status(ANA)).givenUp.length, 0);
});

test("two phones rotating at once: both finish, and both clouds open the key", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.keys.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  const tablet = w.device();
  await tablet.keys.restore(draft.code);
  await Promise.all([phone.keys.rotate(), tablet.keys.rotate(), phone.keys.newCode().then((c) => c.save()), tablet.keys.rotate({ now: true })]);
  assert.equal(await newPhone(w, phone), first);
  assert.equal(await newPhone(w, tablet), first);
  assert.equal((await phone.keys.status()).key!.version, 3 + 4);
});

test("the server can't be read: the key in hand is used, and without one nothing is made", async () => {
  for (const answer of [
    () => { throw new TypeError("fetch failed"); },
    () => new Response("<html>Sign in to the hotel's wifi</html>", { status: 200 }),
    () => new Response("bad gateway", { status: 502 }),
    () => Response.json({ message: "no such function" }, { status: 404 }),
    () => Response.json({ userId: ANA, now: T0, key: undefined, givenUp: [] }),
    () => Response.json({}),
  ]) {
    const w = world();
    const phone = w.device();
    const first = root(await phone.keys.open());
    const real = w.server.fetch;
    w.server.fetch = async () => answer();
    const r = opened(await phone.keys.open());
    assert.deepEqual([root(r), r.how, r.checked, r.code], [first, "here", false, null]);
    const next = w.device({ personal: phone.personal });
    const state = await next.keys.open();
    assert.equal(state.state, "later", "never taken for an account with no key");
    assert.equal((phone.personal as ReturnType<typeof memoryPersonal>).entries.size, 1);
    w.server.fetch = real;
    assert.equal(root(await next.keys.open()), first);
  }
});

test("a session of another person, or the same id written another way, stops before anything is sealed", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  // Swift's UUIDs are in upper case: sealed with that, no other phone would open it.
  phone.session.userId = ANA.toUpperCase();
  assert.equal(await reasonOf(phone.keys.open()), "other_user");
  phone.session.userId = LEO;
  assert.equal(await reasonOf(phone.keys.open()), "other_user");
  phone.session.userId = "";
  assert.equal(await reasonOf(phone.keys.open()), "unauthorized");
  assert.equal(cloud.entries.size, 0);
  assert.equal(w.events.length, 0);
});

test("two people on one phone, and one person on two servers, never cross", async () => {
  const [w, staging] = [world(), world()];
  const cloud = memoryPersonal();
  const [ana, leo] = [w.device({ personal: cloud }), w.device({ personal: cloud, userId: LEO })];
  const [a, l] = [root(await ana.keys.open()), root(await leo.keys.open())];
  assert.notEqual(a, l);
  const test = staging.device({ personal: cloud, namespace: "staging" });
  assert.notEqual(root(await test.keys.open()), a);
  assert.equal(await newPhone(w, ana), a);
  assert.equal(await newPhone(w, leo), l);
  const names = await Promise.all([accountTag("default", ANA), accountTag("default", LEO), accountTag("staging", ANA)]);
  assert.deepEqual([...cloud.entries.keys()].map((k) => k.split("/")[0]).sort(), names.sort());
});

test("another server's halves under the same name, without a namespace: weeks later, and through any rotation, they are still there", async () => {
  // A test build on a copy of the real people: the mistake a namespace is for, and it costs nobody their key.
  const [real, copy] = [world(), world()];
  const cloud = memoryPersonal();
  const phone = real.device({ personal: cloud });
  const key = root(await phone.keys.open());
  const [name, half] = [...cloud.entries][0]!;
  const tester = copy.device({ personal: cloud });
  await tester.keys.open();
  copy.clock.now += 60 * DAY;
  tester.signIn();
  await tester.keys.rotate({ everywhere: true, now: true });
  await tester.keys.startOver();
  assert.equal(opened(await tester.keys.open()).personal, "kept");
  assert.equal(cloud.entries.get(name), half);
  assert.equal(await newPhone(real, phone), key);
});

test("an app that has its own 32-byte key brings it: the first phone puts it there, the others find it is theirs already", async () => {
  const w = world();
  const legacy = newKey();
  const phone = w.device({ signedInAt: T0 - 90 * DAY });
  const r = opened(await phone.keys.open({ adopt: legacy }));
  assert.deepEqual([r.how, Buffer.from(r.key.bytes)], ["adopted", Buffer.from(legacy)]);
  // A second phone with the same key and an old session: nothing to release, nobody to ask to sign in.
  const tablet = w.device({ signedInAt: T0 - 90 * DAY });
  const s = opened(await tablet.keys.open({ adopt: legacy }));
  assert.deepEqual([s.how, s.key.id, s.personal], ["adopted", r.key.id, "added"]);
  assert.ok(!w.events.some((e) => e.type === "released"));
  assert.equal(await newPhone(w, tablet), root(r));
  // And one that brings another key, an old one: it isn't the account's, and doesn't become it.
  const old = w.device({ personal: phone.personal });
  assert.equal(root(await old.keys.open({ adopt: newKey() })), root(r));
  // Told that the account has data already, a phone with nothing makes nothing.
  assert.deepEqual(await w.device({ userId: LEO }).keys.open({ create: false }), { state: "empty" });
  assert.equal((await w.server.status(LEO)).key, null);
});

test("a key somebody planted with the person's session, before they had one: the app's own takes its place", async () => {
  const w = world();
  const thief = w.device();
  const planted = opened(await thief.keys.open());
  const legacy = newKey();
  const phone = w.device();
  assert.equal((await phone.keys.open({ adopt: legacy })).state, "locked");
  const r = opened(await phone.keys.startOver({ bytes: legacy }));
  assert.deepEqual([r.how, Buffer.from(r.key.bytes)], ["adopted", Buffer.from(legacy)]);
  assert.notEqual(r.key.id, planted.key.id);
  assert.equal(await newPhone(w, phone), root(r));
  assert.equal((await thief.keys.open()).state, "locked");
});

test("the server lost its table: a phone with the key puts it back under its own id, and with new halves", async () => {
  const [w, empty] = [world(), world()];
  const phone = w.device();
  const first = opened(await phone.keys.open());
  const back = empty.device({ personal: phone.personal, store: phone.local });
  const r = opened(await back.keys.open());
  assert.deepEqual([r.how, r.key.id, root(r)], ["here", first.key.id, root(first)]);
  assert.equal(await newPhone(empty, back), root(first));
  assert.equal((phone.personal as ReturnType<typeof memoryPersonal>).entries.size, 2, "the half from before is left for a week");
  empty.clock.now += 8 * DAY;
  opened(await back.keys.open());
  assert.equal((phone.personal as ReturnType<typeof memoryPersonal>).entries.size, 1);
});

test("starting over: a new key, the earlier one kept where it was, and a way back to it for a month", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.keys.open());
  // A new phone whose cloud didn't bring the half yet, and an impatient person.
  const cloud = memoryPersonal();
  const next = w.device({ personal: cloud, signedInAt: T0 - DAY });
  assert.equal((await next.keys.open()).state, "locked");
  assert.equal((await next.keys.startOver()).state, "sign-in");
  assert.equal((await w.server.status(ANA)).key!.keyId, first.key.id);
  assert.equal(cloud.entries.size, 0);
  next.signIn();
  const second = opened(await next.keys.startOver());
  assert.equal(second.how, "created");
  assert.notEqual(second.key.id, first.key.id);
  // The first phone: the account went on. What it has is an earlier key now, still there for what it sealed.
  const r = await phone.keys.open();
  assert.deepEqual([r.state, "why" in r && r.why, "older" in r && r.older.map((k) => k.id)], ["locked", "other-half", [first.key.id]]);
  // The half turns up at last: the new phone opens what the earlier key sealed.
  for (const [k, v] of (phone.personal as ReturnType<typeof memoryPersonal>).entries) cloud.entries.set(k, v);
  const older = await next.keys.openOlder();
  assert.deepEqual(older.map((k) => Buffer.from(k.bytes)), [Buffer.from(first.key.bytes)]);
  assert.deepEqual(opened(await next.keys.open()).older.map((k) => k.id), [first.key.id]);
  // Or the person goes back to it, from any phone that has it: the same key, the same id.
  const back = opened(await phone.keys.startOver("older" in r ? r.older[0] : undefined));
  assert.deepEqual([back.key.id, root(back)], [first.key.id, root(first)]);
  assert.deepEqual((await phone.keys.status()).givenUp.map((k) => k.keyId), [second.key.id]);
  assert.equal(await newPhone(w, phone), root(first));
});

test("a code of a key that was given up opens that one, beside the account's", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.keys.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  const second = opened(await w.device().keys.startOver());
  const next = w.device({ personal: null });
  const r = await next.keys.restore(draft.code);
  assert.ok(r.state === "locked");
  assert.deepEqual([r.why, r.code, r.older.map((k) => k.id)], ["no-store", false, [first.key.id]]);
  // On the phone that has the account's key, the same code changes nothing but that.
  assert.notEqual(second.key.id, first.key.id);
});

test("no cloud on this phone, or one that says no: the key works, the app is told, and the code is the way", async () => {
  const w = world();
  const bare = w.device({ personal: null });
  const r = opened(await bare.keys.open());
  assert.equal(r.personal, "none");
  assert.deepEqual(await w.device({ personal: null }).keys.open(), { state: "locked", why: "no-store", code: false, older: [] });

  const says = (reason: "refused" | "unavailable", on: (keyof PersonalStore)[]): PersonalStore => {
    const inner = memoryPersonal("huawei-drive");
    const no = async () => { throw new PersonalStoreError(reason); };
    return { ...inner, ...Object.fromEntries(on.map((name) => [name, no])) };
  };
  const refusing = w.device({ userId: LEO, personal: says("refused", ["list", "add", "remove"]) });
  const s = opened(await refusing.keys.open());
  assert.equal(s.personal, "failed");
  assert.equal((await w.server.status(LEO)).key!.copies.length, 0, "no copy is counted whose half isn't there");
  // Once it says yes, the next start puts one there.
  const yes = w.device({ userId: LEO, store: refusing.local });
  assert.equal(opened(await yes.keys.open()).personal, "added");
  assert.equal(await newPhone(w, yes), root(s));
  // A cloud that can't be read is never taken for an empty one.
  const unreadable = w.device({ userId: LEO, personal: says("unavailable", ["list"]) });
  const locked = await unreadable.keys.open();
  assert.deepEqual([locked.state, "why" in locked && locked.why], ["locked", "no-store"]);
});

test("a cloud that is slow to show what it took: the same half is waited for, and it never fills up", async () => {
  const w = world();
  const inner = memoryPersonal();
  let shows = false;
  const slow: PersonalStore = { ...inner, list: async (account) => (shows ? inner.list(account) : []) };
  const phone = w.device({ personal: slow });
  assert.equal(opened(await phone.keys.open()).personal, "failed");
  for (let i = 0; i < 5; i += 1) opened(await phone.restarted().keys.open());
  assert.equal(inner.entries.size, 2, "the first key's, and the one that is waited for");
  shows = true;
  const r = opened(await phone.restarted().keys.open());
  assert.equal(r.personal, "kept");
  assert.equal(await newPhone(w, phone), root(r));
});

test("a sign-out takes the key off the phone only when there is another way back to it", async () => {
  const w = world();
  const phone = w.device({ personal: null });
  const first = root(await phone.keys.open());
  assert.equal(await phone.keys.forget(), false, "it was the only one");
  assert.equal(root(await phone.keys.open()), first);
  const draft = await phone.keys.newCode();
  await draft.save();
  w.server.fetch = ((fetch) => async (req: Request) => (offline ? new Response("", { status: 503 }) : fetch(req)))(w.server.fetch);
  let offline = true;
  assert.equal(await phone.keys.forget(), false, "nobody to ask: it stays");
  offline = false;
  assert.equal(await phone.keys.forget(), true);
  assert.equal((phone.local as ReturnType<typeof memoryDevice>).text, null);
  assert.equal((await phone.keys.open()).state, "locked");
  const other = w.device({ userId: LEO });
  await other.keys.open();
  assert.equal(await other.keys.forget(), true, "its half is in the cloud");
  assert.equal(opened(await other.keys.open()).how, "restored");
  const only = w.device({ userId: "third", personal: null });
  await only.keys.open();
  assert.equal(await only.keys.forget({ evenIfLast: true }), true);
});

test("the account deleted: what is left in the cloud opens nothing, and erase() takes that too", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  await phone.keys.open();
  const draft = await phone.keys.newCode();
  await draft.save();
  await w.server.deleteUser(ANA);
  assert.equal(await reasonOf(phone.keys.open()), "gone");
  assert.equal(await reasonOf(w.device({ personal: cloud }).keys.open()), "gone");
  assert.equal(await reasonOf(w.device({ personal: null }).keys.restore(draft.code)), "gone");
  await phone.keys.erase();
  assert.equal(cloud.entries.size, 0);
  assert.equal((phone.local as ReturnType<typeof memoryDevice>).text, null);
});

test("a device store that can't be read, or that another version wrote, is never taken for an empty one", async () => {
  const w = world();
  const phone = w.device();
  await phone.keys.open();
  const kept = phone.local as ReturnType<typeof memoryDevice>;
  const text = kept.text!;
  for (const other of [text.replace('"v":1', '"v":2'), text.slice(0, 30), "{}"]) {
    kept.text = other;
    assert.equal(await reasonOf(phone.keys.open()), "storage_failed");
    assert.equal(kept.text, other, "nor written over");
  }
  const locked = w.device({ store: { read: async () => { throw new Error("the keystore is busy"); }, write: async () => undefined } });
  assert.equal(await reasonOf(locked.keys.open()), "storage_failed");
});

test("the calls of one app wait for each other", async () => {
  const w = world();
  const phone = w.device();
  const rs = await Promise.all([phone.keys.open(), phone.keys.open(), phone.keys.open()]);
  assert.deepEqual(rs.map((r) => opened(r).how), ["created", "here", "here"]);
  assert.equal(new Set(rs.map(root)).size, 1);
});

// MARK: The power cut at every operation

/**
 * Runs `act` on a device whose power is cut at one operation, for every operation it does, before it happens and after
 * (when only the answer is lost). Then starts it again and checks what must hold whatever happened: the device has the
 * account's key, a new phone with the same cloud has the same one, and nothing piled up.
 */
async function cutEverywhere(name: string, setup: (w: ReturnType<typeof world>) => Promise<{ phone: Device; before: string | null }>, act: (d: Device) => Promise<unknown>, check: (w: ReturnType<typeof world>, d: Device, before: string | null) => Promise<void>) {
  const dry = await (async () => {
    const w = world();
    const { phone } = await setup(w);
    const d = w.device({ personal: phone.personal, store: phone.local });
    await act(d);
    return d.count;
  })();
  assert.ok(dry >= 3, `${name}: ${dry} operations`);
  for (let at = 1; at <= dry; at += 1) {
    for (const after of [false, true]) {
      const w = world();
      const { phone, before } = await setup(w);
      const dying = w.device({ personal: phone.personal, store: phone.local, cut: { at, after } });
      await act(dying).catch(() => undefined);
      try {
        await check(w, dying.restarted(), before);
      } catch (e) {
        throw new Error(`${name}: power cut ${after ? "after" : "before"} operation ${at} of ${dry}`, { cause: e });
      }
    }
  }
  return dry * 2;
}

const settled = async (w: ReturnType<typeof world>, d: Device, before: string | null, how?: string[]) => {
  const r = opened(await d.keys.open());
  if (before) assert.equal(root(r), before);
  if (how) assert.ok(how.includes(r.how), r.how);
  assert.ok(["kept", "added"].includes(r.personal), r.personal);
  assert.equal(await newPhone(w, d), root(r));
  assert.ok((d.personal as ReturnType<typeof memoryPersonal>).entries.size <= 3);
  // And it stays so: nothing is left halfway for the next start.
  const again = w.requests.length;
  assert.equal(root(await d.restarted().keys.open()), root(r));
  assert.deepEqual(w.requests.slice(again).map((x) => x.method), ["GET"]);
};

test("the first key, cut anywhere: one key, and a new phone has it", async () => {
  await cutEverywhere("open", async (w) => ({ phone: w.device(), before: null }), (d) => d.keys.open(), async (w, d, before) => {
    await settled(w, d, before, ["created", "here"]);
    assert.equal(w.events.filter((e) => e.type === "created").length, 1);
  });
});

const withKey = async (w: ReturnType<typeof world>) => {
  const phone = w.device();
  return { phone, before: root(await phone.keys.open()) };
};

test("rotating, cut anywhere: the key is the same, and some pair of halves always opens it", async () => {
  for (const now of [false, true]) {
    await cutEverywhere(`rotate ${now ? "now" : "later"}`, withKey, async (d) => {
      await d.keys.rotate({ now });
    }, async (w, d, before) => {
      // Before the phone starts again: what is there already opens it for a new one.
      assert.equal(await newPhone(w, d), before);
      await settled(w, d, before, ["here"]);
    });
  }
});

test("a new phone restoring, cut anywhere: it has the key when it starts again", async () => {
  await cutEverywhere("restore", async (w) => {
    const first = await withKey(w);
    return { phone: w.device({ personal: first.phone.personal }), before: first.before };
  }, (d) => d.keys.open(), (w, d, before) => settled(w, d, before, ["restored", "here"]));
});

test("the cloud cleared, and the new half cut anywhere", async () => {
  await cutEverywhere("repair", async (w) => {
    const first = await withKey(w);
    (first.phone.personal as ReturnType<typeof memoryPersonal>).entries.clear();
    return first;
  }, (d) => d.keys.open(), (w, d, before) => settled(w, d, before, ["here"]));
});

test("a new code, cut anywhere: the old one or the new one works, never neither", async () => {
  let codes: string[] = [];
  await cutEverywhere("code", async (w) => {
    const first = await withKey(w);
    const draft = await first.phone.keys.newCode();
    await draft.save();
    codes = [draft.code];
    return first;
  }, async (d) => {
    const draft = await d.keys.newCode();
    codes.push(draft.code);
    await draft.save();
  }, async (w, d, before) => {
    const works = await Promise.all(codes.map((code) => w.device({ personal: null }).keys.restore(code).then((r) => root(r) === before, () => false)));
    assert.deepEqual(works.filter(Boolean).length, 1);
    await settled(w, d, before);
  });
});

test("starting over, cut anywhere: the account has one of the two keys, this phone has it, and the other isn't lost", async () => {
  let first = "";
  await cutEverywhere("start over", async (w) => {
    const phone = w.device();
    first = root(await phone.keys.open());
    return { phone, before: null };
  }, (d) => d.keys.startOver(), async (w, d) => {
    const r = opened(await d.keys.open());
    const keys = [root(r), ...r.older.map((k) => Buffer.from(k.bytes).toString("hex"))];
    assert.ok(keys.includes(first));
    const status = await w.server.status(ANA);
    assert.equal(status.key!.keyId, r.key.id);
    assert.equal(status.givenUp.length, root(r) === first ? 0 : 1);
    await settled(w, d, root(r));
  });
});

test("a phone off for a month finds its copy gone and puts another; the server kept nothing it said it destroyed", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.keys.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  const other = w.device();
  await other.keys.restore(draft.code);
  await other.keys.rotate({ everywhere: true });
  w.clock.now += 24 * DAY;
  // Six days left: the phone doesn't wait for the last one.
  assert.equal(opened(await phone.keys.open()).personal, "added");
  w.clock.now += 7 * DAY + MINUTE;
  await w.server.prune();
  assert.equal(opened(await phone.keys.open()).personal, "kept");
  assert.equal(await newPhone(w, phone), first);
  assert.equal((phone.personal as ReturnType<typeof memoryPersonal>).entries.size, 1, "the half of what was destroyed went too");
});
