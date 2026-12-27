/**
 * The device's side: makes the root key, puts one half of what seals it in the person's cloud and the other on the
 * server, brings the key back on a new device, and keeps a way back open without ever closing the only one. The Swift
 * and Kotlin clients are this one, rule for rule; in TypeScript it is what the tests run, and what a web app opens the
 * key with, from its recovery code.
 *
 *   const keys = createKeys({ userId, server: httpKeys({ url, headers }), device, personal });
 *   const r = await keys.open();
 *   if (r.state === "open") seal(await r.key.derive("documents"));
 *
 * One instance per account in the app: its calls wait for each other.
 */

import { b64url, fromB64url, same, type Bytes } from "./bytes.ts";
import { newSymbols, readCode, writeCode } from "./code.ts";
import {
  accountTag, appKey, checkOf, codeProof, halfProof, isId, isUserId, isVersion, KEY_BYTES, newId, newKey, openWithCode, openWithHalves,
  readHalf, rootProof, sealWithCode, sealWithHalves, writeHalf, type Half,
} from "./format.ts";
import type { PersonalStore } from "./personal.ts";
import { copyStep, step, strays, type HalvesSeen, type LockedReason } from "./rules.ts";
import type { KeyStatus, Status } from "./server.ts";

export { readCode, type CodeProblem } from "./code.ts";
export { memoryPersonal, PersonalStoreError, type PersonalEntry, type PersonalStore } from "./personal.ts";
export type { LockedReason } from "./rules.ts";
export type { KeyStatus, Status } from "./server.ts";

/** Where the root key is kept on this device: one text for the account, which opens everything, so somewhere only this app reads. */
export interface DeviceStore {
  /** What `write` kept, or null. Throws when it can't be read now: that is never "no key". */
  read(): Promise<string | null>;
  write(text: string | null): Promise<void>;
}

/** A device store in memory, for tests. */
export function memoryDevice(text: string | null = null): DeviceStore & { text: string | null } {
  return {
    text,
    async read() {
      return this.text;
    },
    async write(next) {
      this.text = next;
    },
  };
}

/** One call to the server: its status and its JSON (null when it wasn't). Throws only when no answer came. */
export type KeyCall = (method: "GET" | "POST", path: string, body?: unknown) => Promise<{ status: number; body: unknown; retryAfter?: number | null }>;

/** The calls over fetch: `url` is the server's with its base path, `headers` whatever its `authorize` reads. */
export function httpKeys(o: { url: string; headers?: () => HeadersInit | Promise<HeadersInit>; fetch?: typeof fetch; timeoutMs?: number }): KeyCall {
  const base = o.url.replace(/\/+$/, "");
  return async (method, path, body) => {
    const headers = new Headers(await o.headers?.());
    headers.set("accept", "application/json");
    if (body !== undefined) headers.set("content-type", "application/json");
    const res = await (o.fetch ?? fetch)(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Not the server's own answer: a proxy's page, a portal's.
    }
    const after = Number(res.headers.get("retry-after"));
    return { status: res.status, body: json, retryAfter: after > 0 ? after : null };
  };
}

/** The root key on this device. */
export interface RootKey {
  /** Keep it beside what the key seals: after a start over, it says which key opens what. */
  id: string;
  /** The 32 bytes. An app that brought its own key (`adopt`) uses them as they are; a new one takes `derive`. */
  bytes: Uint8Array;
  /** A 32-byte key for one use of the app's, by its name. */
  derive(name: string): Promise<Uint8Array>;
}

export type Opened =
  | {
      state: "open";
      key: RootKey;
      /** `here`: it was on this device. `restored`: both halves were there. `code`: the recovery code. `adopted`: the app's own key, now the account's. */
      how: "here" | "created" | "adopted" | "restored" | "code";
      /** False when the server couldn't be read: the key this device has, as it is. */
      checked: boolean;
      /** The half in the person's cloud: it opens a copy (`kept`), one was put there now (`added`), it couldn't be read or written, or wasn't looked at, now (`failed`), or there is no such cloud (`none`). */
      personal: "kept" | "added" | "failed" | "none";
      /** Whether the account has a recovery code. Null when the server couldn't be read. */
      code: boolean | null;
      /** Keys given up that this device still has, to open what they sealed. */
      older: RootKey[];
    }
  | {
      /** The account has a key this device can't open by itself: the recovery code opens it, if `code`. */
      state: "locked";
      why: LockedReason;
      code: boolean;
      older: RootKey[];
    }
  /** Half B is handed only to who signed in minutes ago: sign in again, then the same call. */
  | { state: "sign-in"; older: RootKey[] }
  /** Not now, and nothing was changed: no network, a server that failed, too many tries (`retryAfter`, seconds). */
  | { state: "later"; reason: string; retryAfter: number | null; older: RootKey[] }
  /** The account has no key, and it was told not to make one. */
  | { state: "empty" };

/** Why a call didn't go through: the server's reason with its status, or one of the client's own (status 0). */
export class KeysError extends Error {
  readonly reason: string;
  readonly status: number;
  readonly retryAfter: number | null;
  /** Worth trying again as it is: nothing was refused, it only couldn't be done now. */
  readonly passing: boolean;
  constructor(reason: string, o: { status?: number; retryAfter?: number | null; passing?: boolean; message?: string; cause?: unknown } = {}) {
    super(o.message ?? (o.status ? `${reason} (${o.status})` : reason), { cause: o.cause });
    this.name = "KeysError";
    this.reason = reason;
    this.status = o.status ?? 0;
    this.retryAfter = o.retryAfter ?? null;
    this.passing = o.passing ?? (["offline", "bad_response", "rate_limited"].includes(reason) || this.status >= 500);
  }
}

/** Answers after which what was sent is not there, and won't be: the server looked, and said no. */
const REFUSED = ["conflict", "wrong_proof", "too_many_copies", "too_many_keys", "last_way", "gone", "bad_request", "reauth_needed"];

/** What the server says that a device with the key must hear too. Any other failure to read it leaves the key it has. */
const STOPS = ["unauthorized", "gone", "other_user"];

export interface KeysOptions {
  /** The person's id: the same text the server's `authorize` gives, letter for letter (a UUID in lower case, on every platform). */
  userId: string;
  server: KeyCall;
  /** Where this device keeps the key: one store for this account. */
  device: DeviceStore;
  /** The person's own cloud; null where there is none (a browser). */
  personal?: PersonalStore | null;
  /** Tells apart two servers with the same people and the same cloud: give a test build that talks to another one its own (`staging`). */
  namespace?: string;
}

export interface Keys {
  /**
   * The account's key on this device: the one it holds, or brought back with both halves, or the account's first.
   * Call it at each start and after each sign-in. It never makes a key for an account that has one, and never ends a
   * way back.
   *
   * `create: false` when the app knows the account has sealed data already: a server that lost its table looks like a
   * person's first day. `adopt`: a 32-byte key the app already has on this device, to be the account's root key. Only a
   * random one: what the server keeps to recognize it would let it guess a key that came from a password.
   */
  open(o?: { create?: boolean; adopt?: Uint8Array }): Promise<Opened>;
  /** The key from the recovery code, as typed. Throws `code_incomplete`, `code_symbol` or `code_typo` before asking anybody, and `code_wrong`. */
  restore(code: string): Promise<Opened>;
  /**
   * A new recovery code, to show once. Nothing changes until `save()`: call it when the person says they wrote it
   * down, and only then the one before stops working.
   */
  newCode(): Promise<{ code: string; save(): Promise<void> }>;
  /**
   * New halves for the same root key: nothing sealed with it changes. The copies this cloud opened wait 30 days and
   * go, since the new half may take a while to reach the cloud. `everywhere`: every other copy too, in any cloud.
   * `now`: they go at once, for a half that is in somebody else's hands.
   */
  rotate(o?: { everywhere?: boolean; now?: boolean }): Promise<void>;
  /**
   * Another key for the account, when this one can't be opened any more. What it sealed stays sealed: ask first. The
   * server keeps the key given up for 30 days. With a key this device still has (`older`), that one is the account's
   * again; with the app's own 32 random bytes, those are.
   */
  startOver(key?: { id?: string; bytes: Uint8Array }): Promise<Opened>;
  /** The keys given up whose half has turned up in this cloud, opened: they come in `older` from then on. */
  openOlder(): Promise<RootKey[]>;
  /** What the server has: the copies and where their halves are, the recovery code's date. */
  status(): Promise<Status>;
  /** Takes the key off this device (a sign-out). False, and nothing done, unless there is another way back to it or `evenIfLast`. */
  forget(o?: { evenIfLast?: boolean }): Promise<boolean>;
  /**
   * After the account was deleted on the server: takes the key off this device, and every half under this account's name
   * out of this cloud (another server's too, if it has the same people and wasn't given a `namespace` of its own).
   */
  erase(): Promise<void>;
}

/** What a device sends of a copy it made, with the entry for the person's cloud. */
interface MadeCopy {
  id: string;
  version: number;
  place: string;
  entry: string;
  half: string;
  proof: string;
  sealed: string;
}

/** Something under way, written down before it starts, so a device that stops halfway goes on with the same one. */
type Making =
  | { what: "key"; keyId: string; root: string; brought: boolean; replaces: string | null; copy: MadeCopy | null }
  | { what: "copy"; keyId: string; copy: MadeCopy; end: string[] | "all"; when: "later" | "now" };

interface Local {
  v: 1;
  /** The account's key as this device last knew it; null when the account moved to one it can't open. */
  current: string | null;
  keys: { id: string; root: string }[];
  making: Making | null;
}

const EMPTY: Local = { v: 1, current: null, keys: [], making: null };
/** Tries at a change another device got ahead of. */
const TRIES = 4;
/** What one release may ask for. */
const MAX_ASKED = 8;

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const list = (v: unknown): Record<string, unknown>[] | null => (Array.isArray(v) && v.every((x) => x && typeof x === "object") ? v : null);

/** The server's status, checked: anything else is an answer that says nothing, never "no key". */
function readStatus(v: unknown): Status {
  const s = v as Status | null;
  const key = (k: unknown): boolean => {
    const x = k as KeyStatus | null;
    return !!x && isId(x.keyId) && isVersion(x.version) && fromB64url(x.check, 32) !== null && !!list(x.copies)?.every((c) => isId(c.id) && isVersion(c.version) && fromB64url(c.check, 32) !== null && (c.endsAt === null || isNumber(c.endsAt)))
      && (x.code === null || (isId(x.code?.id) && isVersion(x.code.version)));
  };
  if (!s || typeof s !== "object" || typeof s.userId !== "string" || !isNumber(s.now) || !(s.key === null || key(s.key)) || !list(s.givenUp)?.every(key)) {
    throw new KeysError("bad_response", { message: "the answer isn't a direct-keys server's" });
  }
  return s;
}

export function createKeys(o: KeysOptions): Keys {
  const { userId } = o;
  if (!isUserId(userId)) throw new TypeError("a user id is 1 to 256 bytes of text");
  const cloud = o.personal ?? null;
  const account = accountTag(o.namespace ?? "default", userId);

  // One thing at a time: two calls of the same app never race each other.
  let last: Promise<unknown> = Promise.resolve();
  const alone = <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work, work);
    last = next.catch(() => undefined);
    return next;
  };

  // MARK: This device

  const load = async (): Promise<Local> => {
    let text: string | null;
    try {
      text = await o.device.read();
    } catch (cause) {
      throw new KeysError("storage_failed", { message: "this device's key can't be read now", cause });
    }
    if (text === null) return EMPTY;
    try {
      const l = JSON.parse(text) as Local;
      if (l.v === 1 && Array.isArray(l.keys) && l.keys.every((k) => isId(k.id) && fromB64url(k.root, KEY_BYTES))) return l;
    } catch {
      // Below: never taken as "no key", nor written over.
    }
    throw new KeysError("storage_failed", { message: "this device's key was written by another version, or is damaged" });
  };
  const save = async (l: Local): Promise<Local> => {
    try {
      await o.device.write(l.keys.length || l.making ? JSON.stringify(l) : null);
    } catch (cause) {
      throw new KeysError("storage_failed", { message: "the key couldn't be kept on this device", cause });
    }
    return l;
  };
  const rootKey = (k: { id: string; root: string }): RootKey => {
    const bytes = fromB64url(k.root, KEY_BYTES)!;
    return { id: k.id, bytes, derive: (name) => appKey(bytes, name) };
  };
  const held = (l: Local) => l.keys.find((k) => k.id === l.current) ?? null;
  const older = (l: Local) => l.keys.filter((k) => k.id !== l.current).map(rootKey);
  /** The key added to what this device has: never over another with its id. */
  const withKey = (l: Local, id: string, root: Bytes): Local => {
    const there = l.keys.find((k) => k.id === id);
    if (there && there.root !== b64url(root)) throw new KeysError("mismatch", { message: "two different keys under one id" });
    return there ? l : { ...l, keys: [...l.keys, { id, root: b64url(root) }] };
  };
  /** A key the app brought, when the account went another way: it may have sealed something, so it stays, once. */
  const beside = (l: Local, id: string, root: Bytes): Local => (l.keys.some((k) => k.root === b64url(root)) ? l : withKey(l, id, root));

  // MARK: The server

  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> => {
    let r: Awaited<ReturnType<KeyCall>>;
    try {
      r = await o.server(method, path, body);
    } catch (cause) {
      throw new KeysError("offline", { cause });
    }
    const json = r.body && typeof r.body === "object" ? (r.body as Record<string, unknown>) : null;
    if (r.status >= 200 && r.status < 300) {
      if (json) return json;
      throw new KeysError("bad_response", { status: r.status });
    }
    throw new KeysError(typeof json?.error === "string" ? json.error : `http_${r.status}`, { status: r.status, retryAfter: r.retryAfter });
  };
  const checked = (v: unknown): Status => {
    const s = readStatus(v);
    // Another account's session, or the same id written another way: sealing with it would leave a copy no other device opens.
    if (s.userId !== userId) throw new KeysError("other_user", { message: "the server's session is of another user id than the one these keys were made for" });
    return s;
  };
  const look = async (): Promise<Status> => {
    try {
      return checked(await call("GET", ""));
    } catch (e) {
      // A 404 from a gateway, a 400, a page that isn't JSON: the server wasn't read, whatever it was.
      if (!(e instanceof KeysError) || e.passing || STOPS.includes(e.reason)) throw e;
      throw new KeysError(e.reason, { status: e.status, passing: true, cause: e });
    }
  };

  const isRoot = async (root: Bytes, k: { keyId: string; check: string }) => (await checkOf(await rootProof(root, { userId, keyId: k.keyId }))) === k.check;
  const proofOf = async (root: Bytes, keyId: string) => b64url(await rootProof(root, { userId, keyId }));

  // MARK: The person's cloud

  interface Found {
    /** Against the copies of the account's key. */
    seen: HalvesSeen;
    /** Every half that could be read. */
    halves: Half[];
    /** Those that are of a copy the server has, of the account's key or of one given up, proven by the copy's check. */
    fitting: Half[];
  }
  /** The halves there, and how they stand against the copies the server has. Nothing is released to find out. */
  const halvesOf = async (s: Status): Promise<Found> => {
    if (!cloud) return { seen: { state: "no-store" }, halves: [], fitting: [] };
    let entries: { id: string; text: string }[];
    try {
      entries = await cloud.list(await account);
    } catch {
      return { seen: { state: "unreadable" }, halves: [], fitting: [] };
    }
    const halves: Half[] = [];
    const fitting: Half[] = [];
    for (const e of entries) {
      const h = await readHalf(e.text);
      if (!h) continue;
      halves.push(h);
      const copy = [s.key, ...s.givenUp].find((k) => k?.keyId === h.keyId)?.copies.find((c) => c.id === h.id && c.version === h.version);
      // The right names with another half would look like a way back that isn't: the check tells.
      if (copy && (await checkOf(await halfProof(h.personal, { userId, keyId: h.keyId, id: h.id }))) === copy.check) fitting.push(h);
    }
    const matching = fitting.filter((h) => h.keyId === s.key?.keyId).map((h) => h.id);
    return { seen: { state: "read", matching, others: halves.length - matching.length, damaged: entries.length - halves.length }, halves, fitting };
  };

  /** A half put in the cloud and read back from it: `there` to the letter, `unseen` when it was taken but doesn't show yet, `refused`. */
  const place = async (copy: MadeCopy): Promise<"there" | "unseen" | "refused"> => {
    if (!cloud) return "refused";
    const tag = await account;
    try {
      await cloud.add(tag, { id: copy.id, text: copy.entry });
    } catch {
      return "refused";
    }
    try {
      return (await cloud.list(tag)).some((e) => e.id === copy.id && e.text === copy.entry) ? "there" : "unseen";
    } catch {
      return "unseen";
    }
  };
  /**
   * Takes a half back out of the cloud. Only one whose copy the server just said it doesn't have: one it refused, or
   * destroyed. When it isn't sure, the half stays: it opens nothing alone, and `strays` clears it in a week.
   */
  const takeOut = async (id: string): Promise<void> => {
    try {
      await cloud?.remove(await account, id);
    } catch {
      // It stays, then.
    }
  };

  const newCopy = async (root: Bytes, keyId: string, version: number, madeAt: number): Promise<MadeCopy> => {
    const [id, personal, server] = [newId(), newKey(), newKey()];
    const p = { userId, keyId, id, version };
    return {
      id,
      version,
      place: cloud!.place,
      entry: await writeHalf({ keyId, id, version, madeAt, personal }),
      half: b64url(server),
      proof: b64url(await halfProof(personal, p)),
      sealed: await sealWithHalves(root, personal, server, p),
    };
  };
  const wire = ({ id, place: at, half, proof, sealed }: MadeCopy) => ({ id, place: at, half, proof, sealed });

  /** What the server says it kept, opened with the half the cloud gave back: only then is the copy counted on. */
  const prove = async (kept: unknown, copy: MadeCopy, keyId: string, root: Bytes): Promise<void> => {
    const k = kept as { half?: unknown; sealed?: unknown } | null;
    const [mine, server] = [await readHalf(copy.entry), fromB64url(k?.half, KEY_BYTES)];
    const opened = mine && server && typeof k?.sealed === "string" ? await openWithHalves(k.sealed, mine.personal, server, { userId, keyId, id: copy.id, version: copy.version }) : null;
    if (!opened || !same(opened, root)) throw new KeysError("bad_response", { message: "the server kept something else than the copy it was given" });
  };

  // MARK: Making a key, and copies of it

  /**
   * The key being made, taken to the server: its half in the cloud first, so a copy the server has is one that opens.
   * Only called while the server doesn't have the key.
   */
  const commitKey = async (l: Local): Promise<{ local: Local; status: Status }> => {
    let m = l.making as Extract<Making, { what: "key" }>;
    const root = fromB64url(m.root, KEY_BYTES)!;
    if (m.copy && (await place(m.copy)) !== "there") {
      // Nowhere to put it now: the key goes without a copy, and one is added at the next start.
      m = { ...m, copy: null };
      l = await save({ ...l, making: m });
    }
    let answer: Record<string, unknown>;
    try {
      answer = await call("POST", "/key", { keyId: m.keyId, proof: await proofOf(root, m.keyId), copy: m.copy && wire(m.copy), code: null, replaces: m.replaces });
    } catch (e) {
      // Refused: this one is over. A conflict isn't said to be until the server is looked at again.
      if (e instanceof KeysError && REFUSED.includes(e.reason) && e.reason !== "conflict") {
        if (m.copy) await takeOut(m.copy.id);
        await save({ ...(m.brought ? beside(l, m.keyId, root) : l), making: null });
      }
      throw e;
    }
    if (m.copy) await prove(answer.copy, m.copy, m.keyId, root);
    const status = checked(answer.status);
    return { local: await save({ ...withKey(l, m.keyId, root), current: m.keyId, making: null }), status };
  };

  const makeKey = async (l: Local, s: Status, k: { id: string; root: Bytes; brought: boolean; replaces: string | null }) => {
    const copy = cloud ? await newCopy(k.root, k.id, 1, s.now) : null;
    return commitKey(await save({ ...l, making: { what: "key", keyId: k.id, root: b64url(k.root), brought: k.brought, replaces: k.replaces, copy } }));
  };

  /** The copy being made, taken to the server. Sent twice, it is answered the same: what the server kept, to be proven. */
  const commitCopy = async (l: Local): Promise<{ local: Local; status: Status }> => {
    const m = l.making as Extract<Making, { what: "copy" }>;
    const root = fromB64url(l.keys.find((k) => k.id === m.keyId)!.root, KEY_BYTES)!;
    const at = await place(m.copy);
    if (at !== "there") {
      // One that was taken but doesn't show yet is waited for: the next start goes on with this same copy.
      if (at === "refused") await save({ ...l, making: null });
      throw new KeysError("personal_failed", { message: "the half couldn't be put in the person's cloud" });
    }
    let answer: Record<string, unknown>;
    try {
      answer = await call("POST", "/copies", { keyId: m.keyId, proof: await proofOf(root, m.keyId), version: m.copy.version, copy: wire(m.copy), end: m.end, when: m.when });
    } catch (e) {
      if (e instanceof KeysError && REFUSED.includes(e.reason)) {
        await takeOut(m.copy.id);
        await save({ ...l, making: null });
      }
      throw e;
    }
    await prove(answer.copy, m.copy, m.keyId, root);
    return { local: await save({ ...l, making: null }), status: checked(answer.status) };
  };

  /** A copy with new halves, beside the others; those in `end` go. Tried again over what another device changed meanwhile. */
  const addCopy = async (l: Local, s: Status, end: string[] | "all", when: "later" | "now"): Promise<{ local: Local; status: Status }> => {
    const keyId = s.key!.keyId;
    const root = fromB64url(l.keys.find((k) => k.id === keyId)!.root, KEY_BYTES)!;
    for (let i = 1; ; i += 1) {
      const copy = await newCopy(root, keyId, s.key!.version + 1, s.now);
      l = await save({ ...l, making: { what: "copy", keyId, copy, end, when } });
      try {
        return await commitCopy(l);
      } catch (e) {
        if (!(e instanceof KeysError) || e.reason !== "conflict" || i === TRIES) throw e;
        [l, s] = [await load(), await look()];
        if (s.key?.keyId !== keyId) throw e;
      }
    }
  };

  /**
   * Finishes what a start before this one left halfway, or drops it when the account went another way. A copy that
   * can't be finished now stays under way for the next start: a key in hand never waits for it.
   */
  const settle = async (l: Local, s: Status): Promise<{ local: Local; status: Status }> => {
    for (let i = 1; l.making && i <= TRIES; i += 1) {
      const m = l.making;
      try {
        if (m.what === "copy") {
          const mine = s.key?.keyId === m.keyId;
          // Sent again even when it is there: only the answer says what was kept, and nobody has seen it.
          if (mine && (s.key!.copies.some((c) => c.id === m.copy.id) || s.key!.version === m.copy.version - 1)) {
            ({ local: l, status: s } = await commitCopy(l));
          } else {
            await takeOut(m.copy.id);
            l = await save({ ...l, making: null });
          }
          continue;
        }
        const root = fromB64url(m.root, KEY_BYTES)!;
        let there: KeyStatus | null = null;
        for (const k of [s.key, ...s.givenUp]) if (k && !there && (await isRoot(root, k))) there = k;
        if (there) {
          // It got there, and only the answer was lost: from here on the key is this device's, and its copy is proven
          // like any other. Or another device brought the same key first, under an id of its own.
          const [own, copy] = [there === s.key, there.keyId === m.keyId ? m.copy : null];
          l = await save({
            ...withKey(l, there.keyId, root),
            current: own ? there.keyId : null,
            making: own && copy ? { what: "copy", keyId: there.keyId, copy, end: [], when: "later" } : null,
          });
        } else if (m.replaces === null && s.key === null) {
          ({ local: l, status: s } = await commitKey(l));
        } else {
          // Another device's key got there first; or this was a start over that never reached the server, which is asked
          // for again or not at all. A key made here was never handed out.
          if (m.copy) await takeOut(m.copy.id);
          l = await save({ ...(m.brought ? beside(l, m.keyId, root) : l), making: null });
        }
      } catch (e) {
        if (!(e instanceof KeysError)) throw e;
        if (e.reason !== "conflict") {
          if (m.what === "key" || STOPS.includes(e.reason) || e.reason === "storage_failed") throw e;
          return { local: await load(), status: s };
        }
        [l, s] = [await load(), await look()];
      }
    }
    // The server says one thing and answers another, time after time. The key stays under way, the same one, and no
    // other is made on top of it.
    if (l.making?.what === "key") throw new KeysError("conflict", { status: 409, passing: true });
    return { local: l, status: s };
  };

  // MARK: Opening

  /** The keys behind those halves: each half's copy asked for with the proof of holding it, and opened with both. */
  const release = async (s: Status, halves: Half[]): Promise<{ id: string; root: Bytes }[]> => {
    const asked = halves.slice(0, MAX_ASKED);
    const answer = await call("POST", "/release", {
      copies: await Promise.all(asked.map(async (h) => ({ id: h.id, proof: b64url(await halfProof(h.personal, { userId, keyId: h.keyId, id: h.id })) }))),
      codes: [],
    });
    const got = list(answer.copies) ?? [];
    const out: { id: string; root: Bytes }[] = [];
    for (const h of asked) {
      const c = got.find((x) => x.id === h.id);
      const server = fromB64url(c?.half, KEY_BYTES);
      if (!server || typeof c?.sealed !== "string") continue;
      // Every field but half B and the seal is the half's own, from the person's cloud: the server can't say which copy this is.
      const root = await openWithHalves(c.sealed, h.personal, server, { userId, keyId: h.keyId, id: h.id, version: h.version });
      const key = [s.key, ...s.givenUp].find((k) => k?.keyId === h.keyId);
      if (root && key && (await isRoot(root, key)) && !out.some((k) => k.id === h.keyId)) out.push({ id: h.keyId, root });
    }
    return out;
  };

  /** The key is here. Its copies are looked after too, but nothing that goes wrong with them may stand in its way. */
  const ready = async (l: Local, s: Status | null, how: Extract<Opened, { state: "open" }>["how"], found?: Found): Promise<Opened> => {
    let personal: Extract<Opened, { state: "open" }>["personal"] = cloud ? "failed" : "none";
    if (s?.key && cloud) {
      try {
        const { seen, halves } = found ?? (await halvesOf(s));
        // One under way is finished before another is made, or a cloud that is slow to show them would fill up.
        const next = l.making ? "leave" : copyStep({ halves: seen, copies: s.key.copies, now: s.now });
        if (next === "add") ({ local: l, status: s } = await addCopy(l, s, [], "later"));
        if (next !== "leave") {
          personal = next === "add" ? "added" : "kept";
          // A copy works, so the halves that open nothing any more can go: those of this account's keys. One of a key
          // this server never had may be another server's, that has the same people: it isn't this one's to judge.
          const keys = [s.key, ...s.givenUp].filter((k) => k !== null);
          const mine = halves.filter((h) => keys.some((k) => k.keyId === h.keyId));
          for (const id of strays(mine, keys.flatMap((k) => k.copies.map((c) => c.id)), s.now)) await takeOut(id);
        }
      } catch (e) {
        if (!(e instanceof KeysError) || e.reason === "storage_failed") throw e;
        l = await load();
      }
    }
    return { state: "open", key: rootKey(held(l)!), how, checked: s !== null, personal, code: s ? s.key?.code != null : null, older: older(l) };
  };

  const decide = async (l: Local, s: Status, how: { create: boolean; adopt: Bytes | null }): Promise<Opened> => {
    const mine = held(l);
    const root = mine ? fromB64url(mine.root, KEY_BYTES)! : how.adopt;
    const found = await halvesOf(s);
    const { seen, fitting } = found;
    const here = !root ? "none" : s.key && (await isRoot(root, s.key)) ? "same" : "other";
    // The account went on to a key this device doesn't have: from now on the one here is an earlier one, whatever comes next.
    if (mine && s.key && here === "other") l = await save({ ...l, current: null });
    const next = step({ here, account: s.key ? "key" : "none", halves: seen, create: how.create });
    switch (next.do) {
      case "use": {
        const id = s.key!.keyId;
        if (l.current !== id) l = await save({ ...withKey(l, id, root!), current: id });
        return ready(l, s, mine ? "here" : "adopted", found);
      }
      case "publish": {
        // The server lost it, or the app brings one. A key that had an id keeps it: what it sealed names it.
        const made = await makeKey(l, s, { id: mine?.id ?? newId(), root: root!, brought: true, replaces: null });
        return ready(made.local, made.status, mine ? "here" : "adopted");
      }
      case "create": {
        const made = await makeKey(l, s, { id: newId(), root: newKey(), brought: false, replaces: null });
        return ready(made.local, made.status, "created");
      }
      case "empty":
        return { state: "empty" };
      case "release": {
        // The account's own first; those of keys given up come along if there is room.
        const own = (h: Half) => next.copies.includes(h.id);
        const opened = await release(s, [...fitting.filter(own), ...fitting.filter((h) => !own(h))]);
        for (const k of opened) l = withKey(l, k.id, k.root);
        if (opened.some((k) => k.id === s.key!.keyId)) return ready(await save({ ...l, current: s.key!.keyId }), s, "restored", found);
        if (opened.length) l = await save(l);
        return { state: "locked", why: "mismatch", code: s.key!.code !== null, older: older(l) };
      }
      case "locked":
        return { state: "locked", why: next.why, code: s.key!.code !== null, older: older(l) };
      case "wait":
        // Only when the server can't be read, and it was.
        throw new KeysError("offline");
    }
  };

  /**
   * Runs `work` with what this device has and what the server says, and turns what can't be done now into a state. When
   * another device changes the account in between, `again` runs over what that left (`work` itself unless told). With
   * `inHand`, a server that can't be read leaves the key this device has, unchecked.
   */
  const opening = (work: (l: Local, s: Status) => Promise<Opened>, { again = work, inHand = false } = {}): Promise<Opened> =>
    alone(async () => {
      try {
        let { local, status } = await settle(await load(), await look());
        for (let i = 1; ; i += 1) {
          try {
            return await (i === 1 ? work : again)(local, status);
          } catch (e) {
            if (!(e instanceof KeysError) || e.reason !== "conflict") throw e;
            if (i === TRIES) throw new KeysError("conflict", { status: e.status, passing: true, cause: e });
            ({ local, status } = await settle(await load(), await look()));
          }
        }
      } catch (e) {
        if (!(e instanceof KeysError)) throw e;
        const l = e.reason === "storage_failed" ? EMPTY : await load();
        if (e.reason === "reauth_needed") return { state: "sign-in", older: older(l) };
        if (!e.passing) throw e;
        const next = step({ here: inHand && held(l) ? "other" : "none", account: "unknown", halves: { state: "unreadable" }, create: false });
        return next.do === "use" ? ready(l, null, "here") : { state: "later", reason: e.reason, retryAfter: e.retryAfter, older: older(l) };
      }
    });

  /** For what needs the account's key on this device: it, and the server's status. */
  const withRoot = async (): Promise<{ local: Local; status: Status; key: KeyStatus; root: Bytes }> => {
    const { local, status } = await settle(await load(), await look());
    const mine = held(local);
    const root = mine && fromB64url(mine.root, KEY_BYTES);
    if (!root || !status.key || !(await isRoot(root, status.key))) throw new KeysError("no_key", { message: "this device doesn't have the account's key: open() first" });
    return { local, status, key: status.key, root };
  };

  return {
    open: ({ create = true, adopt } = {}) => {
      if (adopt && adopt.length !== KEY_BYTES) throw new TypeError("a root key is 32 bytes");
      return opening((l, s) => decide(l, s, { create, adopt: adopt ? new Uint8Array(adopt) : null }), { inHand: true });
    },

    async restore(typed) {
      const read = await readCode(typed);
      if (!read.ok) throw new KeysError(read.reason);
      return opening(async (l, s) => {
        const keys = [s.key, ...s.givenUp].filter((k): k is KeyStatus & { code: NonNullable<KeyStatus["code"]> } => !!k?.code).slice(0, MAX_ASKED);
        if (!keys.length) throw new KeysError("no_code", { message: "the account has no recovery code" });
        const at = (k: (typeof keys)[number]) => ({ userId, keyId: k.keyId, id: k.code.id, version: k.code.version });
        const answer = await call("POST", "/release", {
          copies: [],
          codes: await Promise.all(keys.map(async (k) => ({ id: k.code.id, proof: b64url(await codeProof(read.symbols, at(k))) }))),
        });
        const got = list(answer.codes) ?? [];
        const opened: string[] = [];
        for (const k of keys) {
          const sealed = got.find((c) => c.id === k.code.id)?.sealed;
          const root = typeof sealed === "string" ? await openWithCode(sealed, read.symbols, at(k)) : null;
          if (!root || !(await isRoot(root, k))) continue;
          opened.push(k.keyId);
          l = withKey(l, k.keyId, root);
        }
        if (!opened.length) throw new KeysError("code_wrong", { message: "no key of the account opens with this code" });
        const own = s.key && opened.includes(s.key.keyId) ? s.key.keyId : null;
        l = await save(own ? { ...l, current: own } : l);
        // The code of a key given up opens that one, kept beside; the account's own is still to be opened another way.
        return own ? ready(l, s, "code") : decide(l, s, { create: false, adopt: null });
      });
    },

    async newCode() {
      const symbols = newSymbols();
      return {
        code: await writeCode(symbols),
        save: () =>
          alone(async () => {
            for (let i = 1; ; i += 1) {
              const { key, root } = await withRoot();
              const p = { userId, keyId: key.keyId, id: newId(), version: key.version + 1 };
              const code = { id: p.id, proof: b64url(await codeProof(symbols, p)), sealed: await sealWithCode(root, symbols, p) };
              try {
                checked((await call("POST", "/code", { keyId: p.keyId, proof: await proofOf(root, p.keyId), version: p.version, code })).status);
                return;
              } catch (e) {
                if (!(e instanceof KeysError) || e.reason !== "conflict" || i === TRIES) throw e;
              }
            }
          }),
      };
    },

    rotate: ({ everywhere = false, now = false } = {}) =>
      alone(async () => {
        const { local, status } = await withRoot();
        const { seen, fitting } = await halvesOf(status);
        if (seen.state !== "read") throw new KeysError("personal_failed", { message: "the person's cloud can't be read now" });
        const after = await addCopy(local, status, everywhere ? "all" : seen.matching, now ? "now" : "later");
        const left = [after.status.key!, ...after.status.givenUp].flatMap((k) => k.copies.map((c) => c.id));
        // The halves whose other half was destroyed just now: they open nothing.
        for (const h of fitting) if (!left.includes(h.id)) await takeOut(h.id);
      }),

    startOver: (key) => {
      const root = key ? new Uint8Array(key.bytes) : newKey();
      if (root.length !== KEY_BYTES) throw new TypeError("a root key is 32 bytes");
      // If another device changes the key meanwhile, what it left is opened like any other: never given up in its turn.
      const asIs = (l: Local, s: Status) => decide(l, s, { create: false, adopt: null });
      return opening(async (l, s) => {
        if (key && s.key && (await isRoot(root, s.key))) return asIs(await save({ ...withKey(l, s.key.keyId, root), current: s.key.keyId }), s);
        const back = key && s.givenUp.find((k) => k.keyId === key.id);
        if (back && s.key) {
          const id = back.keyId;
          const answer = await call("POST", "/key", { keyId: id, proof: await proofOf(root, id), copy: null, code: null, replaces: s.key.keyId });
          return ready(await save({ ...withKey(l, id, root), current: id }), checked(answer.status), "here");
        }
        const made = await makeKey(l, s, { id: newId(), root, brought: !!key, replaces: s.key?.keyId ?? null });
        return ready(made.local, made.status, key ? "adopted" : "created");
      }, { again: asIs });
    },

    openOlder: () =>
      alone(async () => {
        let { local, status } = await settle(await load(), await look());
        const wanted = (await halvesOf(status)).fitting.filter((h) => h.keyId !== status.key?.keyId && !local.keys.some((k) => k.id === h.keyId));
        if (wanted.length) {
          for (const k of await release(status, wanted)) local = withKey(local, k.id, k.root);
          await save(local);
        }
        return older(local);
      }),

    status: () => alone(look),

    forget: ({ evenIfLast = false } = {}) =>
      alone(async () => {
        if (!evenIfLast) {
          const local = await load();
          if (local.keys.length || local.making) {
            const status = await look().catch(() => null);
            if (!status || local.making) return false;
            const { fitting } = await halvesOf(status);
            const back = (id: string) => fitting.some((h) => h.keyId === id) || [status.key, ...status.givenUp].some((k) => k?.keyId === id && k.code !== null);
            if (!local.keys.every((k) => back(k.id))) return false;
          }
        }
        await save(EMPTY);
        return true;
      }),

    erase: () =>
      alone(async () => {
        await save(EMPTY);
        if (!cloud) return;
        try {
          const tag = await account;
          for (const { id } of await cloud.list(tag)) await cloud.remove(tag, id);
        } catch (cause) {
          // They open nothing any more: the server destroyed the other halves.
          throw new KeysError("personal_failed", { message: "the halves couldn't be taken out of the person's cloud now", cause });
        }
      }),
  };
}
