/**
 * The device's side: makes the root key, puts one half of what seals it in the person's cloud and the other on the
 * server, brings the key back on a new device, and keeps a way back open without ever closing the only one. The Swift
 * and Kotlin clients are this one, rule for rule; in TypeScript it is what the tests run, and what a web app opens the
 * key with, from its recovery code.
 *
 *   const keys = createKeys({ userId, server: httpKeys({ url, headers }), device, personal });
 *   const r = await keys.open({ create: true });
 *   if (r.state === "open") seal(await r.key.derive("documents"));
 *
 * The calls of every client made with the same `device` wait for each other. Only a key that is on the device already
 * doesn't wait for anything: `open()` hands it over at once, and asks the server and the cloud meanwhile (`check`).
 */

import { b64url, fromB64url, same, type Bytes } from "./bytes.ts";
import { newSymbols, readCode, writeCode } from "./code.ts";
import {
  accountTag, appKey, checkOf, codeProof, halfProof, isId, isUserId, isVersion, KEY_BYTES, keyId, newId, newKey, openWithCode, openWithHalves,
  readHalf, rootProof, sealWithCode, sealWithHalves, writeHalf, type Half,
} from "./format.ts";
import { EMPTY, readLocal, type HeldKey, type Local, type MadeCopy, type MakingCopy, type MakingKey } from "./local.ts";
import type { PersonalStore } from "./personal.ts";
import { copyStep, follow, goesOn, stands, step, strays, underWay, type HalvesSeen, type LockedReason } from "./rules.ts";
import type { KeyStatus, Status } from "./server.ts";

export { readCode, type CodeProblem } from "./code.ts";
export { memoryPersonal, PersonalStoreError, type PersonalEntry, type PersonalProblem, type PersonalStore } from "./personal.ts";
export type { LockedReason } from "./rules.ts";
export type { KeyStatus, Status } from "./server.ts";

/** Where the root key is kept on this device: one text for the account, which opens everything, so somewhere only this app reads. */
export interface DeviceStore {
  /** What `write` kept, or null. Throws when it can't be read now: that is never "no key". */
  read(): Promise<string | null>;
  write(text: string | null): Promise<void>;
  /**
   * Runs `work` while nobody else with this store runs theirs: two tabs of a page would write over each other's key. Leave
   * it out where the platform has a lock of its own for that (`navigator.locks`: a page on https, and all its tabs), and it
   * is used. Where there is none it has to be said: a lock of yours, or null when nobody else opens this store. Node's own
   * reach one process only: give a store that two of them share a lock of its own.
   */
  alone?: ((work: () => Promise<void>) => Promise<unknown>) | null;
}

/** Whose turn it is with each store. */
const turns = new WeakMap<DeviceStore, Promise<unknown>>();
/** The platform's own locks, which every tab of a page shares; undefined where it has none. */
const platformLocks = () => (globalThis as { navigator?: { locks?: { request(name: string, work: () => Promise<void>): Promise<unknown> } } }).navigator?.locks;

/** A device store in memory, for tests. */
export function memoryDevice(text: string | null = null): DeviceStore & { text: string | null } {
  return {
    text,
    alone: null,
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
    const signal = AbortSignal.timeout(o.timeoutMs ?? 15_000);
    // The app's own session may need the network to renew itself, and hang there: it is waited for no longer than the rest.
    const late = new Promise<never>((_, no) => signal.addEventListener("abort", () => no(signal.reason), { once: true }));
    late.catch(() => undefined);
    const headers = new Headers(await Promise.race([o.headers?.(), late]));
    headers.set("accept", "application/json");
    if (body !== undefined) headers.set("content-type", "application/json");
    const res = await (o.fetch ?? fetch)(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      // An address that moved is a setting to fix, not one to follow with a half in hand.
      redirect: "manual",
      signal,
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
  /** Keep it beside what the key seals: after a start over, it says which key opens what. It comes from the key, so it is the same everywhere. */
  id: string;
  /** The 32 bytes. An app that brought its own key (`adopt`) uses them as they are; a new one takes `derive`. */
  bytes: Uint8Array;
  /** A 32-byte key for one use of the app's, by its name. */
  derive(name: string): Promise<Uint8Array>;
}

/** A key that isn't the account's, or isn't any more: one it had before somebody started over, or the app's own, when the account has another. */
export interface OlderKey {
  id: string;
  /** The key itself, when this device has it: to open what it sealed, or to make it the account's again (`takeBack`). */
  key: RootKey | null;
  /**
   * Until when the server can still bring it back (milliseconds, its clock): after that it is gone for good. Null when it
   * can't, or wasn't asked: with `key` here, this device may be the only place that has it. Null too for the server's own
   * key, when it has never heard of the one in use here (`problem`, below): nobody has given that one up.
   */
  until: number | null;
  /** Its half is in this cloud: `openOlder()` opens it. */
  half: boolean;
  /** It has a recovery code: `restore(code)` opens it. */
  code: boolean;
}

/** The half in the person's cloud: it opens a copy (`kept`), one was put there now (`added`), it couldn't be read or written now (`failed`), it wasn't looked at (`unknown`), or there is no such cloud (`none`). */
export type Personal = "kept" | "added" | "failed" | "none" | "unknown";

export type Opened =
  | {
      state: "open";
      key: RootKey;
      /** `here`: it was on this device. `restored`: both halves were there. `code`: the recovery code. `adopted`: the app's own key, now the account's. */
      how: "here" | "created" | "adopted" | "restored" | "code";
      /** The server says that this is the account's key. False when it wasn't asked yet (`check`) or couldn't be (`problem`). */
      checked: boolean;
      /**
       * What is wrong on the server's side, when something is: `offline`, `unauthorized` (sign in again; the key works
       * meanwhile), any other reason why it couldn't be asked, or `behind`: it isn't where this device left it, so a
       * backup was put in its place, or it is another. With `checked` false too, that one has never heard of this key, and
       * has another for the account, the first of `older`. Go on with this one, and don't give the other up without having
       * opened it: the right server may come back (README, `behind`).
       */
      problem: string | null;
      personal: Personal;
      /** Why `personal` is `failed`: the cloud's own reason (`refused`, `unavailable`, `terms`, `full`…), `timeout` when it didn't answer, `pending` when it took the half and doesn't show it yet, or the server's. */
      personalProblem: string | null;
      /**
       * Whether the person has the account's recovery code, for all this device knows: offer one when false. The server may
       * have none, another than the last one this device heard of, or one it never heard the end of saving. Null when nobody
       * knows.
       */
      code: boolean | null;
      /**
       * The account's other keys: those here, and those that can still be brought back, the last one given up first. Before
       * them all, the server's own, when it has never heard of the one in use here.
       */
      older: OlderKey[];
      /**
       * When the key was on this device, it is handed over at once and the server and the cloud are asked meanwhile: this
       * is what they say, as another `Opened`. It goes on whether or not it is waited for, and rejects as `open()` does.
       */
      check: Promise<Opened> | null;
    }
  | {
      /** The account has a key this device can't open by itself. */
      state: "locked";
      why: LockedReason;
      /** `behind`, as above. */
      problem: string | null;
      /** With `no-store`: why the cloud can't be used, as above. */
      personalProblem: string | null;
      /** A recovery code opens one of the account's keys: its own, or one in `older`. Ask for it. */
      code: boolean;
      older: OlderKey[];
    }
  /** The server wants somebody who has just signed in, or any session at all: sign in again, then the same call. */
  | { state: "sign-in"; older: OlderKey[] }
  /**
   * Not now: no network, a server that failed, too many tries (`retryAfter`, seconds), or another device that is making the
   * account's first key right now (`under_way`). A start over may still have got there; this device has its key if so.
   */
  | { state: "later"; reason: string; retryAfter: number | null; older: OlderKey[] }
  /** The account has no key, and it was told not to make one. */
  | { state: "empty"; older: OlderKey[] };

/** What `forget()` did. */
export type Forgotten =
  | { done: true }
  /** Nothing: this device would have been the last to have these keys, by their ids. None in the list when the server or the cloud couldn't be asked. */
  | { done: false; last: string[] };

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

/** What the server says of the account or of the session, rather than of itself: never taken for a failure to read it. */
const STOPS = ["unauthorized", "gone", "other_user"];

export interface KeysOptions {
  /**
   * The person's id: the same text the server's `authorize` gives, letter for letter (a UUID in lower case, on every
   * platform), and for ever: with another one, neither the cloud nor the recovery code opens anything.
   */
  userId: string;
  server: KeyCall;
  /** Where this device keeps the key: one store for this account. */
  device: DeviceStore;
  /** The person's own cloud; null, said on purpose, where there is none (a browser). */
  personal: PersonalStore | null;
  /** Tells apart two servers with the same people and the same cloud: give a test build that talks to another one its own (`staging`). */
  namespace?: string;
  /** How long a cloud that doesn't answer is waited for (20 seconds). */
  patienceMs?: number;
}

export interface Keys {
  /**
   * The account's key on this device: the one it holds, at once; or brought back with both halves; or the account's
   * first. Call it at each start and after each sign-in. It never makes a key for an account that has one, nor for one
   * whose cloud has a half of one.
   *
   * `create`: whether a first key may be made. False when the app knows that the account has sealed data already: a
   * server that lost its table looks like a person's first day. `adopt`: a 32-byte key the app already has on this
   * device, to be the account's root key; when the account has another, it comes back in `older`. Only a random one:
   * what the server and the cloud keep to recognize it would let them guess a key that came from a password.
   */
  open(o: { create: boolean; adopt?: Uint8Array }): Promise<Opened>;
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
   * `now`: they go at once, for a half that is in somebody else's hands; with both, so does what the server keeps of the
   * older keys this device has. The new half may not have left this device yet, so without a recovery code `now` is
   * refused (`no_code`), unless `withoutCode` says that it is known.
   */
  rotate(o?: { everywhere?: boolean; now?: boolean; withoutCode?: boolean }): Promise<void>;
  /**
   * A new key for the account, when its own can't be opened any more. What that one sealed stays sealed: ask first. The
   * server keeps it for 30 days, and until then it can be brought back.
   */
  startOver(): Promise<Opened>;
  /**
   * Makes this key the account's again, in place of the one it has, which is given up in its turn: one of `older`, or the
   * app's own 32 random bytes.
   */
  takeBack(key: Pick<RootKey, "bytes">): Promise<Opened>;
  /** Opens the keys in `older` whose half is in this cloud, and answers as `open()` does, with them there. */
  openOlder(): Promise<Opened>;
  /** What the server has: the copies and where their halves are, the recovery code's date. */
  status(): Promise<Status>;
  /**
   * Takes the key off this device (a sign-out), unless it would be the last to have one: only the account's key, with a
   * copy in use whose half is in this cloud or with its recovery code, can be had again. While the server isn't the one
   * this device knew (`behind`), it counts only on those that that one had. **Look at the answer**: it may have done
   * nothing. `evenIfLast` does it all the same.
   */
  forget(o?: { evenIfLast?: boolean }): Promise<Forgotten>;
  /**
   * After the account was deleted: takes the key off this device, and every half under this account's name out of this
   * cloud (another server's too, if it has the same people and wasn't given a `namespace` of its own). At a sign-out it is
   * `forget()`, never this.
   *
   * `confirmed`: your server has answered that the account is deleted. Say true only then: a session that ended is also
   * what is left when a deletion didn't go through. When false, the only word that will do is this server's own, `gone`;
   * a session that ended is thrown (`unauthorized`). Either way it throws `not_deleted`, with nothing done, while the
   * server has a key of the account's.
   */
  erase(o: { confirmed: boolean }): Promise<void>;
}

interface Known {
  local: Local;
  status: Status;
}

/** What a new copy takes the place of. Only the call that asked for it does: finishing one later ends nothing. */
interface Ending {
  end: string[] | "all";
  when: "later" | "now";
  /** The proofs of the keys given up that go with it. */
  drop: string[];
}

const NOTHING: Ending = { end: [], when: "later", drop: [] };
/** Tries at a change another device got ahead of. */
const TRIES = 4;
/** What one release may ask for. */
const MAX_ASKED = 8;
/** Codes sent and never answered that a device remembers of a key. */
const MAX_UNANSWERED = 64;
const DAY = 86_400_000;

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const list = (v: unknown): Record<string, unknown>[] | null => (Array.isArray(v) && v.every((x) => x && typeof x === "object") ? v : null);
const keysOf = (s: Status): KeyStatus[] => (s.key ? [s.key, ...s.givenUp] : s.givenUp);

/** The server's status, checked: anything else is an answer that says nothing, never "no key". */
function readStatus(v: unknown): Status {
  const s = v as Status | null;
  const key = (k: unknown): boolean => {
    const x = k as KeyStatus | null;
    return !!x && isId(x.keyId) && isVersion(x.version) && isNumber(x.since)
      && !!list(x.copies)?.every((c) => isId(c.id) && isVersion(c.version) && isNumber(c.createdAt) && fromB64url(c.check, 32) !== null && (c.endsAt === null || isNumber(c.endsAt)))
      && (x.code === null || (isId(x.code?.id) && isVersion(x.code.version) && isNumber(x.code.createdAt)));
  };
  if (!s || typeof s !== "object" || typeof s.userId !== "string" || !isNumber(s.now) || !isNumber(s.change) || !(s.key === null || key(s.key)) || !list(s.givenUp)?.every(key) || !Array.isArray(s.marks) || !Array.isArray(s.ended) || !Array.isArray(s.endedKeys)) {
    throw new KeysError("bad_response", { message: "the answer isn't a direct-keys server's" });
  }
  return s;
}

/** An error with the word that tells the app what it was. */
const saying = (reason: string, message: string) => Object.assign(new Error(message), { reason });
/** Why a cloud didn't do what it was asked, in its own word. */
const wordOf = (e: unknown): string => {
  const reason = (e as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" ? reason : "failed";
};

export function createKeys(o: KeysOptions): Keys {
  const { userId } = o;
  if (!isUserId(userId)) throw new TypeError("a user id is 1 to 256 bytes of text");
  if (o.personal === undefined) throw new TypeError("direct-keys: say where the person's half goes (personal), or null for nowhere");
  const cloud = o.personal;
  const account = accountTag(o.namespace ?? "default", userId);
  const locks = platformLocks();
  if (o.device.alone === undefined && !locks) throw new TypeError("direct-keys: this platform has no navigator.locks, so two tabs would write over each other's key: give the device store `alone`, or null when nobody else opens it");
  const lock = o.device.alone === undefined ? async (work: () => Promise<void>) => locks!.request(`direct-keys/${await account}`, work) : o.device.alone;
  const patienceMs = o.patienceMs ?? 20_000;

  // One thing at a time with a store, however many clients the app made for it: what one is about to write is what it read.
  const alone = <T>(work: () => Promise<T>): Promise<T> => {
    const turn = () => (lock ? new Promise<T>((yes, no) => void lock.call(o.device, () => work().then(yes, no)).catch(no)) : work());
    const next = (turns.get(o.device) ?? Promise.resolve()).then(turn);
    turns.set(o.device, next.catch(() => undefined));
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
    const l = text === null ? EMPTY : readLocal(text);
    if (!l) throw new KeysError("storage_failed", { message: "this device's key was written by another version, or is damaged" });
    return l;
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
  const rootOf = (l: Local, id: string): Bytes | null => {
    const k = l.keys.find((x) => x.id === id);
    return k ? fromB64url(k.root, KEY_BYTES) : null;
  };
  const held = (l: Local) => l.keys.find((k) => k.id === l.current) ?? null;
  const onKey = (l: Local, id: string, change: (k: HeldKey) => HeldKey): Local => ({ ...l, keys: l.keys.map((k) => (k.id === id ? change(k) : k)) });
  /** The key added to what this device has; `unused` until it is known to be somebody's. */
  const withKey = (l: Local, id: string, root: Bytes, unused = false): Local => {
    if (!l.keys.some((k) => k.id === id)) return { ...l, keys: [...l.keys, { id, root: b64url(root), ...(unused ? { unused: true as const } : {}) }] };
    return unused ? l : onKey(l, id, ({ unused: _, ...k }) => k);
  };
  /** The same, and it is the account's. */
  const using = (l: Local, id: string, root: Bytes): Local => ({ ...withKey(l, id, root), current: id });
  /** The same, by what the person did on this device: it is the account's, whatever a server that never heard of it shows. */
  const choosing = (l: Local, id: string, root: Bytes): Local => onKey(using(l, id, root), id, ({ first: _, ...k }) => ({ ...k, known: true }));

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

  const proofOf = async (root: Bytes) => b64url(await rootProof(root, userId));

  // MARK: A server that isn't where this device left it

  /** It doesn't go on from what this device saw: a backup took its place, or another server. */
  const behind = (l: Local, s: Status) => !goesOn(l.seen, s);
  /**
   * The key in use here is nowhere on the server, which never had it, or lost it (`stands`): so the account's key is still
   * this one, and nothing is done with a server that doesn't know.
   */
  const forgotten = (l: Local, s: Status): boolean => {
    const mine = held(l);
    return mine !== null && s.key !== null && !keysOf(s).some((k) => k.keyId === mine.id) && !s.endedKeys.includes(mine.id) && stands(mine, l.seen, s.key.since);
  };
  /** The server's keys that aren't the one in use here: those given up, and first of all its own when it has forgotten this one. */
  const others = (l: Local, s: Status): KeyStatus[] => (forgotten(l, s) ? keysOf(s) : s.givenUp).filter((k) => k.keyId !== l.current);
  /**
   * Whether the recovery code the server has of that key is one the person has on paper: the last this device has heard of,
   * or one that came after it, there or by the clock. A server that went back may show one that was replaced; and one this
   * device sent, and never heard whether it was taken, may have been thrown away.
   */
  const hasCode = (l: Local, s: Status, { keyId: id, code }: KeyStatus): boolean => {
    const mine = l.keys.find((k) => k.id === id);
    if (code === null || mine?.asked?.includes(code.id)) return false;
    return !mine?.code || code.id === mine.code.id || s.marks.includes(mine.code.mark) || code.createdAt > mine.code.at;
  };
  /** The same from what this device last heard, before anybody is asked. */
  const codeHeard = (l: Local): boolean | null => (held(l)?.code ? true : l.seen ? false : null);
  /** The person has this one: they saved it here, or just typed it. */
  const onPaper = (l: Local, s: Status, key: string, { id, createdAt: at }: { id: string; createdAt: number }): Local =>
    onKey(l, key, ({ asked = [], ...k }) => {
      const others = asked.filter((x) => x !== id);
      return { ...k, code: { id, at, mark: s.marks.at(-1) ?? "" }, ...(others.length ? { asked: others } : {}) };
    });
  /** The last this device saw of the server it knows, after hearing this one. */
  const lastSeen = (l: Local, s: Status) =>
    follow(l.seen, { ...s, ways: s.key ? [...(s.key.code ? [s.key.code.id] : []), ...s.key.copies.filter((c) => c.endsAt === null).map((c) => c.id)] : [] });
  /**
   * What the server says, remembered when there is news: how far it has got, the newest code of each key this device has, and
   * which one is the account's, if this is the server it knows; and since when, if that is the first the account has had there.
   */
  const told = async (l: Local, s: Status): Promise<Local> => {
    if (!l.keys.length) return l;
    const seen = lastSeen(l, s);
    const news = keysOf(s).filter((k) => l.keys.some((x) => x.id === k.keyId && x.code?.id !== k.code?.id) && hasCode(l, s, k));
    const own = goesOn(seen, s) ? l.keys.find((k) => k.id === s.key?.keyId && !k.known) : undefined;
    if (seen === l.seen && !news.length && !own) return l;
    const next = news.reduce((x, k) => onPaper(x, s, k.keyId, k.code!), l);
    const first = s.givenUp.length + s.endedKeys.length === 0 ? { first: s.key?.since } : {};
    return save({ ...(own ? onKey(next, own.id, (k) => ({ ...k, known: true, ...first })) : next), seen });
  };

  // MARK: The person's cloud

  interface Found {
    /** Against the copies of the account's key. */
    seen: HalvesSeen;
    /** Every half that could be read. */
    halves: Half[];
    /** Those that are of a copy the server has, of the account's key or of one given up, proven by the copy's check. */
    fitting: Half[];
    /** Why it couldn't be read. */
    problem: string | null;
  }

  /** What a cloud answers, or `timeout` when it doesn't: nothing else has to wait with it. */
  const patiently = <T>(work: Promise<T>): Promise<T> =>
    new Promise((yes, no) => {
      const timer = setTimeout(() => no(saying("timeout", "the person's cloud didn't answer")), patienceMs);
      work.then(yes, no).finally(() => clearTimeout(timer));
    });

  const proofOfHalf = async (h: Half) => b64url(await halfProof(h.personal, { userId, keyId: h.keyId, id: h.id }));

  /** The halves there, and how they stand against the copies the server has. Nothing is released to find out. */
  const halvesOf = async (s: Status): Promise<Found> => {
    if (!cloud) return { seen: { state: "no-store" }, halves: [], fitting: [], problem: null };
    let entries: { id: string; text: string }[];
    try {
      entries = await patiently(cloud.list(await account));
    } catch (e) {
      return { seen: { state: "unreadable" }, halves: [], fitting: [], problem: wordOf(e) };
    }
    const halves: Half[] = [];
    const fitting: Half[] = [];
    for (const e of entries) {
      const h = await readHalf(e.text);
      if (!h) continue;
      halves.push(h);
      const copy = keysOf(s).find((k) => k.keyId === h.keyId)?.copies.find((c) => c.id === h.id && c.version === h.version);
      // The right names with another half would look like a way back that isn't: the check tells.
      if (copy && (await checkOf(await halfProof(h.personal, { userId, keyId: h.keyId, id: h.id }))) === copy.check) fitting.push(h);
    }
    const matching = fitting.filter((h) => h.keyId === s.key?.keyId).map((h) => h.id);
    return {
      seen: {
        state: "read", matching, earlier: fitting.length - matching.length, others: halves.length - fitting.length,
        recent: halves.filter((h) => !fitting.includes(h) && underWay(h.madeAt, s.now)).length, damaged: entries.length - halves.length,
      },
      halves, fitting, problem: null,
    };
  };

  /** A half put in the cloud and read back from it: `there` to the letter, `unseen` when it was taken but doesn't show yet, `refused`. */
  const place = async (copy: MadeCopy): Promise<{ at: "there" | "unseen" | "refused"; why: unknown }> => {
    if (!cloud) return { at: "refused", why: null };
    const tag = await account;
    try {
      await patiently(cloud.add(tag, { id: copy.id, text: copy.entry }));
    } catch (why) {
      // One that didn't answer may have taken it: the same half is tried again later.
      return { at: wordOf(why) === "timeout" ? "unseen" : "refused", why };
    }
    try {
      if ((await patiently(cloud.list(tag))).some((e) => e.id === copy.id && e.text === copy.entry)) return { at: "there", why: null };
    } catch (why) {
      return { at: "unseen", why };
    }
    return { at: "unseen", why: saying("pending", "the person's cloud took the half and doesn't show it yet") };
  };
  /**
   * Takes a half out of the cloud: only one whose copy the server has just refused, or says that it destroyed. Any other
   * stays, since alone it opens nothing.
   */
  const takeOut = async (id: string): Promise<void> => {
    try {
      if (cloud) await patiently(cloud.remove(await account, id));
    } catch {
      // It stays, then.
    }
  };

  /** Takes out what is left in the cloud of the copies that were destroyed. */
  const clear = async (found: Found, s: Status): Promise<void> => {
    for (const id of strays(found.halves.map((h) => h.id), keysOf(s).flatMap((k) => k.copies.map((c) => c.id)), s.ended)) await takeOut(id);
  };

  const newCopy = async (root: Bytes, key: string, version: number, madeAt: number): Promise<MadeCopy> => {
    const [id, personal, server] = [newId(), newKey(), newKey()];
    const p = { userId, keyId: key, id, version };
    return {
      id,
      version,
      place: cloud!.place,
      entry: await writeHalf({ keyId: key, id, version, madeAt, personal }),
      half: b64url(server),
      proof: b64url(await halfProof(personal, p)),
      sealed: await sealWithHalves(root, personal, server, p),
    };
  };
  const wire = ({ id, place: at, half, proof, sealed }: MadeCopy) => ({ id, place: at, half, proof, sealed });

  /** What the server says it kept, opened with the half the cloud gave back: only then is the copy counted on. */
  const prove = async (kept: unknown, copy: MadeCopy, key: string, root: Bytes): Promise<void> => {
    const k = kept as { half?: unknown; sealed?: unknown } | null;
    const [mine, server] = [await readHalf(copy.entry), fromB64url(k?.half, KEY_BYTES)];
    const opened = mine && server && typeof k?.sealed === "string" ? await openWithHalves(k.sealed, mine.personal, server, { userId, keyId: key, id: copy.id, version: copy.version }) : null;
    if (!opened || !same(opened, root)) throw new KeysError("bad_response", { message: "the server kept something else than the copy it was given" });
  };

  // MARK: Making a key, and copies of it

  /**
   * The key being made, taken to the server: its half in the cloud first, so a copy the server has is one that opens.
   * Only called while the server doesn't have the key.
   */
  const commitKey = async (l: Local): Promise<Known> => {
    let m = l.making as MakingKey;
    const root = fromB64url(m.root, KEY_BYTES)!;
    if (m.copy && (await place(m.copy)).at !== "there") {
      // Nowhere to put it now: the key goes without a copy, and one is added right after, or at the next start.
      m = { ...m, copy: null };
      l = await save({ ...l, making: m });
    }
    let answer: Record<string, unknown>;
    try {
      answer = await call("POST", "/key", { proof: await proofOf(root), copy: m.copy && wire(m.copy), code: null, replaces: m.replaces });
    } catch (e) {
      // Refused: this one is over. A conflict isn't said to be until the server is looked at again.
      if (e instanceof KeysError && REFUSED.includes(e.reason) && e.reason !== "conflict") {
        if (m.copy) await takeOut(m.copy.id);
        await save({ ...(m.brought ? withKey(l, m.keyId, root) : l), making: null });
      }
      throw e;
    }
    if (m.copy) await prove(answer.copy, m.copy, m.keyId, root);
    const status = checked(answer.status);
    return { local: await save({ ...(m.replaces === null ? using : choosing)(l, m.keyId, root), making: null }), status };
  };

  const makeKey = async (l: Local, s: Status, root: Bytes, k: { brought: boolean; replaces: string | null }): Promise<Known> => {
    const id = await keyId(root, userId);
    const copy = cloud ? await newCopy(root, id, 1, s.now) : null;
    return commitKey(await save({ ...l, making: { what: "key", keyId: id, root: b64url(root), brought: k.brought, replaces: k.replaces, copy } }));
  };

  /** The copy being made, taken to the server. Sent twice, it is answered the same: what the server kept, to be proven. */
  const commitCopy = async (l: Local, ending: Ending): Promise<Known> => {
    const m = l.making as MakingCopy;
    const root = rootOf(l, m.keyId)!;
    const { at, why } = await place(m.copy);
    if (at !== "there") {
      // One that was taken but doesn't show yet is waited for: the next start goes on with this same copy.
      if (at === "refused") await save({ ...l, making: null });
      throw new KeysError("personal_failed", { message: "the half couldn't be put in the person's cloud", cause: why });
    }
    let answer: Record<string, unknown>;
    try {
      answer = await call("POST", "/copies", { proof: await proofOf(root), version: m.copy.version, copy: wire(m.copy), ...ending });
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

  /** A copy with new halves, beside the others; those in `ending` go. Tried again over what another device changed meanwhile. */
  const addCopy = async (l: Local, s: Status, ending: Ending = NOTHING): Promise<Known> => {
    const id = s.key!.keyId;
    const root = rootOf(l, id)!;
    for (let i = 1; ; i += 1) {
      const copy = await newCopy(root, id, s.key!.version + 1, s.now);
      l = await save({ ...l, making: { what: "copy", keyId: id, copy } });
      try {
        return await commitCopy(l, ending);
      } catch (e) {
        if (!(e instanceof KeysError) || e.reason !== "conflict" || i === TRIES) throw e;
        [l, s] = [await load(), await look()];
        if (s.key?.keyId !== id) throw e;
      }
    }
  };

  /**
   * Finishes what a start before this one left halfway, or drops it when the account went another way. A copy that
   * can't be finished now stays under way for the next start: a key in hand never waits for it. What the app was told
   * had failed isn't done now: a rotation is finished by adding its copy, and ends no other. The half of what is dropped
   * stays in the cloud unless it is sure that its copy will never be there: alone it opens nothing.
   */
  const settle = async (l: Local, s: Status): Promise<Known> => {
    for (let i = 1; l.making && i <= TRIES; i += 1) {
      const m = l.making;
      try {
        if (m.what === "copy") {
          const key = s.key?.keyId === m.keyId ? s.key : null;
          // Sent again even when it is there: only the answer says what was kept, and nobody has seen it.
          if (key && (key.copies.some((c) => c.id === m.copy.id) || key.version === m.copy.version - 1)) {
            ({ local: l, status: s } = await commitCopy(l, NOTHING));
          } else {
            l = await save({ ...l, making: null });
          }
          continue;
        }
        const root = fromB64url(m.root, KEY_BYTES)!;
        const there = keysOf(s).find((k) => k.keyId === m.keyId);
        if (there) {
          // It got there, and only the answer was lost: from here on the key is this device's, and its copy is proven
          // like any other. Or another device brought the same key first, and the copy isn't there: one is added later.
          l = there === s.key
            ? await save({ ...(m.replaces === null ? using : choosing)(l, m.keyId, root), making: m.copy && { what: "copy", keyId: m.keyId, copy: m.copy } })
            : await save({ ...withKey(l, m.keyId, root), current: null, making: null });
        } else if (m.replaces === null && s.key === null) {
          ({ local: l, status: s } = await commitKey(l));
        } else {
          // Another device's first key got there before this one, which can't any more. Or this was a start over that hasn't
          // reached the server: it is asked for again or not at all, but it may still be on its way. Its key is kept, and
          // never handed out as one.
          if (m.copy && m.replaces === null) await takeOut(m.copy.id);
          l = await save({ ...withKey(l, m.keyId, root, !m.brought), making: null });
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

  // MARK: What is said to the app

  /**
   * The account's other keys: its own on a server that has forgotten the one in use here; those the server can still bring
   * back, the last one given up first; and those only this device has.
   */
  const olderOf = (l: Local, s: Status | null, found: Found | null): OlderKey[] => {
    const there = s ? others(l, s) : [];
    const here = l.keys.filter((k) => k.id !== l.current && !k.unused && !there.some((t) => t.keyId === k.id)).reverse();
    return [
      ...there.map((k): OlderKey => {
        const mine = l.keys.find((x) => x.id === k.keyId);
        return { id: k.keyId, key: mine ? rootKey(mine) : null, until: k.endsAt, half: !!found?.fitting.some((h) => h.keyId === k.keyId), code: hasCode(l, s!, k) };
      }),
      ...here.map((k): OlderKey => ({ id: k.id, key: rootKey(k), until: null, half: false, code: false })),
    ];
  };

  const locked = async (l: Local, s: Status, found: Found, why: LockedReason): Promise<Opened> => {
    l = await told(l, s);
    return { state: "locked", why, problem: behind(l, s) ? "behind" : null, personalProblem: found.problem, code: keysOf(s).some((k) => hasCode(l, s, k)), older: olderOf(l, s, found) };
  };

  /** Says that the halves of the copies in use are here and good, once a day: or they would look like copies nobody uses. */
  const sayUsed = async (s: Status, found: Found): Promise<void> => {
    for (const c of s.key!.copies) {
      const half = found.fitting.find((h) => h.id === c.id && h.keyId === s.key!.keyId);
      if (!half || c.endsAt !== null || s.now - Math.max(c.createdAt, c.releasedAt ?? 0, c.usedAt ?? 0) < DAY) continue;
      try {
        await call("POST", "/used", { id: c.id, proof: await proofOfHalf(half) });
      } catch (e) {
        // It says so tomorrow, then.
        if (!(e instanceof KeysError)) throw e;
      }
    }
  };

  /** The key is here. Its copies are looked after too, but nothing that goes wrong with them may stand in its way. */
  const ready = async (l: Local, s: Status | null, how: Extract<Opened, { state: "open" }>["how"], o2: { found?: Found; problem?: string } = {}): Promise<Opened> => {
    let personal: Personal = cloud ? "failed" : "none";
    let personalProblem: string | null = null;
    let found = o2.found ?? null;
    if (s?.key && cloud) {
      try {
        found ??= await halvesOf(s);
        personalProblem = found.problem;
        // One under way is finished before another is made, or a cloud that is slow to show them would fill up.
        const next = l.making ? "leave" : copyStep({ halves: found.seen, copies: s.key.copies, now: s.now });
        if (next === "leave") personalProblem ??= "pending";
        else {
          if (next === "add") ({ local: l, status: s } = await addCopy(l, s));
          else await sayUsed(s, found);
          personal = next === "add" ? "added" : "kept";
          // A copy works, so what is left of those that were destroyed can go.
          await clear(found, s);
        }
      } catch (e) {
        if (!(e instanceof KeysError) || e.reason === "storage_failed") throw e;
        personalProblem = e.reason === "personal_failed" ? wordOf(e.cause) : e.reason;
        l = await load();
      }
    } else if (cloud && !s) {
      personal = "unknown";
    }
    if (s) l = await told(l, s);
    return {
      state: "open", key: rootKey(held(l)!), how, checked: s !== null, problem: o2.problem ?? (s && behind(l, s) ? "behind" : null),
      personal, personalProblem, code: s?.key ? hasCode(l, s, s.key) : codeHeard(l), older: olderOf(l, s, found), check: null,
    };
  };

  // MARK: Opening

  /** The keys behind those halves: each half's copy asked for with the proof of holding it, and opened with both. */
  const release = async (halves: Half[]): Promise<{ id: string; root: Bytes }[]> => {
    const asked = halves.slice(0, MAX_ASKED);
    const answer = await call("POST", "/release", { copies: await Promise.all(asked.map(async (h) => ({ id: h.id, proof: await proofOfHalf(h) }))), codes: [] });
    const got = list(answer.copies) ?? [];
    const out: { id: string; root: Bytes }[] = [];
    for (const h of asked) {
      const c = got.find((x) => x.id === h.id);
      const server = fromB64url(c?.half, KEY_BYTES);
      if (!server || typeof c?.sealed !== "string") continue;
      // Every field but half B and the seal is the half's own, from the person's cloud: the server can't say which copy
      // this is, and the key's id, which comes from the key, says that it is the one the half was made for.
      const root = await openWithHalves(c.sealed, h.personal, server, { userId, keyId: h.keyId, id: h.id, version: h.version });
      if (root && (await keyId(root, userId)) === h.keyId && !out.some((k) => k.id === h.keyId)) out.push({ id: h.keyId, root });
    }
    return out;
  };

  interface How {
    create: boolean;
    adopt: { id: string; root: Bytes } | null;
  }

  const decide = async (l: Local, s: Status, { create, adopt }: How): Promise<Opened> => {
    if (forgotten(l, s)) {
      l = await told(l, s);
      if (adopt && !rootOf(l, adopt.id)) l = await save(withKey(l, adopt.id, adopt.root));
      return { state: "open", key: rootKey(held(l)!), how: "here", checked: false, problem: "behind", personal: cloud ? "unknown" : "none", personalProblem: null, code: null, older: olderOf(l, s, await halvesOf(s)), check: null };
    }
    // The account's key may be an earlier one here: another device took it back, or the server was another for a while.
    const back = s.key && l.current !== s.key.keyId ? rootOf(l, s.key.keyId) : null;
    if (back) l = await save(using(l, s.key!.keyId, back));
    let mine = held(l);
    // The account went on to another key: from now on the one here is an earlier one, whatever comes next. The other may be
    // the one the app brings.
    if (mine && s.key && mine.id !== s.key.keyId) {
      l = await save({ ...l, current: null });
      if (adopt?.id === s.key.keyId) mine = null;
    }
    const found = await halvesOf(s);
    // The app's own key is the first of an account that has none; not of one whose cloud says that it had another.
    const strange = found.seen.state === "read" && (found.seen.damaged > 0 || found.halves.some((h) => h.keyId !== adopt?.id));
    const own = mine ? { id: mine.id, root: fromB64url(mine.root, KEY_BYTES)! } : adopt && (s.key || !strange) ? adopt : null;
    // And when the account has another, the app's stays here, among the older ones.
    if (adopt && adopt.id !== (s.key?.keyId ?? own?.id) && !rootOf(l, adopt.id)) l = await save(withKey(l, adopt.id, adopt.root));
    const here = !own ? "none" : own.id === s.key?.keyId ? "same" : "other";
    const next = step({ here, account: s.key ? "key" : "none", halves: found.seen, create });
    switch (next.do) {
      case "use":
        if (l.current !== own!.id) l = await save(using(l, own!.id, own!.root));
        return ready(l, s, mine ? "here" : "adopted", { found });
      case "publish": {
        // The server lost it, and is told so to the app; or the app brings one.
        const now = await makeKey(l, s, own!.root, { brought: true, replaces: null });
        return mine ? ready(now.local, now.status, "here", { problem: "behind" }) : ready(now.local, now.status, "adopted");
      }
      case "create": {
        const now = await makeKey(l, s, newKey(), { brought: false, replaces: null });
        return ready(now.local, now.status, "created");
      }
      case "empty":
        return { state: "empty", older: olderOf(l, s, found) };
      case "release": {
        // The account's own first; those of keys given up come along if there is room.
        const its = (h: Half) => next.copies.includes(h.id);
        const opened = await release([...found.fitting.filter(its), ...found.fitting.filter((h) => !its(h) && !rootOf(l, h.keyId))]);
        for (const k of opened) l = withKey(l, k.id, k.root);
        if (opened.some((k) => k.id === s.key!.keyId)) return ready(await save({ ...l, current: s.key!.keyId }), s, "restored", { found });
        if (opened.length) l = await save(l);
        return locked(l, s, found, "mismatch");
      }
      case "locked":
        return locked(l, s, found, next.why);
      case "wait":
        // The server was read, so it is another device making the account's first key: there will be one in a moment.
        throw new KeysError("under_way", { passing: true, message: "another device is making the account's first key" });
    }
  };

  type Work = (l: Local, s: Status) => Promise<Opened>;
  /** What this device has and the server says, as they are: for when another device changed the account in between. */
  const asIs: Work = (l, s) => decide(l, s, { create: false, adopt: null });

  /**
   * Runs `work` with what this device has and what the server says, and turns what can't be done now into a state. When
   * another device changes the account in between, `again` runs over what that left. With `inHand`, a server that can't
   * be read, or a session that ended, leaves the key this device has, unchecked.
   */
  const opening = (work: Work, { again = work, inHand = false } = {}): Promise<Opened> =>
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
        if (e.reason === "reauth_needed") return { state: "sign-in", older: olderOf(l, null, null) };
        if (!e.passing && e.reason !== "unauthorized") throw e;
        const next = step({ here: inHand && held(l) ? "other" : "none", account: "unknown", halves: { state: "unreadable" }, create: false });
        if (next.do === "use") return ready(l, null, "here", { problem: e.reason });
        const older = olderOf(l, null, null);
        return e.reason === "unauthorized" ? { state: "sign-in", older } : { state: "later", reason: e.reason, retryAfter: e.retryAfter, older };
      }
    });

  /** For what needs the account's key on this device: it, and the server's status. */
  const withRoot = async (): Promise<Known & { key: KeyStatus; root: Bytes }> => {
    const { local, status } = await settle(await load(), await look());
    const root = status.key && local.current === status.key.keyId ? rootOf(local, status.key.keyId) : null;
    if (!root) throw new KeysError("no_key", { message: "this device doesn't have the account's key: open() first" });
    return { local, status, key: status.key!, root };
  };

  return {
    async open(how) {
      if (typeof how?.create !== "boolean") throw new TypeError("open({ create }): whether a first key may be made. False for an account that has sealed data already");
      if (how.adopt && how.adopt.length !== KEY_BYTES) throw new TypeError("a root key is 32 bytes");
      const root = how.adopt ? new Uint8Array(how.adopt) : null;
      const adopt = root && { id: await keyId(root, userId), root };
      const asked = () => opening((l, s) => decide(l, s, { create: how.create, adopt }), { inHand: true });
      const l = await load();
      const mine = held(l);
      if (!mine) return asked();
      // The key is here, and nobody has to say so first: not a network that swallows the request, nor a cloud that hangs.
      const check = asked();
      check.catch(() => undefined);
      return {
        state: "open", key: rootKey(mine), how: "here", checked: false, problem: null, personal: cloud ? "unknown" : "none", personalProblem: null,
        code: codeHeard(l), older: olderOf(adopt ? withKey(l, adopt.id, adopt.root) : l, null, null), check,
      };
    },

    async restore(typed) {
      const read = await readCode(typed);
      if (!read.ok) throw new KeysError(read.reason);
      return opening(async (l, s) => {
        const keys = keysOf(s).filter((k): k is KeyStatus & { code: NonNullable<KeyStatus["code"]> } => k.code !== null).slice(0, MAX_ASKED);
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
          if (!root || (await keyId(root, userId)) !== k.keyId) continue;
          opened.push(k.keyId);
          l = onPaper(withKey(l, k.keyId, root), s, k.keyId, k.code);
        }
        if (!opened.length) throw new KeysError("code_wrong", { message: "no key of the account opens with this code" });
        const own = s.key && opened.includes(s.key.keyId) ? s.key.keyId : null;
        l = await save(own ? { ...l, current: own } : l);
        // The code of a key given up opens that one, kept among the older; the account's own is still to be opened another way.
        return own ? ready(l, s, "code") : asIs(l, s);
      });
    },

    async newCode() {
      const symbols = newSymbols();
      return {
        code: await writeCode(symbols),
        save: () =>
          alone(async () => {
            for (let i = 1; ; i += 1) {
              const { local, key, root } = await withRoot();
              const p = { userId, keyId: key.keyId, id: newId(), version: key.version + 1 };
              const code = { id: p.id, proof: b64url(await codeProof(symbols, p)), sealed: await sealWithCode(root, symbols, p) };
              // Written down first: if no answer comes, the app says it couldn't, and nobody knows what the person keeps.
              await save(onKey(local, p.keyId, (k) => ({ ...k, asked: [...(k.asked ?? []), p.id].slice(-MAX_UNANSWERED) })));
              try {
                const status = checked((await call("POST", "/code", { proof: await proofOf(root), version: p.version, code })).status);
                const l = onPaper(await load(), status, p.keyId, { id: p.id, createdAt: status.key?.code?.createdAt ?? status.now });
                await save({ ...l, seen: lastSeen(l, status) });
                return;
              } catch (e) {
                if (!(e instanceof KeysError) || e.reason !== "conflict" || i === TRIES) throw e;
              }
            }
          }),
      };
    },

    rotate: ({ everywhere = false, now = false, withoutCode = false } = {}) =>
      alone(async () => {
        const { local, status, key } = await withRoot();
        if (now && !withoutCode && !hasCode(local, status, key)) throw new KeysError("no_code", { message: "the old half goes now and the new one may not have reached the cloud: save a recovery code first, or say withoutCode" });
        const found = await halvesOf(status);
        if (found.seen.state !== "read") throw new KeysError("personal_failed", { message: "the person's cloud can't be read now", cause: saying(found.problem ?? "none", "no cloud") });
        // A key given up goes before its time only for who has it, so for the ones here.
        const older = everywhere && now ? status.givenUp.flatMap((k) => rootOf(local, k.keyId) ?? []) : [];
        const after = await addCopy(local, status, { end: everywhere ? "all" : found.seen.matching, when: now ? "now" : "later", drop: await Promise.all(older.map(proofOf)) });
        await told(after.local, after.status);
        await clear(found, after.status);
      }),

    async startOver(...given: unknown[]) {
      if (given.length) throw new TypeError("startOver() makes a new key: takeBack(key) is what brings one back");
      const root = newKey();
      return opening(async (l, s) => {
        const now = await makeKey(l, s, root, { brought: false, replaces: s.key?.keyId ?? null });
        return ready(now.local, now.status, "created");
        // If another device changes the key meanwhile, what it left is opened like any other: never given up in its turn.
      }, { again: asIs });
    },

    async takeBack(key) {
      if (!(key?.bytes instanceof Uint8Array) || key.bytes.length !== KEY_BYTES) throw new TypeError("takeBack(key): one of `older` that has its key here, or the app's own 32 bytes");
      const root = new Uint8Array(key.bytes);
      return opening(async (l, s) => {
        const id = await keyId(root, userId);
        const was = rootOf(l, id) ? "here" : "adopted";
        if (s.key?.keyId === id) return asIs(await save(choosing(l, id, root)), s);
        if (s.key && s.givenUp.some((k) => k.keyId === id)) {
          // It comes back as it was, with its copies and its code.
          const status = checked((await call("POST", "/key", { proof: await proofOf(root), copy: null, code: null, replaces: s.key.keyId })).status);
          return ready(await save(choosing(l, id, root)), status, was);
        }
        const now = await makeKey(l, s, root, { brought: true, replaces: s.key?.keyId ?? null });
        return ready(now.local, now.status, was);
      }, { again: asIs });
    },

    openOlder: () =>
      opening(async (l, s) => {
        const { fitting } = await halvesOf(s);
        const wanted = others(l, s).flatMap((k) => (rootOf(l, k.keyId) ? [] : fitting.filter((h) => h.keyId === k.keyId)));
        if (wanted.length) {
          for (const k of await release(wanted)) l = withKey(l, k.id, k.root);
          l = await save(l);
        }
        return asIs(l, s);
      }, { inHand: true }),

    status: () => alone(look),

    forget: ({ evenIfLast = false } = {}) =>
      alone(async () => {
        const local = await load();
        if (!evenIfLast && (local.keys.length || local.making)) {
          let known: Known;
          try {
            known = await settle(local, await look());
          } catch (e) {
            if (!(e instanceof KeysError)) throw e;
            return { done: false, last: [] };
          }
          const { local: l, status: s } = known;
          const { fitting, seen } = await halvesOf(s);
          // A way back that ends is no way back: neither a copy that waits to go, nor a key that was given up. Nor is one that
          // wasn't on the server this device knew when it last saw it: it goes with this one if that one comes back.
          const stays = (c: { id: string }) => !behind(l, s) || l.seen!.ways.includes(c.id);
          const again = (id: string) => s.key?.keyId === id && (
            (hasCode(l, s, s.key) && stays(s.key.code!)) || s.key.copies.some((c) => c.endsAt === null && stays(c) && fitting.some((h) => h.id === c.id)));
          const lost = l.keys.filter((k) => !k.unused && !again(k.id)).map((k) => k.id);
          if (lost.length) return { done: false, last: seen.state === "unreadable" && lost.every((id) => id === s.key?.keyId) ? [] : lost };
        }
        await save(EMPTY);
        return { done: true };
      }),

    async erase(how) {
      if (typeof how?.confirmed !== "boolean") throw new TypeError("erase({ confirmed }): whether your server has answered that the account is deleted");
      return alone(async () => {
        let s: Status | null = null;
        try {
          s = await look();
        } catch (e) {
          // `gone` is this server's own word. A session that ended isn't: a deletion that failed leaves one too.
          if (!(e instanceof KeysError) || !(e.reason === "gone" || (e.reason === "unauthorized" && how.confirmed))) throw e;
        }
        if (s && (s.key || !how.confirmed)) throw new KeysError("not_deleted", { message: s.key ? "the server still has the account's key: delete the account first" : "the server doesn't say that the account was deleted" });
        await save(EMPTY);
        if (!cloud) return;
        try {
          const tag = await account;
          for (const { id } of await patiently(cloud.list(tag))) await patiently(cloud.remove(tag, id));
        } catch (cause) {
          // They open nothing any more: the server destroyed the other halves.
          throw new KeysError("personal_failed", { message: "the halves couldn't be taken out of the person's cloud now", cause });
        }
      });
    },
  };
}
