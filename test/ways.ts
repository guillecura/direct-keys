/**
 * Every way a phone may find things, and what each call says from there: by what it has, what its app brings, what the
 * server says and what the person's cloud holds. The Swift and Kotlin clients start from the same ones, the very text this
 * one keeps included, and have to say what it says (test/serve.ts, `/test/ways`): no list of cases kept by hand, and none
 * that only one of them has.
 */
import { b64url } from "../src/bytes.ts";
import { KeysError, memoryDevice, memoryPersonal, type Forgotten, type Opened, type OlderKey, type PersonalStore } from "../src/client.ts";
import { accountTag, keyId, newId, newKey, writeHalf } from "../src/format.ts";
import type { Local } from "../src/local.ts";
import type { Status } from "../src/server.ts";
import { ANA, DAY, MINUTE, T0, world } from "./helpers.ts";

export interface Way {
  /** How many keys the account has had: none, its `own`, or its `own` and one `given` up. */
  account: 0 | 1 | 2;
  /** What is in this phone's cloud: whose halves, or why there are none. */
  cloud: "none" | "empty" | "own" | "given" | "own given" | "foreign" | "damaged" | "refused";
  /** The keys this phone has, by name: those of the account, and a `stray` one that nobody else has. */
  has: string;
  /** The one it takes for the account's; empty when it doesn't have it. */
  uses: string;
  /** The account's key has a recovery code. */
  code: boolean;
  /** How the key it uses came to be the account's here: known to be, only heard of on another server, or a first one, made before the server's or after it. */
  came: "known" | "heard" | "first, before it" | "first, after it";
  /**
   * What this phone remembers of the server: nothing; its first change; its last one, with another in its place since or
   * without. Or one of another's, which had the same ways back, or only the code, or only the copies; or none of them, for a
   * day or for more than a week.
   */
  seen: "" | "first" | "last" | "last, and another since" | "another's" | "another's, with its code" | "another's, with its copies" | "another's for a day" | "another's for a week";
  /** What it remembers of that code: nothing, that it is the last, one from before it or after it, there or elsewhere, or that it sent it and was never answered. */
  paper: "" | "it" | "before" | "before elsewhere" | "after elsewhere" | "never answered";
  call: "open" | "take own" | "take given" | "take stray" | "take new" | "startOver" | "openOlder" | "forget" | "rotate" | "rotate now" | "rotate everywhere now" | "code";
  /** With `open`: the app's own key, and whether a first one may be made. */
  brings: string;
  create: boolean;
  /** The person has just signed in. */
  fresh: boolean;
}

function* every(): Generator<Way> {
  const calls = ["take own", "take given", "take stray", "take new", "startOver", "openOlder", "forget", "rotate", "rotate everywhere now", "code"] as const;
  for (const account of [0, 1, 2] as const) {
    for (const cloud of ["none", "empty", "own", "given", "own given", "foreign", "damaged", "refused"] as const) {
      for (const has of ["", "own", "given", "stray", "own stray", "given stray", "own given", "own given stray"]) {
        for (const uses of ["", ...has.split(" ").filter(Boolean)]) {
          const at = { account, cloud, has, uses, code: false, came: "known", seen: "", paper: "" } as const;
          for (const brings of ["", "own", "given", "stray", "new"]) {
            // Only an account with no key has one to make, and only a half asks for a recent sign-in.
            for (const create of account ? [true] : [true, false]) {
              for (const fresh of /own|given/.test(cloud) ? [true, false] : [true]) yield { ...at, call: "open", brings, create, fresh };
            }
          }
          for (const call of calls) yield { ...at, call, brings: "", create: false, fresh: true };
        }
      }
    }
  }
  // What a phone that has the account's key remembers of the server and of the paper, right or wrong.
  const rest = { brings: "", create: false, fresh: true } as const;
  for (const [has, uses] of [["own", "own"], ["own stray", "stray"]] as const) {
    for (const cloud of ["none", "own"] as const) {
      for (const seen of ["", "first", "last", "last, and another since", "another's", "another's, with its code", "another's, with its copies", "another's for a day", "another's for a week"] as const) {
        for (const code of [false, true]) {
          for (const paper of code ? ["", "it", "before", "before elsewhere", "after elsewhere", "never answered"] as const : ["", "after elsewhere"] as const) {
            for (const call of ["open", "forget", "rotate now", "code"] as const) yield { account: 1, cloud, has, uses, code, came: "known", seen, paper, call, ...rest };
          }
        }
      }
    }
  }
  // And one that uses a key that this server never heard of, however it came to.
  for (const account of [1, 2] as const) {
    for (const cloud of ["none", "own", "own given"] as const) {
      for (const has of ["stray", "own stray", "given stray"]) {
        for (const came of ["known", "heard", "first, before it", "first, after it"] as const) {
          for (const seen of ["last", "last, and another since", "another's", "another's for a week"] as const) {
            for (const code of [false, true]) {
              for (const call of ["open", "openOlder", "take own", "take stray"] as const) yield { account, cloud, has, uses: "stray", code, came, seen, paper: "", call, ...rest };
            }
          }
        }
      }
    }
  }
}
/** Not those that name a key the account never had, or take back one that isn't there. */
const possible = (w: Way): boolean => {
  const named = `${w.cloud} ${w.has} ${w.brings}`;
  const taken = /^take (own|given|stray)$/.exec(w.call)?.[1];
  return (w.account > 0 || !named.includes("own")) && (w.account > 1 || !named.includes("given")) && (!taken || w.has.includes(taken));
};
export const ways: Way[] = [...every()].filter(possible);

/** What this phone has written down, as src/client.ts does. */
function remembered(way: Way, s: Status, keys: { id: string; root: string }[], id: Record<string, string>): Local {
  const [code, copies] = [s.key?.code ? [s.key.code.id] : [], (s.key?.copies ?? []).filter((c) => c.endsAt === null).map((c) => c.id)];
  const last = { change: s.change, mark: s.marks.at(-1) ?? "", at: s.now, ways: [...code, ...copies] };
  const other = { ...last, mark: newId() };
  const seen = {
    "": null, first: { change: 1, mark: s.marks[0] ?? "", at: (s.key?.since ?? 0) - 1, ways: [] }, last, "last, and another since": { ...last, away: s.now - DAY },
    "another's": other, "another's, with its code": { ...other, ways: code }, "another's, with its copies": { ...other, ways: copies },
    "another's for a day": { ...other, ways: [], away: s.now - DAY }, "another's for a week": { ...other, ways: [], away: s.now - 8 * DAY },
  }[way.seen];
  const since = s.key?.since ?? 0;
  const came = { known: { known: true as const }, heard: {}, "first, before it": { known: true as const, first: since - 1 }, "first, after it": { known: true as const, first: since + 1 } }[way.came];
  const made = s.key?.code ?? { id: newId(), createdAt: s.now };
  // The one from before there has a later date: the server's clock was ahead then, and its names say what the date doesn't.
  const paper = {
    "": {}, it: { code: { id: made.id, at: made.createdAt, mark: last.mark } }, before: { code: { id: newId(), at: made.createdAt + 1, mark: s.marks[0] ?? "" } },
    "before elsewhere": { code: { id: newId(), at: made.createdAt - 1, mark: newId() } }, "after elsewhere": { code: { id: newId(), at: made.createdAt + 1, mark: newId() } },
    "never answered": { asked: [made.id] },
  }[way.paper];
  return { v: 1, current: id[way.uses] ?? null, keys: keys.map((k) => ({ ...k, ...(k.id === id.own ? paper : {}), ...(k.id === id[way.uses] ? came : {}) })), making: null, seen };
}

/** The account as another phone made it, and this one as the way says: `who` it is, and `when` it finds things so. */
export async function phoneIn(way: Way, who = ANA, when = T0 + DAY) {
  const w = world();
  w.clock.now = when - 12 * MINUTE;
  const other = w.device({ userId: who });
  const key: Record<string, Uint8Array> = { stray: newKey(), new: newKey() };
  const made = async (r: Promise<Opened>) => { const o = await r; if (o.state !== "open") throw new Error(o.state); return o.key.bytes; };
  if (way.account) key.own = await made(other.open());
  if (way.account > 1) [key.given, key.own] = [key.own!, await made(other.keys.startOver())];
  const id: Record<string, string> = {};
  for (const [name, bytes] of Object.entries(key)) id[name] = await keyId(new Uint8Array(bytes), who);
  w.clock.now += MINUTE;
  const paper = way.code ? await other.keys.newCode() : null;
  await paper?.save();
  const cloud = memoryPersonal();
  const halves = [...(other.personal as typeof cloud).entries];
  for (const [name, text] of halves) if (way.cloud.split(" ").some((n) => id[n] && text.includes(id[n]!))) cloud.entries.set(name, text);
  if (way.cloud === "foreign" || way.cloud === "damaged") {
    const [half, account] = [newId(), await accountTag("default", who)];
    const text = await writeHalf({ keyId: newId(), id: half, version: 1, madeAt: w.clock.now, personal: newKey() });
    cloud.entries.set(`${account}/${half}`, way.cloud === "damaged" ? text.slice(0, -9) : text);
  }
  w.clock.now = when;
  const has = way.has.split(" ").filter(Boolean);
  const local = memoryDevice(has.length ? JSON.stringify(remembered(way, await w.server.status(who), has.map((n) => ({ id: id[n]!, root: b64url(new Uint8Array(key[n]!)) })), id)) : null);
  /** What another client needs to start from here too. */
  const start = {
    keys: Object.fromEntries(Object.entries(key).map(([n, bytes]) => [n, b64url(new Uint8Array(bytes))])), text: local.text,
    entries: [...cloud.entries].map(([name, text]) => ({ id: name.split("/")[1]!, text })), record: (await w.store.read(who))?.record ?? null,
  };
  const personal: PersonalStore | null = way.cloud === "none" ? null : way.cloud === "refused" ? { ...cloud, list: () => Promise.reject(new Error("no")) } : cloud;
  const phone = w.device({ userId: who, personal, store: local, signedInAt: way.fresh ? w.clock.now : w.clock.now - DAY });
  const { keys } = phone;
  const run = async (): Promise<Opened | Forgotten | string> => {
    try {
      if (way.call === "open") return await phone.open({ create: way.create, ...(way.brings ? { adopt: key[way.brings]! } : {}) });
      if (way.call.startsWith("take ")) return await keys.takeBack({ bytes: key[way.call.slice(5)]! });
      if (way.call === "startOver") return await keys.startOver();
      if (way.call === "openOlder") return await keys.openOlder();
      if (way.call === "forget") return await keys.forget();
      if (way.call === "code") await (await keys.newCode()).save();
      else await keys.rotate({ rotate: {}, "rotate now": { now: true } }[way.call as string] ?? { everywhere: true, now: true, withoutCode: true });
      return "done";
    } catch (e) {
      if (e instanceof KeysError) return e.reason;
      throw e;
    }
  };
  return { w, phone, id, local, cloud, paper: paper?.code ?? null, start, run };
}

/** An answer as one line, with the keys by their names, to be the same in the three languages. */
export function said(r: Opened | Forgotten | string, id: Record<string, string>): string {
  const name = (of: string) => Object.keys(id).find((n) => id[n] === of) ?? "another";
  const older = (list: OlderKey[]) => list.map((k) => [name(k.id), k.key && "here", k.until !== null && "until", k.half && "half", k.code && "code"].filter(Boolean).join("+")).join(" ");
  if (typeof r === "string") return r;
  if ("done" in r) return r.done ? "forgotten" : `kept ${r.last.map(name).join(" ")}`.trim();
  const what = {
    open: () => r.state === "open" && [name(r.key.id), r.how, r.checked ? "checked" : "unchecked", r.problem ?? "fine", r.personal, `code ${r.code}`],
    locked: () => r.state === "locked" && [r.why, r.problem ?? "fine", `code ${r.code}`],
    later: () => r.state === "later" && [r.reason],
    "sign-in": () => [],
    empty: () => [],
  }[r.state]() || [];
  return [r.state, ...what, "|", older(r.older)].join(" ").trim();
}

/** What there is after a call: the keys this phone has, the one it uses and what it remembers; the account's, and those given up. */
export function left(local: Local | null, s: Status, id: Record<string, string>): string {
  const name = (of: string) => Object.keys(id).find((n) => id[n] === of) ?? "another";
  const names = (ids: string[]) => ids.map(name).sort().join(" ") || "none";
  const [keys, seen] = [local?.keys ?? [], local?.seen];
  const own = keys.find((k) => k.id === s.key?.keyId);
  const server = !seen ? "nothing" : seen.mark === s.marks.at(-1) ? "its last change" : s.marks.includes(seen.mark) ? "a change of its" : "another server";
  const paper = !own?.code ? "none" : own.code.id === s.key?.code?.id ? "it" : "another";
  return [
    `phone: ${names(keys.map((k) => k.id))}, uses ${local?.current ? name(local.current) : "none"}`,
    `known ${names(keys.filter((k) => k.known).map((k) => k.id))}, first ${names(keys.filter((k) => k.first !== undefined).map((k) => k.id))}`,
    `remembers ${server} with ${seen?.ways.length ?? 0}${seen?.away === undefined ? "" : " and this one since"}, code ${paper}, unanswered ${own?.asked?.length ?? 0}`,
    `account: ${s.key ? name(s.key.keyId) : "none"}, given up ${names(s.givenUp.map((k) => k.keyId))}, destroyed ${names(s.endedKeys)}`,
  ].join("; ");
}
