/**
 * Every way a phone may find things, and what each call says from there: by what it has, what its app brings, what the
 * server says and what the person's cloud holds. The Swift and Kotlin clients go through the same ones, against what the
 * TypeScript client says (test/serve.ts, `/test/ways`): no list of cases kept by hand, and none that only one of them has.
 */
import { b64url } from "../src/bytes.ts";
import { KeysError, memoryDevice, memoryPersonal, type Forgotten, type Opened, type OlderKey, type PersonalStore } from "../src/client.ts";
import { accountTag, keyId, newId, newKey, writeHalf } from "../src/format.ts";
import type { Status } from "../src/server.ts";
import { ANA, DAY, MINUTE, world } from "./helpers.ts";

export interface Way {
  /** How many keys the account has had: none, its `own`, or its `own` and one `given` up. */
  account: 0 | 1 | 2;
  /** What is in this phone's cloud: whose halves, or why there are none. */
  cloud: "none" | "empty" | "own" | "given" | "own given" | "foreign" | "damaged" | "refused";
  /** The keys this phone has, by name: those of the account, and a `stray` one that nobody else has. */
  has: string;
  /** The one it takes for the account's; empty when it doesn't have it. */
  uses: string;
  call: "open" | "take own" | "take given" | "take stray" | "take new" | "startOver" | "openOlder" | "forget" | "rotate" | "rotate everywhere now" | "code";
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
          const at = { account, cloud, has, uses };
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
}
/** Not those that name a key the account never had, or take back one that isn't there. */
const possible = (w: Way): boolean => {
  const named = `${w.cloud} ${w.has} ${w.brings}`;
  const taken = /^take (own|given|stray)$/.exec(w.call)?.[1];
  return (w.account > 0 || !named.includes("own")) && (w.account > 1 || !named.includes("given")) && (!taken || w.has.includes(taken));
};
export const ways: Way[] = [...every()].filter(possible);

/** The account as another phone made it, and this one as the way says. */
export async function phoneIn(way: Way) {
  const w = world();
  const other = w.device();
  const key: Record<string, Uint8Array> = { stray: newKey(), new: newKey() };
  const made = async (r: Promise<Opened>) => { const o = await r; if (o.state !== "open") throw new Error(o.state); return o.key.bytes; };
  if (way.account) key.own = await made(other.open());
  if (way.account > 1) [key.given, key.own] = [key.own!, await made(other.keys.startOver())];
  const id: Record<string, string> = {};
  for (const [name, bytes] of Object.entries(key)) id[name] = await keyId(new Uint8Array(bytes), ANA);
  const has = way.has.split(" ").filter(Boolean);
  const local = memoryDevice(has.length ? JSON.stringify({ v: 1, current: id[way.uses] ?? null, keys: has.map((n) => ({ id: id[n], root: b64url(new Uint8Array(key[n]!)) })), making: null, seen: null }) : null);
  const cloud = memoryPersonal();
  const halves = [...(other.personal as typeof cloud).entries];
  for (const [name, text] of halves) if (way.cloud.split(" ").some((n) => id[n] && text.includes(id[n]!))) cloud.entries.set(name, text);
  if (way.cloud === "foreign" || way.cloud === "damaged") {
    const [half, account] = [newId(), await accountTag("default", ANA)];
    const text = await writeHalf({ keyId: newId(), id: half, version: 1, madeAt: w.clock.now, personal: newKey() });
    cloud.entries.set(`${account}/${half}`, way.cloud === "damaged" ? text.slice(0, -9) : text);
  }
  w.clock.now += 11 * MINUTE;
  const personal: PersonalStore | null = way.cloud === "none" ? null : way.cloud === "refused" ? { ...cloud, list: () => Promise.reject(new Error("no")) } : cloud;
  const phone = w.device({ personal, store: local, signedInAt: way.fresh ? w.clock.now : w.clock.now - DAY });
  const { keys } = phone;
  const run = async (): Promise<Opened | Forgotten | string> => {
    try {
      if (way.call === "open") return await phone.open({ create: way.create, ...(way.brings ? { adopt: key[way.brings]! } : {}) });
      if (way.call.startsWith("take ")) return await keys.takeBack({ bytes: key[way.call.slice(5)]! });
      if (way.call === "startOver") return await keys.startOver();
      if (way.call === "openOlder") return await keys.openOlder();
      if (way.call === "forget") return await keys.forget();
      if (way.call === "code") await (await keys.newCode()).save();
      else await keys.rotate(way.call === "rotate" ? {} : { everywhere: true, now: true, withoutCode: true });
      return "done";
    } catch (e) {
      if (e instanceof KeysError) return e.reason;
      throw e;
    }
  };
  return { w, phone, id, local, cloud, run };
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

/** What there is after a call: the keys this phone has and the one it uses, the account's and those given up. */
export function left(local: { current: string | null; keys: { id: string }[] } | null, s: Status, id: Record<string, string>): string {
  const name = (of: string) => Object.keys(id).find((n) => id[n] === of) ?? "another";
  const names = (ids: string[]) => ids.map(name).sort().join(" ") || "none";
  return `phone: ${names(local?.keys.map((k) => k.id) ?? [])}, uses ${local?.current ? name(local.current) : "none"}; account: ${s.key ? name(s.key.keyId) : "none"}, given up ${names(s.givenUp.map((k) => k.keyId))}`;
}
