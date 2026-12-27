/**
 * The HTTP API (docs/API.md) as one `fetch(request) → response`, for anything that speaks Request and Response:
 * Supabase's Edge Functions, Deno, Bun, Cloudflare Workers, Vercel and Netlify functions, and Node with the few lines
 * of examples/node.
 *
 *   const server = createKeyServer({ store: postgresJsStore(sql), authorize, audit });
 *   Deno.serve((req) => server.fetch(req));
 *
 * It keeps half B and the sealed copies of each person's root key, and hands them back only to that person, in a
 * session that signed in minutes ago, to a device that proves it holds the other half. It can open none of it.
 */

import { fromB64url } from "./bytes.ts";
import { checkOf, isId, isSealed, isUserId, isVersion, KEY_BYTES, keyIdOf, newId, PROOF_BYTES } from "./format.ts";
import {
  changeCode, changeCopies, currentKey, deleted, emptyRecord, handedOver, isSpent, markUsed, matching, setKey, swept,
  type Asked, type Change, type KeyRecord, type NewCode, type NewCopy, type Refusal, type StoredKey, type Terms,
} from "./record.ts";
import type { KeyStore } from "./store.ts";

/** Whose request it is, as the app's own sign-in says it. */
export interface Session {
  /** The person's id: the same text the apps give their client, for ever (README, The user id). */
  userId: string;
  /**
   * When the person behind this session last signed in (a Date, or milliseconds): typed a code, a password, a passkey.
   * **All that stands between somebody's cloud and their key is that this is true.** Not when the token was issued
   * (`iat`): a refreshed token is new, and nobody signed in. Nor the time of anything a session can do by itself, like
   * adding a second factor. Null when it can't be known: then nothing is ever handed over.
   */
  signedInAt: number | Date | null;
}

/**
 * Something that happened to a person's key, for the app's own log and to tell the person. Never with a half or a proof.
 * What the person has to hear of (`created`, `replaced`, `taken_back`, `code_changed`, `released`) is told right before it
 * happens: a server that stops in between leaves an alarm too many, never one too few.
 */
export interface KeyEvent {
  type:
    /** The account's first key. */
    | "created"
    /** Another key in place of the account's (the person started over): the earlier one waits out its time. */
    | "replaced"
    /** A key given up is the account's again. */
    | "taken_back"
    /** Half B, or the code's copy, handed over: a device has opened the key, or is about to. Tell the person. */
    | "released"
    /** Asked for and not given (`reason`): an old session, a proof that matches nothing, too many tries. */
    | "refused"
    | "copy_added"
    /** Copies that wait to go, or are gone: replaced by a rotation, or the one used longest ago, past `maxCopies`. */
    | "copies_ended"
    /** A new recovery code: the one before it stopped working. */
    | "code_changed"
    /** Everything the server had was destroyed. */
    | "deleted";
  userId: string;
  at: number;
  keyId?: string;
  /** For `released` and `copy_added`: the places the halves are kept in, or `code` for the recovery code's copy. */
  ways?: string[];
  reason?: string;
}

export interface Limit {
  max: number;
  windowMs: number;
}

export interface Limits {
  /** Times a copy, or a code's, is handed over (10 an hour), for each by itself. */
  releases: Limit;
  /** Proofs that match nothing (20 an hour), for each session by itself. */
  misses: Limit;
  /** Copies, codes and keys written (60 an hour), for each key by itself. For a first key or a start over, which prove none, for each session. */
  changes: Limit;
}

export interface KeyServerOptions {
  store: KeyStore;
  /**
   * Whose request it is, from the app's own session; null for nobody. One that throws couldn't be asked
   * (`503 authorize_failed`): the phones that have their key go on with it, where `null` tells them to sign in again.
   */
  authorize: (req: Request) => Session | null | undefined | Promise<Session | null | undefined>;
  /**
   * Who hears of what happens to a person's key, with the request for its address and device: **it is how the person
   * finds out that somebody else opened their key, or put another in its place**. Null, said on purpose, for nobody.
   *
   * It is waited for. What the person has to hear of (`created`, `replaced`, `taken_back`, `code_changed`, `released`)
   * doesn't happen if it throws (503 `audit_failed`). So write a row here and send the message from a queue, and catch
   * your own errors if you would rather go on without it.
   */
  audit: ((event: KeyEvent, req: Request | null) => void | Promise<void>) | null;
  /** Where the API answers (`/keys`). */
  basePath?: string;
  /** The browser origins allowed to call it (`https://example.com`). Apps need nothing here. */
  origins?: readonly string[];
  /** How long after signing in a session may be handed half B, or start over (5 minutes). */
  freshMs?: number;
  /** How long a copy that was replaced, or a key given up, can still be restored (30 days). `Infinity` is a hundred years. */
  graceMs?: number;
  /** Copies in use at once, one for each cloud of the person's (10). One more makes the one used longest ago wait to go. */
  maxCopies?: number;
  /**
   * What is proven is counted by what proves it, and what proves nothing by the session: whoever gets hold of another
   * session uses up nothing of what the person may do.
   */
  limits?: Partial<Limits>;
  /** Told of failures worth a look: the store, `authorize` or `audit` throwing. */
  observe?: (event: { route: string; reason: string; detail?: string }) => void;
  /** The clock (a test's). */
  now?: () => number;
}

export interface KeyServer {
  fetch(req: Request): Promise<Response>;
  /** What the server has of a person, as the API's status says it: no halves. */
  status(userId: string): Promise<Status>;
  /**
   * The account was deleted: destroys half B and everything else kept of the person, so what is left in their cloud
   * opens nothing. Call it once the account is gone, never before: a deletion that failed would leave a person without
   * it. For a day after, nothing is taken from sessions that began before this (a device whose token outlived the account
   * would put its key back). False when there was nothing.
   */
  deleteUser(userId: string): Promise<boolean>;
  /** Destroys what is past its wait, and spent counters. Once an hour or a day; answers how many records it changed. */
  prune(): Promise<number>;
}

const HOUR = 3_600_000;
const CENTURY = 100 * 365 * 86_400_000;
export const DEFAULT_LIMITS: Limits = {
  releases: { max: 10, windowMs: HOUR },
  misses: { max: 20, windowMs: HOUR },
  changes: { max: 60, windowMs: HOUR },
};

type Failure =
  | Refusal | "bad_request" | "unauthorized" | "reauth_needed" | "not_found" | "too_large" | "json_only" | "rate_limited"
  | "audit_failed" | "authorize_failed" | "busy" | "internal";

const STATUS: Record<Failure, number> = {
  bad_request: 400,
  unauthorized: 401,
  reauth_needed: 401,
  wrong_proof: 403,
  not_found: 404,
  conflict: 409,
  too_many_copies: 409,
  too_many_keys: 409,
  last_way: 409,
  gone: 410,
  too_large: 413,
  json_only: 415,
  rate_limited: 429,
  internal: 500,
  audit_failed: 503,
  authorize_failed: 503,
  busy: 503,
};

/** What the status says of a key: enough for a device to know whether its half still opens something. */
export interface KeyStatus {
  /** It comes from the key itself, so a device knows whether the one it holds is this one. */
  keyId: string;
  version: number;
  createdAt: number;
  /** When it last became the account's. */
  since: number;
  endsAt: number | null;
  /** `check` is the SHA-256 of half A's proof: a device tells with it whether the half in its cloud is this copy's, with nothing released. */
  copies: { id: string; version: number; check: string; place: string; createdAt: number; releasedAt: number | null; usedAt: number | null; endsAt: number | null }[];
  code: { id: string; version: number; createdAt: number } | null;
}

export interface Status {
  userId: string;
  /** The server's clock, which `endsAt` is to be read against. */
  now: number;
  /** How many changes there have been to the account's keys. */
  change: number;
  /** The names of the last 64, the newest at the end: without the last one a device saw, the server doesn't go on from there. */
  marks: string[];
  /** The account's key; null when it has none. */
  key: KeyStatus | null;
  /** Keys the person gave up, until each one's `endsAt`. */
  givenUp: KeyStatus[];
  /** Copies it had and destroyed, by their ids: what is left of these in a cloud opens nothing, and can go. */
  ended: string[];
  /** Keys it had and destroyed, by their ids: a device that holds one knows that the account went on without it. */
  endedKeys: string[];
}

const describeKey = (k: StoredKey): KeyStatus => ({
  keyId: k.keyId,
  version: k.version,
  createdAt: k.createdAt,
  since: k.since,
  endsAt: k.endsAt,
  copies: k.copies.map(({ id, version, check, place, createdAt, releasedAt, usedAt, endsAt }) => ({ id, version, check, place, createdAt, releasedAt, usedAt, endsAt })),
  code: k.code && { id: k.code.id, version: k.code.version, createdAt: k.code.createdAt },
});

function describe(userId: string, r: KeyRecord, now: number): Status {
  const key = currentKey(r);
  return {
    userId, now, change: r.change, marks: r.marks, key: key && describeKey(key), givenUp: r.keys.filter((k) => k !== key).map(describeKey),
    ended: r.ended.filter((c) => c.at <= now).map((c) => c.id), endedKeys: r.endedKeys.map((k) => k.id),
  };
}

const MAX_BODY = 16 * 1024;
/** Copies and codes one release may ask for, in all: a device's own, and those of the keys given up. */
const MAX_ASKED = 8;
/** Every answer to a release is this long, whatever it says. */
export const RELEASE_BYTES = 4096;
/** Tries at a write other requests keep getting ahead of. */
const TRIES = 8;

const PLACE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const isText = (v: unknown, bytes: number): v is string => fromB64url(v, bytes) !== null;
const object = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
/** The body as text, or null once it goes over `max` bytes: read no further, whatever its length header said. */
async function textOf(req: Request, max: number): Promise<string | null> {
  const reader = req.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let [text, size] = ["", 0];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

const proofCheck = async (v: unknown): Promise<string | null> => {
  const proof = fromB64url(v, PROOF_BYTES);
  return proof && checkOf(proof);
};
/** The key a proof is of. Nobody says which key they mean: the proof does. */
const provenKey = async (v: unknown): Promise<string | null> => {
  const proof = fromB64url(v, PROOF_BYTES);
  return proof && keyIdOf(proof);
};

/** `{ id, place, half, proof, sealed }`, as a device sends the copy it made: false when it isn't one. */
async function readCopy(v: unknown): Promise<NewCopy | null | false> {
  if (v === null || v === undefined) return null;
  const c = object(v);
  const check = c && (await proofCheck(c.proof));
  if (!c || !check || !isId(c.id) || typeof c.place !== "string" || !PLACE.test(c.place) || !isText(c.half, KEY_BYTES) || !isSealed(c.sealed)) return false;
  return { id: c.id, place: c.place, half: c.half, check, sealed: c.sealed };
}

async function readNewCode(v: unknown): Promise<NewCode | null | false> {
  if (v === null || v === undefined) return null;
  const c = object(v);
  const check = c && (await proofCheck(c.proof));
  return c && check && isId(c.id) && isSealed(c.sealed) ? { id: c.id, check, sealed: c.sealed } : false;
}

async function readAsked(v: unknown): Promise<Asked[] | false> {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_ASKED) return false;
  const out: Asked[] = [];
  for (const item of v) {
    const a = object(item);
    const check = a && (await proofCheck(a.proof));
    if (!a || !check || !isId(a.id)) return false;
    out.push({ id: a.id, check });
  }
  return out;
}

export function createKeyServer(o: KeyServerOptions): KeyServer {
  if (o.audit === undefined) throw new TypeError("direct-keys: say who hears of what happens to a person's key (audit), or null for nobody");
  const base = `/${(o.basePath ?? "/keys").replace(/^\/+|\/+$/g, "")}`.replace(/^\/$/, "");
  const origins = new Set(o.origins ?? []);
  const clock = o.now ?? Date.now;
  const freshMs = o.freshMs ?? 5 * 60_000;
  const graceMs = Math.min(o.graceMs ?? 30 * 86_400_000, CENTURY);
  if (!(graceMs >= 0)) throw new TypeError(`direct-keys: graceMs is milliseconds: ${o.graceMs}`);
  const limits: Limits = { ...DEFAULT_LIMITS, ...o.limits };
  const terms = (now: number): Terms => ({ now, mark: newId(), graceMs, maxCopies: Math.max(1, o.maxCopies ?? 10) });

  const cors = (req: Request): Record<string, string> => {
    const origin = req.headers.get("origin");
    if (!origin || !origins.has(origin)) return {};
    return {
      "access-control-allow-origin": origin,
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-expose-headers": "retry-after",
      "access-control-max-age": "600",
      vary: "origin",
    };
  };

  /** `length` fills the body with spaces, which JSON allows at its end, so its size says nothing of what it holds. */
  const json = (req: Request, status: number, body: unknown, length = 0, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body).padEnd(length, " "), {
      status,
      // no-transform: a proxy that compressed the answer would undo the filling.
      headers: { "content-type": "application/json", "cache-control": "no-store, no-transform", "x-content-type-options": "nosniff", ...cors(req), ...headers },
    });

  const tell = async (route: string, event: KeyEvent, req: Request | null): Promise<boolean> => {
    try {
      await o.audit?.(event, req);
      return true;
    } catch (e) {
      o.observe?.({ route, reason: "audit", detail: (e as Error)?.message });
      return false;
    }
  };

  /** Counts one more; when that goes over the limit, the seconds to wait, and whether it is the first to. */
  const over = async (who: string, what: keyof Limits, now: number): Promise<{ seconds: number; first: boolean } | null> => {
    const { max, windowMs } = limits[what];
    const count = await o.store.hit(`${what}:${who}`, windowMs, now);
    return count <= max ? null : { seconds: Math.ceil((Math.floor(now / windowMs) * windowMs + windowMs - now) / 1000), first: count === max + 1 };
  };

  const session = async (req: Request, route: string): Promise<{ userId: string; signedInAt: number } | "unauthorized" | "authorize_failed"> => {
    let s: Session | null | undefined;
    try {
      s = await o.authorize(req);
    } catch (e) {
      // It couldn't be asked, which isn't "nobody": a phone that has its key goes on with it.
      o.observe?.({ route, reason: "authorize", detail: (e as Error)?.message });
      return "authorize_failed";
    }
    if (!s) return "unauthorized";
    if (!isUserId(s.userId)) {
      o.observe?.({ route, reason: "user_id", detail: "authorize gave a user id that isn't 1 to 256 bytes of text" });
      return "unauthorized";
    }
    const at = s.signedInAt instanceof Date ? s.signedInAt.getTime() : s.signedInAt;
    if (typeof at === "number" && at > 1e8 && at < 1e11) {
      o.observe?.({ route, reason: "signed_in_at", detail: "signedInAt looks like seconds: it is milliseconds, so this session is taken for an old one" });
    }
    return { userId: s.userId, signedInAt: typeof at === "number" && Number.isFinite(at) ? at : -Infinity };
  };

  /** Signed in lately. A minute ahead is a clock that is off; more isn't a time anybody signed in at. */
  const fresh = (signedInAt: number, now: number) => signedInAt <= now + 60_000 && now - signedInAt <= freshMs;

  /**
   * A person's record as this session finds it: without what is past its end, and without the note that the account was
   * deleted when they signed in after that (the same id, a new account). The note is for sessions from before.
   */
  const asSeen = (found: { record: KeyRecord } | null, who: { signedInAt: number }, now: number): KeyRecord => {
    const r = swept(found?.record ?? emptyRecord(), now);
    return r.deletedAt !== null && who.signedInAt > r.deletedAt ? { ...r, deletedAt: null } : r;
  };

  /**
   * One change to a person's record, tried again over whatever another request wrote first. `hears` tells of one that the
   * person has to hear of: before it is written, and it isn't if nobody could be told.
   */
  const edit = async (
    who: { userId: string; signedInAt: number }, now: number, change: (r: KeyRecord) => Change, hears?: (before: KeyRecord) => Promise<boolean>,
  ): Promise<{ ok: true; before: KeyRecord; record: KeyRecord } | { ok: false; reason: Failure }> => {
    let told = !hears;
    for (let i = 0; i < TRIES; i += 1) {
      const found = await o.store.read(who.userId);
      const before = asSeen(found, who, now);
      const next = change(before);
      if (!next.ok) return next;
      if (!next.record) return { ok: true, before, record: before };
      told ||= await hears!(before);
      if (!told) return { ok: false, reason: "audit_failed" };
      if (await o.store.write(who.userId, next.record, found?.rev ?? null)) return { ok: true, before, record: next.record };
    }
    return { ok: false, reason: "busy" };
  };

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (base && url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return json(req, 404, { error: "not_found" });
    const path = url.pathname.slice(base.length).replace(/\/+$/, "") || "/";
    const route = `${req.method} ${path}`;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    // Every answer to a release has the same length, so the traffic doesn't say whether anything was handed over.
    const length = path === "/release" ? RELEASE_BYTES : 0;
    const fail = (reason: Failure, headers: Record<string, string> = {}) => json(req, STATUS[reason], { error: reason }, length, headers);
    const wait = (late: { seconds: number }) => fail("rate_limited", { "retry-after": String(late.seconds) });
    if (!["GET /", "POST /key", "POST /copies", "POST /code", "POST /used", "POST /release"].includes(route)) return fail("not_found");

    const now = clock();
    const who = await session(req, route);
    if (typeof who === "string") return fail(who);
    const { userId } = who;
    /** What proves nothing is counted for this session alone. */
    const thisSession = `${userId}@${who.signedInAt}`;

    if (route === "GET /") {
      const record = asSeen(await o.store.read(userId), who, now);
      return record.deletedAt === null ? json(req, 200, describe(userId, record, now)) : fail("gone");
    }

    // A form is what another site can make a browser send without asking first: JSON only.
    if (!/^application\/json\b/i.test(req.headers.get("content-type") ?? "")) return fail("json_only");
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return fail("too_large");
    const text = await textOf(req, MAX_BODY);
    if (text === null) return fail("too_large");
    let b: Record<string, unknown> | null;
    try {
      b = object(JSON.parse(text));
    } catch {
      b = null;
    }
    if (!b) return fail("bad_request");

    /** Not given, and counted: the app is told until the limit, once when it is reached, and no more after. */
    const refused = async (reason: "reauth_needed" | "no_match" | "wrong_proof") => {
      const late = await over(thisSession, "misses", now);
      if (!late || late.first) await tell(route, { type: "refused", userId, at: now, reason: late ? "rate_limited" : reason }, req);
      return late;
    };
    /** An old session is told so however many times it asks: signing in is the one thing that gets it further. */
    const reauth = async () => {
      if (who.signedInAt === -Infinity) o.observe?.({ route, reason: "signed_in_at", detail: "authorize gave no signedInAt, so nothing is released" });
      await refused("reauth_needed");
      return fail("reauth_needed");
    };

    if (route === "POST /release") {
      const [copies, codes] = [await readAsked(b.copies), await readAsked(b.codes)];
      if (!copies || !codes || copies.length + codes.length === 0 || copies.length + codes.length > MAX_ASKED) return fail("bad_request");
      // Before the record is looked at: an old session is told the same whether or not there is a key.
      if (!fresh(who.signedInAt, now)) return reauth();
      // Each of them is counted by itself, and once: asking for one over and over uses up no other.
      const counted = new Map<string, { seconds: number; first: boolean } | null>();
      for (let i = 0; i < TRIES; i += 1) {
        const found = await o.store.read(userId);
        const record = asSeen(found, who, now);
        const there = matching(record, { copies, codes });
        for (const c of [...there.copies, ...there.codes]) {
          if (!c || counted.has(c.id)) continue;
          const late = await over(`${userId}:${c.id}`, "releases", now);
          if (late?.first) await tell(route, { type: "refused", userId, at: now, reason: "rate_limited" }, req);
          counted.set(c.id, late);
        }
        const got = matching(record, { copies, codes }, new Set([...counted].filter(([, late]) => late).map(([id]) => id)));
        if (there.keyId && !got.keyId) return wait([...counted.values()].find((late) => late)!);
        if (!found || !got.keyId) {
          const late = await refused("no_match");
          if (late) return wait(late);
        } else {
          // Written down first, twice: when each copy was handed over, and the app's own log.
          if (!(await o.store.write(userId, handedOver(record, got, now), found.rev))) continue;
          const ways = [...got.copies.flatMap((c) => (c ? [c.place] : [])), ...got.codes.flatMap((c) => (c ? ["code"] : []))];
          if (!(await tell(route, { type: "released", userId, at: now, keyId: got.keyId, ways }, req))) return fail("audit_failed");
        }
        return json(req, 200, {
          copies: copies.map(({ id }, n) => ({ id, half: got.copies[n]?.half ?? null, sealed: got.copies[n]?.sealed ?? null })),
          codes: codes.map(({ id }, n) => ({ id, sealed: got.codes[n]?.sealed ?? null })),
        }, length);
      }
      return fail("busy");
    }

    if (route === "POST /used") {
      const asked = await readAsked([b]);
      if (!asked) return fail("bad_request");
      const late = await over(`${thisSession}:used`, "changes", now);
      if (late) return wait(late);
      const r = await edit(who, now, (record) => markUsed(record, asked[0]!, now));
      return r.ok ? json(req, 200, {}) : fail(r.reason);
    }

    // From here on, changes. The proof says which key each is about, and only starting over asks for a recent sign-in.
    const keyId = await provenKey(b.proof);
    if (!keyId) return fail("bad_request");
    const seen = asSeen(await o.store.read(userId), who, now);
    if (seen.deletedAt !== null) return fail("gone");
    const known = seen.keys.some((k) => k.keyId === keyId);
    /** Counted for that key alone, so nobody without it uses up what whoever holds it may do. */
    const late = async () => {
      const hit = await over(known ? `${userId}:${keyId}` : thisSession, "changes", now);
      if (hit?.first) await tell(route, { type: "refused", userId, at: now, ...(known ? { keyId } : {}), reason: "rate_limited" }, req);
      return hit;
    };

    if (route === "POST /key") {
      const [copy, code] = [await readCopy(b.copy), await readNewCode(b.code)];
      const replaces = b.replaces ?? null;
      if (copy === false || code === false || (replaces !== null && !isId(replaces)) || replaces === keyId) return fail("bad_request");
      if (replaces !== null && !fresh(who.signedInAt, now)) return reauth();
      // A key that isn't there yet, sent to an account that has another: said without counting it, or whoever has a
      // session could keep the person from starting over by asking for nothing.
      if (!known && (currentKey(seen)?.keyId ?? null) !== replaces) return fail("conflict");
      const hit = await late();
      if (hit) return wait(hit);
      const r = await edit(who, now, (record) => setKey(record, { keyId, copy, code, replaces }, terms(now)), (before) => {
        const type = !replaces ? "created" : before.keys.some((k) => k.keyId === keyId) ? "taken_back" : "replaced";
        return tell(route, { type, userId, at: now, keyId, ...(copy ? { ways: [copy.place] } : {}) }, req);
      });
      return r.ok ? json(req, 200, { status: describe(userId, r.record, now), copy: echo(r.record, copy) }) : fail(r.reason);
    }

    if (!isVersion(b.version)) return fail("bad_request");
    const version = b.version;
    if (!known) {
      const hit = await refused("wrong_proof");
      return hit ? wait(hit) : fail("wrong_proof");
    }

    if (route === "POST /copies") {
      const copy = await readCopy(b.copy);
      const end = b.end === "all" ? "all" : (b.end ?? []);
      const when = b.when ?? "later";
      const drop = b.drop ?? [];
      if (copy === false || (end !== "all" && !(Array.isArray(end) && end.length <= 64 && end.every(isId))) || (when !== "later" && when !== "now") || !Array.isArray(drop) || drop.length > MAX_ASKED) return fail("bad_request");
      const dropped = await Promise.all(drop.map(provenKey));
      if (!dropped.every((id) => id !== null)) return fail("bad_request");
      const hit = await late();
      if (hit) return wait(hit);
      const r = await edit(who, now, (record) => changeCopies(record, { keyId, version, copy, end: end as string[] | "all", when, drop: dropped }, terms(now)));
      if (!r.ok) return fail(r.reason);
      if (r.record !== r.before) {
        if (copy) await tell(route, { type: "copy_added", userId, at: now, keyId, ways: [copy.place] }, req);
        // Asked for, or the one used longest ago when there were too many: told the same.
        const after = currentKey(r.record)!.copies;
        if (currentKey(r.before)!.copies.some((c) => c.endsAt === null && after.find((x) => x.id === c.id)?.endsAt !== null)) await tell(route, { type: "copies_ended", userId, at: now, keyId }, req);
      }
      return json(req, 200, { status: describe(userId, r.record, now), copy: echo(r.record, copy) });
    }

    const code = await readNewCode(b.code);
    if (!code) return fail("bad_request");
    const hit = await late();
    if (hit) return wait(hit);
    const r = await edit(who, now, (record) => changeCode(record, { keyId, version, code }, terms(now)), () => tell(route, { type: "code_changed", userId, at: now, keyId }, req));
    return r.ok ? json(req, 200, { status: describe(userId, r.record, now) }) : fail(r.reason);
  }

  /** The copy just sent, as it is kept: the device opens it with what its cloud gives back before it counts on it. */
  const echo = (record: KeyRecord, copy: NewCopy | null) => {
    const kept = copy && currentKey(record)?.copies.find((c) => c.id === copy.id);
    return kept ? { id: kept.id, version: kept.version, half: kept.half, sealed: kept.sealed } : null;
  };

  return {
    async fetch(req) {
      try {
        return await handle(req);
      } catch (e) {
        const { pathname } = new URL(req.url);
        o.observe?.({ route: `${req.method} ${pathname}`, reason: "internal", detail: (e as Error)?.message });
        return json(req, 500, { error: "internal" }, pathname.endsWith("/release") ? RELEASE_BYTES : 0);
      }
    },
    async status(userId) {
      const now = clock();
      return describe(userId, swept((await o.store.read(userId))?.record ?? emptyRecord(), now), now);
    },
    async deleteUser(userId) {
      const now = clock();
      for (let i = 0; i < TRIES; i += 1) {
        const found = await o.store.read(userId);
        if (!(await o.store.write(userId, deleted(found?.record ?? emptyRecord(), { now, mark: newId() }), found?.rev ?? null))) continue;
        const had = !!found && found.record.keys.length > 0;
        if (had) await tell("deleteUser", { type: "deleted", userId, at: now }, null);
        return had;
      }
      throw new Error("direct-keys: the record kept changing while the account was being deleted; try again");
    },
    async prune() {
      const now = clock();
      let changed = 0;
      for (const userId of await o.store.due(now, 1000)) {
        try {
          const found = await o.store.read(userId);
          if (!found) continue;
          const next = swept(found.record, now);
          const ok = isSpent(next, now) ? await o.store.remove(userId, found.rev) : await o.store.write(userId, next, found.rev);
          if (ok) changed += 1;
        } catch (e) {
          // One record that can't be read (a later version's, say) is told of, and doesn't keep the others' from going.
          o.observe?.({ route: "prune", reason: "record", detail: (e as Error)?.message });
        }
      }
      await o.store.pruneHits(now);
      return changed;
    },
  };
}
