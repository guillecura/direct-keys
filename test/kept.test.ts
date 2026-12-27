/**
 * What is written down has to be read for ever: vectors/kept.json has what 0.1.0 of each client kept on a device, and of the
 * server, of a person. Nobody makes that file again: it only gains lines. The Swift and Kotlin tests read it too.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { memoryDevice, memoryPersonal } from "../src/client.ts";
import { keyId } from "../src/format.ts";
import { fromB64url } from "../src/bytes.ts";
import { emptyRecord, parseRecord, type KeyRecord } from "../src/record.ts";
import { readLocal, type HeldKey, type Local } from "../src/local.ts";
import { ANA, hex, opened, root, world } from "./helpers.ts";

interface Kept {
  texts: { from: string; text: string }[];
  others: { what: string; text: string; reads: Local | null }[];
  servers: { from: string; userId: string; now: number; record: string; entries: { id: string; text: string }[]; code: string; key: HeldKey; given: HeldKey }[];
}
const kept = JSON.parse(readFileSync(new URL("../vectors/kept.json", import.meta.url), "utf8")) as Kept;
const bytesOf = (k: { root: string }) => hex(fromB64url(k.root, 32)!);

test("what each client of 0.1.0 kept is read whole, and hands its key over", async () => {
  assert.deepEqual(kept.texts.map((t) => t.from), ["TypeScript 0.1.0", "Swift 0.1.0", "Android 0.1.0"]);
  for (const { from, text } of kept.texts) {
    const l = readLocal(text)!;
    assert.deepEqual(l, JSON.parse(text), from);
    // With all there can be in it, or it would hold nothing to that.
    const [one, two] = l.keys;
    assert.ok(one!.code && one!.asked?.length && one!.known && one!.first && two!.unused && l.seen!.ways.length && l.seen!.away, from);
    assert.equal(l.making?.what === "key" && l.making.replaces, one!.id);
    const r = opened(await world().device({ store: memoryDevice(text), personal: null }).keys.open({ create: false }));
    assert.deepEqual([r.key.id, root(r), r.how, r.code, r.older], [one!.id, bytesOf(one!), "here", true, []], from);
  }
});

test("what isn't a key and can't be understood is dropped; a key that can't be read leaves the text as it is", async () => {
  assert.ok(kept.others.filter((o) => o.reads).length > 20 && kept.others.filter((o) => !o.reads).length > 10);
  for (const { what, text, reads } of kept.others) {
    assert.deepEqual(readLocal(text), reads, what);
    const store = memoryDevice(text);
    const device = world().device({ store, personal: null });
    if (!reads) {
      for (const work of [() => device.open(), () => device.keys.forget(), () => device.keys.startOver()]) await assert.rejects(work, { reason: "storage_failed" }, what);
      assert.equal(store.text, text, what);
    } else if (reads.current) assert.equal(opened(await device.keys.open({ create: false })).key.id, reads.current, what);
  }
});

test("what 0.1.0 of the server kept of a person: a new phone opens their keys, with their cloud and with their code", async () => {
  for (const { from, userId, now, record, entries, code, key, given } of kept.servers) {
    assert.equal(userId, ANA);
    for (const k of [key, given]) assert.equal(await keyId(fromB64url(k.root, 32)!, userId), k.id);
    const read = parseRecord(record);
    assert.deepEqual(read, JSON.parse(record), from);
    for (const list of [read.marks, read.ended, read.endedKeys, read.keys[0]!.copies, read.keys[1]!.copies]) assert.ok(list.length, "with all there can be in it");
    const w = world();
    w.clock.now = now;
    await w.store.write(ANA, read, null);
    const personal = memoryPersonal();
    const account = "the same for all";
    const cloud = { ...personal, list: () => personal.list(account) };
    for (const e of entries) await personal.add(account, e);
    const r = opened(await w.device({ personal: cloud }).open());
    assert.deepEqual([root(r), r.how, r.older.map((k) => [k.id, hex(k.key!.bytes)])], [bytesOf(key), "restored", [[given.id, bytesOf(given)]]], from);
    assert.equal(root(await w.device({ personal: null }).keys.restore(code)), bytesOf(key));
  }
});

test("a record drops what isn't a key and can't be understood, and never a key", () => {
  const [{ record }] = kept.servers as [Kept["servers"][0]];
  const whole = JSON.parse(record) as KeyRecord;
  for (const name of ["marks", "ended", "endedKeys"] as const) {
    for (const other of [undefined, null, 7, { of: "a later version" }]) assert.deepEqual(parseRecord(JSON.stringify({ ...whole, [name]: other })), { ...whole, [name]: [] });
  }
  for (const [name, other] of [["v", 2], ["keys", undefined], ["keys", {}], ["change", "5"]] as const) assert.throws(() => parseRecord(JSON.stringify({ ...whole, [name]: other })), /can't read/);
  assert.deepEqual(parseRecord(JSON.stringify(emptyRecord())), emptyRecord());
});
