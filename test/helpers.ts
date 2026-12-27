import type { PGlite } from "@electric-sql/pglite";
import { createKeys, httpKeys, memoryDevice, memoryPersonal, type DeviceStore, type KeyCall, type Keys, type Opened, type PersonalStore } from "../src/client.ts";
import { createKeyServer, memoryStore, type KeyEvent, type KeyServerOptions, type KeyStore } from "../src/index.ts";
import { pgStore } from "../src/postgres.ts";

export const ANA = "7d1f3c2e-0b7e-4e2b-9a49-3c1b8e7e2f10";
export const LEO = "0b0f6a52-6a0e-4a3f-8d8e-52c1f2d5a9c4";
export const T0 = 1_764_700_000_000;
export const MINUTE = 60_000;
export const DAY = 86_400_000;

/** One database for a whole test file: starting PGlite is the slow part. */
export async function pglite(): Promise<PGlite> {
  // Only here: what the Swift and Kotlin tests run (serve.ts) needs nothing installed.
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  await db.waitReady;
  return db;
}

let prefixes = 0;
/** A Postgres store of its own in that database. */
export const freshPg = (db: PGlite) => pgStore(db, { tablePrefix: `t${(prefixes += 1)}_` });

export interface Session {
  userId: string;
  signedInAt: number | null;
}

/** The app's session as these tests send it: `Bearer <user>|<when they signed in>`. */
export const bearer = (s: Session) => ({ authorization: `Bearer ${encodeURIComponent(s.userId)}|${s.signedInAt ?? ""}` });
const authorize = (req: Request) => {
  const [user, at] = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "").split("|");
  return user ? { userId: decodeURIComponent(user), signedInAt: at ? Number(at) : null } : null;
};

/** Numbers at random that a seed gives again (Mulberry32), within 32 bits all along: past 2^53 they would fall into a short cycle. */
export const dice = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

/** What stops a device: thrown at an operation, and at every one after it, as when a phone dies. */
export class PowerCut extends Error {}

/** Cuts the power at the `at`th operation of a device: before it happens, or right after, when its answer is lost. */
export interface Cut {
  at: number;
  after: boolean;
}

export function world(o: Partial<KeyServerOptions> & { store?: KeyStore } = {}) {
  const clock = { now: T0 };
  const store = o.store ?? memoryStore();
  const events: KeyEvent[] = [];
  const observed: unknown[] = [];
  const server = createKeyServer({
    authorize, now: () => clock.now, audit: (e) => void events.push(e), observe: (e) => void observed.push(e), ...o, store,
  });
  const requests: { method: string; path: string; body: string; status: number }[] = [];
  const send = async (session: Session, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> => {
    const text = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const res = await server.fetch(new Request(`https://api.example.com/keys${path}`, { method, headers: { "content-type": "application/json", ...bearer(session), ...headers }, body: text }));
    requests.push({ method, path, body: text ?? "", status: res.status });
    return res;
  };

  /** A device of a person's: its own store, a cloud (its own unless given one to share), and a session it can renew. */
  function device(d: { userId?: string; personal?: PersonalStore | null; store?: DeviceStore; signedInAt?: number | null; cut?: Cut; namespace?: string } = {}) {
    const session: Session = { userId: d.userId ?? ANA, signedInAt: d.signedInAt === undefined ? clock.now : d.signedInAt };
    const local = d.store ?? memoryDevice();
    const personal = d.personal === undefined ? memoryPersonal() : d.personal;
    let count = 0;
    let dead = false;
    const power = async <T>(work: () => Promise<T>): Promise<T> => {
      if (dead) throw new PowerCut();
      count += 1;
      if (d.cut?.at !== count) return work();
      dead = true;
      if (d.cut.after) await work();
      throw new PowerCut();
    };
    const call: KeyCall = httpKeys({
      url: "https://api.example.com/keys/",
      headers: () => bearer(session),
      fetch: (async (url: string, init: RequestInit) => {
        const headers = Object.fromEntries(new Headers(init.headers));
        return send(session, init.method!, new URL(url).pathname.replace(/^\/keys/, ""), init.body ?? undefined, headers);
      }) as unknown as typeof fetch,
    });
    const keys: Keys = createKeys({
      userId: session.userId,
      server: (method, path, body) => power(() => call(method, path, body)),
      // Each is another phone, and not another tab of one page: nothing to take turns over.
      device: { read: () => power(() => local.read()), write: (text) => power(() => local.write(text)), alone: null },
      personal: personal && {
        place: personal.place,
        list: (account) => power(() => personal.list(account)),
        add: (account, entry) => power(() => personal.add(account, entry)),
        remove: (account, id) => power(() => personal.remove(account, id)),
      },
      namespace: d.namespace,
    });
    return {
      keys, session, local, personal,
      /** `open()`, and all it ends up saying: with the key on the device, what the server and the cloud say once it was handed over. */
      open: async (how: { create?: boolean; adopt?: Uint8Array } = {}): Promise<Opened> => {
        const r = await keys.open({ create: true, ...how });
        return r.state === "open" && r.check ? r.check : r;
      },
      signIn: () => void (session.signedInAt = clock.now),
      /** Operations so far: how many places the power can be cut at. */
      get count() {
        return count;
      },
      /** The same device after a restart: a new client over what was kept. */
      restarted: () => device({ ...d, userId: session.userId, personal, store: local, signedInAt: session.signedInAt, cut: undefined }),
    };
  }
  return { clock, store, server, events, observed, requests, send, device };
}

export type Device = ReturnType<ReturnType<typeof world>["device"]>;

export function opened(r: Opened): Extract<Opened, { state: "open" }> {
  if (r.state !== "open") throw new Error(`not open: ${JSON.stringify(r)}`);
  return r;
}

export const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
/** The root key an `open()` gave, as text to compare. */
export const root = (r: Opened) => hex(opened(r).key.bytes);
/** The older keys that are on the device, as text too. */
export const olderHere = (r: Opened) => r.older.flatMap((k) => (k.key ? [hex(k.key.bytes)] : []));
