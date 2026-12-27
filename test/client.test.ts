import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { accountTag, newKey } from "../src/format.ts";
import {
  createKeys, httpKeys, KeysError, memoryDevice, memoryPersonal, PersonalStoreError, type DeviceStore, type KeyCall, type PersonalStore,
} from "../src/client.ts";
import { ANA, DAY, hex, LEO, MINUTE, olderHere, opened, root, T0, world, type Device } from "./helpers.ts";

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
  const r = opened(await phone.open());
  assert.equal(r.how, "restored");
  return root(r);
}

test("a first phone makes the key, keeps it, and a new one has it by itself: nothing asked", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.open());
  assert.deepEqual([first.how, first.checked, first.personal, first.code, first.older], ["created", true, "kept", false, []]);
  assert.equal(first.key.bytes.length, 32);
  // Two uses, two keys; the same on every device.
  const [documents, notes] = [await first.key.derive("documents"), await first.key.derive("notes")];
  assert.notDeepEqual(documents, notes);

  const next = opened(await w.device({ personal: phone.personal }).open());
  assert.deepEqual([next.how, next.key.id, next.personal], ["restored", first.key.id, "kept"]);
  assert.deepEqual(await next.key.derive("documents"), documents);
  assert.deepEqual(w.events.map((e) => e.type), ["created", "released"]);
  // The next start: the key is here, one read of the status, nothing written and nothing released.
  const before = w.requests.length;
  assert.equal(opened(await phone.restarted().open()).how, "here");
  assert.deepEqual(w.requests.slice(before).map((r) => `${r.method} ${r.path}`), ["GET "]);
});

test("what the server is sent, all of it, opens nothing: not half A, not the root key, not the code", async () => {
  const w = world();
  const phone = w.device();
  const r = opened(await phone.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  await phone.keys.rotate();
  opened(await w.device({ personal: phone.personal }).open());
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
  const first = root(await phone.open());
  const next = w.device({ personal: phone.personal, signedInAt: T0 - DAY });
  assert.deepEqual(await next.open(), { state: "sign-in", older: [] });
  assert.equal(next.local instanceof Object && (next.local as ReturnType<typeof memoryDevice>).text, null, "nothing was kept");
  next.signIn();
  assert.equal(root(await next.open()), first);
});

test("the recovery code opens it with the cloud gone, on a phone of another make, and only the last code does", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.open());
  const draft = await phone.keys.newCode();
  assert.match(draft.code, /^([0-9A-HJKMNP-TV-Z]{5}-){5}[0-9A-HJKMNP-TV-Z]{5}$/);
  const other = w.device({ personal: memoryPersonal("huawei-drive") });
  assert.equal(await reasonOf(other.keys.restore(draft.code)), "no_code", "shown isn't saved: nothing changes until the person has it");
  await draft.save();
  assert.deepEqual(await other.open(), { state: "locked", why: "no-half", problem: null, personalProblem: null, code: true, older: [] });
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
  const first = root(await phone.open());
  cloud.entries.clear();
  assert.deepEqual((await w.device({ personal: cloud }).open()).state, "locked");
  const r = opened(await phone.restarted().open());
  assert.deepEqual([r.how, r.personal], ["here", "added"]);
  assert.equal(await newPhone(w, phone), first);
  // The first copy stays on the server: its half may be in another cloud, or come back with an old backup.
  assert.equal((await phone.keys.status()).key!.copies.filter((c) => c.endsAt === null).length, 2);
});

test("a half of another cloud account, or of an old copy: told apart, left alone, and the right one beside it", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  const first = root(await phone.open());
  // The same person's id on another server, or a table that was lost: a half that is well made and opens nothing here.
  const elsewhere = world();
  const stranger = memoryPersonal();
  await elsewhere.device({ personal: stranger }).open();
  const odd = [...stranger.entries][0]!;
  const next = w.device({ personal: stranger });
  assert.deepEqual(await next.open(), { state: "locked", why: "other-half", problem: null, personalProblem: null, code: false, older: [] });
  assert.deepEqual([...stranger.entries], [odd], "a phone that can't open the key touches nothing");
  // A phone that has the key uses that cloud: it puts its own half beside the other, never over it.
  const moved = w.device({ personal: stranger, store: phone.local });
  assert.equal(opened(await moved.open()).personal, "added");
  assert.equal(stranger.entries.get(odd[0]), odd[1]);
  assert.equal(await newPhone(w, moved), first);
  assert.equal(await newPhone(w, phone), first, "and the first cloud still opens it");
});

test("a half cut short or altered is said to be damaged, and never written over", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  const first = root(await phone.open());
  const [name, text] = [...cloud.entries][0]!;
  for (const damaged of [text.slice(0, 40), text.replace(/.$/, (c) => (c === "A" ? "B" : "A")), "", "not a half"]) {
    cloud.entries.set(name, damaged);
    const r = await w.device({ personal: cloud }).open();
    assert.deepEqual([r.state, "why" in r && r.why], ["locked", "damaged-half"], damaged);
    assert.equal(cloud.entries.get(name), damaged);
  }
  assert.equal(opened(await phone.open()).personal, "added");
  assert.equal(cloud.entries.get(name), "not a half");
  assert.equal(await newPhone(w, phone), first);
});

test("rotating changes the halves and not the key; the old pair waits a month, or goes now", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  const first = root(await phone.open());
  const before = new Map(cloud.entries);
  await phone.keys.rotate();
  assert.equal(root(await phone.open()), first);
  const status = await phone.keys.status();
  assert.deepEqual(status.key!.copies.map((c) => c.endsAt), [T0 + 30 * DAY, null]);
  // The new half didn't reach the other phone's cloud yet: the old one opens it all the same.
  const lagging = memoryPersonal();
  for (const [k, v] of before) lagging.entries.set(k, v);
  assert.equal(root(await w.device({ personal: lagging }).open()), first);

  assert.equal(await reasonOf(phone.keys.rotate({ now: true })), "no_code", "the new half may not have left the phone, and there is no other way back");
  assert.equal(cloud.entries.size, 2);
  await phone.keys.rotate({ now: true, withoutCode: true });
  assert.equal(cloud.entries.size, 3, "what is left of those that were destroyed opens nothing here, and stays a month");
  // Somebody who copied the old half: it opens nothing any more, with any session.
  const thief = w.device({ personal: lagging, store: memoryDevice() });
  lagging.entries.forEach((_, k) => { if (!before.has(k)) lagging.entries.delete(k); });
  const r = await thief.open();
  assert.deepEqual([r.state, "why" in r && r.why], ["locked", "other-half"]);
  assert.equal(await newPhone(w, phone), first);
  w.clock.now += 30 * DAY;
  await phone.open();
  assert.equal(cloud.entries.size, 1);
});

test("rotating everywhere, now: only this cloud and the code are left, and the other phones put their own copy again", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  const tablet = w.device({ personal: memoryPersonal("block-store") });
  await tablet.keys.restore(draft.code);
  await phone.keys.rotate({ everywhere: true, now: true });
  assert.equal((await phone.keys.status()).key!.copies.length, 1);
  assert.equal((await w.device({ personal: tablet.personal }).open()).state, "locked");
  assert.equal(opened(await tablet.open()).personal, "added");
  assert.equal(await newPhone(w, tablet), first);
  assert.equal(root(await w.device({ personal: null }).keys.restore(draft.code)), first);
});

test("two phones starting at once make one key, whichever gets there first", async () => {
  for (let i = 0; i < 8; i += 1) {
    const w = world();
    const cloud = memoryPersonal();
    const [a, b] = [w.device({ personal: cloud }), w.device({ personal: cloud })];
    // One may see the other's half before the server has the rest: it waits, and makes none beside it.
    const waited = async (d: Device) => {
      let r = await d.open();
      for (let n = 0; r.state === "later" && r.reason === "under_way" && n < 50; n += 1) { await new Promise((yes) => setTimeout(yes, 5)); r = await d.open(); }
      return r;
    };
    const [x, y] = await Promise.all([waited(a), waited(b)]);
    // The one that lost finds the winner's half in the cloud they share.
    assert.equal(root(x), root(y));
    assert.deepEqual([opened(x).how, opened(y).how].sort(), ["created", "restored"]);
    const { key, givenUp } = await w.server.status(ANA);
    assert.deepEqual([key!.keyId, key!.version, givenUp], [opened(x).key.id, 1, []]);
    assert.equal(cloud.entries.size, 1, "and took its own half back out");
  }
  // With a cloud each, the second one is locked out until it is given a way: never a second key.
  const w = world();
  const [a, b] = [w.device(), w.device()];
  const states = (await Promise.all([a.open(), b.open()])).map((r) => r.state);
  assert.deepEqual(states.sort(), ["locked", "open"]);
  assert.equal((await w.server.status(ANA)).givenUp.length, 0);
});

test("two phones rotating at once: both finish, and both clouds open the key", async () => {
  const w = world();
  const phone = w.device();
  const first = root(await phone.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  const tablet = w.device();
  await tablet.keys.restore(draft.code);
  await Promise.all([phone.keys.rotate(), tablet.keys.rotate(), phone.keys.newCode().then((c) => c.save()), tablet.keys.rotate({ now: true })]);
  assert.equal(await newPhone(w, phone), first);
  assert.equal(await newPhone(w, tablet), first);
  const { version, copies } = (await phone.keys.status()).key!;
  assert.equal(version, 3 + 4);
  const taken = [...copies, ...(await w.store.read(ANA))!.record.ended].map((c) => c.id);
  for (const d of [phone, tablet]) {
    for (const id of (d.personal as ReturnType<typeof memoryPersonal>).entries.keys()) assert.ok(taken.includes(id.split("/")[1]!), "nothing is left of a try that was refused");
  }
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
    const first = root(await phone.open());
    const real = w.server.fetch;
    w.server.fetch = async () => answer();
    const r = opened(await phone.open());
    assert.deepEqual([root(r), r.how, r.checked, r.code, r.personal], [first, "here", false, false, "unknown"], "the code is what this phone last heard of it");
    assert.ok(["offline", "bad_response", "http_502", "http_404"].includes(r.problem!), String(r.problem));
    const next = w.device({ personal: phone.personal });
    const state = await next.open();
    assert.equal(state.state, "later", "never taken for an account with no key");
    assert.equal((phone.personal as ReturnType<typeof memoryPersonal>).entries.size, 1);
    w.server.fetch = real;
    assert.equal(root(await next.open()), first);
  }
});

test("an address that moved is a setting to fix: nothing is sent to the new one", async () => {
  const asked: string[] = [];
  const http = createServer((req, res) => {
    asked.push(req.url!);
    if (req.url === "/keys") res.writeHead(308, { location: "/elsewhere" });
    res.end("{}");
  });
  await new Promise<void>((done) => void http.listen(0, "127.0.0.1", done));
  try {
    const url = `http://127.0.0.1:${(http.address() as { port: number }).port}/keys`;
    const r = await createKeys({ userId: ANA, server: httpKeys({ url }), device: memoryDevice(), personal: null }).open({ create: true });
    assert.deepEqual([r.state, "reason" in r && r.reason, asked], ["later", "http_308", ["/keys"]]);
  } finally {
    http.close();
  }
});

test("a session of another person, or the same id written another way, stops before anything is sealed", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  // Swift's UUIDs are in upper case: sealed with that, no other phone would open it.
  phone.session.userId = ANA.toUpperCase();
  assert.equal(await reasonOf(phone.open()), "other_user");
  phone.session.userId = LEO;
  assert.equal(await reasonOf(phone.open()), "other_user");
  phone.session.userId = "";
  assert.deepEqual(await phone.open(), { state: "sign-in", older: [] }, "nobody's session: the person has to sign in");
  assert.equal(cloud.entries.size, 0);
  assert.equal(w.events.length, 0);
});

test("two people on one phone, and one person on two servers, never cross", async () => {
  const [w, staging] = [world(), world()];
  const cloud = memoryPersonal();
  const [ana, leo] = [w.device({ personal: cloud }), w.device({ personal: cloud, userId: LEO })];
  const [a, l] = [root(await ana.open()), root(await leo.open())];
  assert.notEqual(a, l);
  const test = staging.device({ personal: cloud, namespace: "staging" });
  assert.notEqual(root(await test.open()), a);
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
  const key = root(await phone.open());
  const [name, half] = [...cloud.entries][0]!;
  copy.clock.now += DAY;
  const tester = copy.device({ personal: cloud });
  const said = await tester.open();
  assert.deepEqual([said.state, "why" in said && said.why], ["locked", "lost"], "it says that there was a key, and makes none");
  await tester.keys.startOver();
  copy.clock.now += 60 * DAY;
  tester.signIn();
  await tester.keys.rotate({ everywhere: true, now: true, withoutCode: true });
  await tester.keys.startOver();
  assert.equal(opened(await tester.open()).personal, "kept");
  assert.equal(cloud.entries.get(name), half);
  assert.equal(await newPhone(real, phone), key);
});

test("an app that has its own 32-byte key brings it: the first phone puts it there, the others find it is theirs already", async () => {
  const w = world();
  const legacy = newKey();
  const phone = w.device({ signedInAt: T0 - 90 * DAY });
  const r = opened(await phone.open({ adopt: legacy }));
  assert.deepEqual([r.how, Buffer.from(r.key.bytes)], ["adopted", Buffer.from(legacy)]);
  // A second phone with the same key and an old session: nothing to release, nobody to ask to sign in.
  const tablet = w.device({ signedInAt: T0 - 90 * DAY });
  const s = opened(await tablet.open({ adopt: legacy }));
  assert.deepEqual([s.how, s.key.id, s.personal], ["adopted", r.key.id, "added"]);
  assert.ok(!w.events.some((e) => e.type === "released"));
  assert.equal(await newPhone(w, tablet), root(r));
  // And one that brings another key, an old one: it isn't the account's, and doesn't become it.
  const old = w.device({ personal: phone.personal });
  const its = newKey();
  const o = opened(await old.open({ adopt: its }));
  assert.equal(root(o), root(r));
  assert.deepEqual(olderHere(o), [hex(its)], "and its own comes back beside it");
  // Told that the account has data already, a phone with nothing makes nothing.
  assert.deepEqual(await w.device({ userId: LEO }).open({ create: false }), { state: "empty", older: [] });
  assert.equal((await w.server.status(LEO)).key, null);
});

test("a key somebody planted with the person's session, before they had one: the app's own takes its place", async () => {
  const w = world();
  const thief = w.device();
  const planted = opened(await thief.open());
  const legacy = newKey();
  const phone = w.device();
  assert.equal((await phone.open({ adopt: legacy })).state, "locked");
  const r = opened(await phone.keys.takeBack({ bytes: legacy }));
  assert.deepEqual([r.how, root(r)], ["here", hex(legacy)]);
  assert.notEqual(r.key.id, planted.key.id);
  assert.equal(await newPhone(w, phone), root(r));
  assert.equal((await thief.open()).state, "locked");
});

test("the server lost its table: a phone with the key puts it back under its own id, and with new halves", async () => {
  const [w, empty] = [world(), world()];
  const phone = w.device();
  const first = opened(await phone.open());
  const back = empty.device({ personal: phone.personal, store: phone.local });
  const r = opened(await back.open());
  assert.deepEqual([r.how, r.key.id, root(r)], ["here", first.key.id, root(first)]);
  assert.equal(await newPhone(empty, back), root(first));
  empty.clock.now += 40 * DAY;
  opened(await back.open());
  assert.equal((phone.personal as ReturnType<typeof memoryPersonal>).entries.size, 2, "the half from before stays: the table may come back");
  assert.equal(await newPhone(w, phone), root(first));
});

test("starting over: a new key, the earlier one kept where it was, and a way back to it for a month", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.open());
  // A new phone whose cloud didn't bring the half yet, and an impatient person.
  const cloud = memoryPersonal();
  const next = w.device({ personal: cloud, signedInAt: T0 - DAY });
  assert.equal((await next.open()).state, "locked");
  assert.equal((await next.keys.startOver()).state, "sign-in");
  assert.equal((await w.server.status(ANA)).key!.keyId, first.key.id);
  assert.equal(cloud.entries.size, 0);
  next.signIn();
  const second = opened(await next.keys.startOver());
  assert.equal(second.how, "created");
  assert.notEqual(second.key.id, first.key.id);
  // The first phone: the account went on. What it has is an earlier key now, still there for what it sealed.
  const r = await phone.open();
  assert.deepEqual([r.state, "why" in r && r.why, r.older.map((k) => k.id)], ["locked", "given-up", [first.key.id]]);
  // The half turns up at last: the new phone opens what the earlier key sealed.
  for (const [k, v] of (phone.personal as ReturnType<typeof memoryPersonal>).entries) cloud.entries.set(k, v);
  const older = opened(await next.keys.openOlder());
  assert.deepEqual([root(older), olderHere(older)], [root(second), [root(first)]]);
  assert.deepEqual(olderHere(await next.open()), [root(first)]);
  // Or the person goes back to it, from any phone that has it: the same key, the same id.
  const back = opened(await phone.keys.takeBack(r.older[0]!.key!));
  assert.deepEqual([back.key.id, root(back)], [first.key.id, root(first)]);
  assert.deepEqual((await phone.keys.status()).givenUp.map((k) => k.keyId), [second.key.id]);
  assert.equal(await newPhone(w, phone), root(first));
});

test("an earlier key the server has destroyed: a phone that has it brings it back, under its own id", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.open());
  w.clock.now += MINUTE;
  const next = w.device();
  const second = opened(await next.keys.startOver());
  w.clock.now += 31 * DAY;
  phone.signIn();
  const r = await phone.open();
  assert.ok(r.state === "locked");
  assert.deepEqual([r.why, (await phone.keys.status()).givenUp], ["other-half", []]);
  assert.deepEqual(r.older.map((k) => [k.id, k.until, k.half, k.code]), [[first.key.id, null, false, false]], "this phone may be the only place that has it, and says so");
  const back = opened(await phone.keys.takeBack(r.older[0]!.key!));
  assert.deepEqual([back.how, back.key.id, root(back), back.older.map((k) => [k.id, k.key])], ["here", first.key.id, root(first), [[second.key.id, null]]]);
  // What was sealed with it names that id, on every phone.
  const there = opened(await w.device({ personal: phone.personal }).open());
  assert.deepEqual([there.how, there.key.id, root(there)], ["restored", first.key.id, root(first)]);
  assert.deepEqual((await phone.keys.status()).givenUp.map((k) => k.keyId), [second.key.id]);
});

test("a code of a key that was given up opens that one, beside the account's", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  const second = opened(await w.device().keys.startOver());
  const next = w.device({ personal: null });
  const r = await next.keys.restore(draft.code);
  assert.ok(r.state === "locked");
  assert.deepEqual([r.why, r.code, r.older.map((k) => k.id), olderHere(r)], ["no-store", true, [first.key.id], [root(first)]]);
  // On the phone that has the account's key, the same code changes nothing but that.
  assert.notEqual(second.key.id, first.key.id);
});

test("no cloud on this phone, or one that says no: the key works, the app is told, and the code is the way", async () => {
  const w = world();
  const bare = w.device({ personal: null });
  const r = opened(await bare.open());
  assert.equal(r.personal, "none");
  assert.deepEqual(await w.device({ personal: null }).open(), { state: "locked", why: "no-store", problem: null, personalProblem: null, code: false, older: [] });

  const says = (reason: "refused" | "unavailable", on: (keyof PersonalStore)[]): PersonalStore => {
    const inner = memoryPersonal("huawei-drive");
    const no = async () => { throw new PersonalStoreError(reason); };
    return { ...inner, ...Object.fromEntries(on.map((name) => [name, no])) };
  };
  const refusing = w.device({ userId: LEO, personal: says("refused", ["list", "add", "remove"]) });
  const s = opened(await refusing.open());
  assert.deepEqual([s.personal, s.personalProblem], ["failed", "refused"], "and why, in the cloud's own word");
  assert.equal((await w.server.status(LEO)).key!.copies.length, 0, "no copy is counted whose half isn't there");
  // Once it says yes, the next start puts one there.
  const yes = w.device({ userId: LEO, store: refusing.local });
  assert.equal(opened(await yes.open()).personal, "added");
  assert.equal(await newPhone(w, yes), root(s));
  // A cloud that can't be read is never taken for an empty one.
  const unreadable = w.device({ userId: LEO, personal: says("unavailable", ["list"]) });
  const locked = await unreadable.open();
  assert.deepEqual([locked.state, "why" in locked && [locked.why, locked.personalProblem]], ["locked", ["no-store", "unavailable"]]);
});

test("a cloud that is slow to show what it took: the same half is waited for, and it never fills up", async () => {
  const w = world();
  const inner = memoryPersonal();
  let shows = false;
  const slow: PersonalStore = { ...inner, list: async (account) => (shows ? inner.list(account) : []) };
  const phone = w.device({ personal: slow });
  const taken = opened(await phone.open());
  assert.deepEqual([taken.personal, taken.personalProblem], ["failed", "pending"]);
  for (let i = 0; i < 5; i += 1) assert.equal(opened(await phone.restarted().open()).personalProblem, "pending");
  assert.equal(inner.entries.size, 2, "the first key's, and the one that is waited for");
  shows = true;
  const r = opened(await phone.restarted().open());
  assert.equal(r.personal, "kept");
  assert.equal(await newPhone(w, phone), root(r));
});

test("a sign-out takes the key off the phone only when there is another way back to it", async () => {
  const w = world();
  const phone = w.device({ personal: null });
  const first = root(await phone.open());
  assert.deepEqual(await phone.keys.forget(), { done: false, last: [opened(await phone.open()).key.id] }, "it was the only one");
  assert.equal(root(await phone.open()), first);
  const draft = await phone.keys.newCode();
  await draft.save();
  w.server.fetch = ((fetch) => async (req: Request) => (offline ? new Response("", { status: 503 }) : fetch(req)))(w.server.fetch);
  let offline = true;
  assert.deepEqual(await phone.keys.forget(), { done: false, last: [] }, "nobody to ask: it stays");
  offline = false;
  assert.deepEqual(await phone.keys.forget(), { done: true });
  assert.equal((phone.local as ReturnType<typeof memoryDevice>).text, null);
  assert.equal((await phone.open()).state, "locked");
  const other = w.device({ userId: LEO });
  await other.open();
  assert.deepEqual(await other.keys.forget(), { done: true }, "its half is in the cloud");
  assert.equal(opened(await other.open()).how, "restored");
  const only = w.device({ userId: "third", personal: null });
  await only.open();
  assert.deepEqual(await only.keys.forget({ evenIfLast: true }), { done: true });
});

test("the account deleted: what is left in the cloud opens nothing, and erase() takes that too", async () => {
  const w = world();
  const cloud = memoryPersonal();
  const phone = w.device({ personal: cloud });
  await phone.open();
  const draft = await phone.keys.newCode();
  await draft.save();
  await w.server.deleteUser(ANA);
  assert.equal(await reasonOf(phone.open()), "gone");
  assert.equal(await reasonOf(w.device({ personal: cloud }).open()), "gone");
  assert.equal(await reasonOf(w.device({ personal: null }).keys.restore(draft.code)), "gone");
  await phone.keys.erase({ confirmed: false });
  assert.equal(cloud.entries.size, 0);
  assert.equal((phone.local as ReturnType<typeof memoryDevice>).text, null);
});

test("an account deleted and signed up again: a phone that nobody cleared follows the new one, and keeps what it had", async () => {
  const w = world();
  const phone = w.device();
  const first = opened(await phone.open()).key;
  await (await phone.keys.newCode()).save();
  await w.server.deleteUser(ANA);
  w.clock.now += MINUTE;
  const second = opened(await w.device().open()).key;
  w.clock.now += MINUTE;
  phone.signIn();
  const r = await phone.open();
  assert.ok(r.state === "locked");
  assert.deepEqual([r.why, r.problem, r.older.map((k) => [k.id, k.key !== null])], ["other-half", null, [[first.id, true]]]);
  assert.equal((await w.server.status(ANA)).key!.keyId, second.id);
});

test("a device store that can't be read, or that another version wrote, is never taken for an empty one", async () => {
  const w = world();
  const phone = w.device();
  await phone.open();
  const kept = phone.local as ReturnType<typeof memoryDevice>;
  const text = kept.text!;
  for (const other of [text.replace('"v":1', '"v":2'), text.slice(0, 30), "{}"]) {
    kept.text = other;
    assert.equal(await reasonOf(phone.open()), "storage_failed");
    assert.equal(kept.text, other, "nor written over");
  }
  const locked = w.device({ store: { read: async () => { throw new Error("the keystore is busy"); }, write: async () => undefined } });
  assert.equal(await reasonOf(locked.open()), "storage_failed");
});

test("the calls of one app wait for each other", async () => {
  const w = world();
  const phone = w.device();
  const rs = await Promise.all([phone.open(), phone.open(), phone.open()]);
  assert.deepEqual(rs.map((r) => opened(r).how), ["created", "here", "here"]);
  assert.equal(new Set(rs.map(root)).size, 1);
});

/** Runs `work` on a platform with these `navigator.locks`, or with none. */
async function platform<T>(locks: { request(name: string, work: () => Promise<unknown>): Promise<unknown> } | undefined, work: () => Promise<T>): Promise<T> {
  Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true });
  try {
    return await work();
  } finally {
    delete (globalThis.navigator as { locks?: unknown }).locks;
  }
}
/** One name, one at a time, as a browser does it for all of its tabs. */
function someLocks() {
  const last = new Map<string, Promise<unknown>>();
  return {
    names: last,
    request<T>(name: string, work: () => Promise<T>): Promise<T> {
      const next = (last.get(name) ?? Promise.resolve()).then(work);
      last.set(name, next.catch(() => undefined));
      return next;
    },
  };
}

test("two clients of one store wait for each other too, and so do two tabs: neither writes over a key it didn't know of", async () => {
  const locks = someLocks();
  const mine = someLocks();
  for (const how of ["one object", "the platform's lock", "a lock of the app's"]) {
    const w = world();
    const call: KeyCall = async (method, path, body) => {
      const r = await w.send({ userId: ANA, signedInAt: T0 }, method, path, body);
      return { status: r.status, body: await r.json() };
    };
    const local = memoryDevice();
    // Each tab has an object of its own over the page's store.
    const tab = { read: () => local.read(), write: (text: string | null) => local.write(text) };
    const store = (): DeviceStore => (how === "one object" ? local : how === "the platform's lock" ? { ...tab } : { ...tab, alone: (work) => mine.request("keys", work) });
    await platform(locks, async () => {
      let onItsWay: Promise<void> | null = null;
      const one = createKeys({ userId: ANA, device: store(), personal: null, server: async (...asked) => { const r = await call(...asked); await onItsWay; return r; } });
      const two = createKeys({ userId: ANA, device: store(), personal: null, server: call });
      // The page's first start, with both tabs open: one key.
      const [a, b] = await Promise.all([one.open({ create: true }), two.open({ create: true })]);
      assert.equal(root(a), root(b), how);
      const first = opened(a).key;
      // Something new to write down: another phone saved a code. The answer that says so takes its time to reach the first
      // client, and the person starts over in the second meanwhile (a screen made again, another tab).
      const other = w.device({ personal: null });
      await other.open({ adopt: first.bytes });
      await (await other.keys.newCode()).save();
      let arrives = () => {};
      onItsWay = new Promise((yes) => (arrives = yes));
      const check = opened(await one.open({ create: true })).check;
      const over = two.startOver();
      await new Promise((yes) => setTimeout(yes, 20));
      arrives();
      await check;
      const second = root(await over);
      const r = opened(await two.open({ create: false }));
      assert.deepEqual([root(r), olderHere(r)], [second, [hex(first.bytes)]], how);
    });
  }
  assert.deepEqual([...locks.names.keys()], [`direct-keys/${await accountTag("default", ANA)}`], "one for the account, and only where nobody said another");
});

test("where the platform has no lock for its tabs, it has to be said who else opens the store", async () => {
  const how = { userId: ANA, server: httpKeys({ url: "https://x" }), personal: null };
  const store = { read: async () => null, write: async () => undefined };
  await platform(undefined, async () => {
    assert.throws(() => createKeys({ ...how, device: store }), /navigator\.locks/);
    createKeys({ ...how, device: { ...store, alone: null } });
    createKeys({ ...how, device: { ...store, alone: (work) => work() } });
    createKeys({ ...how, device: memoryDevice() });
  });
  // The platform's own, where there are some (a browser, Node): two tabs, and one key.
  if (!(globalThis.navigator as { locks?: unknown }).locks) return;
  const w = world();
  const local = memoryDevice();
  const pause = () => new Promise((yes) => setTimeout(yes, Math.random() * 3));
  const tab = () => createKeys({
    userId: ANA, personal: null, device: { read: async () => { await pause(); return local.read(); }, write: async (text) => { await pause(); await local.write(text); } },
    server: async (method, path, body) => { await pause(); const r = await w.send({ userId: ANA, signedInAt: T0 }, method, path, body); await pause(); return { status: r.status, body: await r.json() }; },
  });
  const keys = await Promise.all([tab(), tab(), tab()].map(async (t) => root(await t.open({ create: true }))));
  assert.equal(new Set([...keys, root(await tab().open({ create: false }))]).size, 1);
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
  const r = opened(await d.open());
  if (before) assert.equal(root(r), before);
  if (how) assert.ok(how.includes(r.how), r.how);
  assert.ok(["kept", "added"].includes(r.personal), r.personal);
  assert.equal(await newPhone(w, d), root(r));
  assert.ok((d.personal as ReturnType<typeof memoryPersonal>).entries.size <= 3);
  // And it stays so: nothing is left halfway for the next start.
  const again = w.requests.length;
  assert.equal(root(await d.restarted().open()), root(r));
  assert.deepEqual(w.requests.slice(again).map((x) => x.method), ["GET"]);
};

test("the first key, cut anywhere: one key, and a new phone has it", async () => {
  await cutEverywhere("open", async (w) => ({ phone: w.device(), before: null }), (d) => d.open(), async (w, d, before) => {
    await settled(w, d, before, ["created", "here"]);
    assert.equal(w.events.filter((e) => e.type === "created").length, 1);
  });
});

const withKey = async (w: ReturnType<typeof world>) => {
  const phone = w.device();
  return { phone, before: root(await phone.open()) };
};

test("rotating, cut anywhere: the key is the same, and some pair of halves always opens it", async () => {
  for (const now of [false, true]) {
    await cutEverywhere(`rotate ${now ? "now" : "later"}`, withKey, async (d) => {
      await d.keys.rotate({ now, withoutCode: true });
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
  }, (d) => d.open(), (w, d, before) => settled(w, d, before, ["restored", "here"]));
});

test("the cloud cleared, and the new half cut anywhere", async () => {
  await cutEverywhere("repair", async (w) => {
    const first = await withKey(w);
    (first.phone.personal as ReturnType<typeof memoryPersonal>).entries.clear();
    return first;
  }, (d) => d.open(), (w, d, before) => settled(w, d, before, ["here"]));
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
    first = root(await phone.open());
    return { phone, before: null };
  }, (d) => d.keys.startOver(), async (w, d) => {
    const r = opened(await d.open());
    const keys = [root(r), ...olderHere(r)];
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
  const first = root(await phone.open());
  const draft = await phone.keys.newCode();
  await draft.save();
  const other = w.device();
  await other.keys.restore(draft.code);
  await other.keys.rotate({ everywhere: true });
  w.clock.now += 24 * DAY;
  // Six days left: the phone doesn't wait for the last one.
  assert.equal(opened(await phone.open()).personal, "added");
  w.clock.now += 7 * DAY + MINUTE;
  await w.server.prune();
  assert.equal(opened(await phone.open()).personal, "kept");
  assert.equal(await newPhone(w, phone), first);
  assert.equal((phone.personal as ReturnType<typeof memoryPersonal>).entries.size, 1, "the half of what was destroyed went too");
});
