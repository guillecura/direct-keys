/**
 * What a device does, decided from what it can see: the key it holds, what the server says, and the halves in the
 * person's cloud. Plain functions, the same table in the three clients; vectors/v1.json has the cases they all pass.
 *
 * | This device | The server | The person's cloud | Then |
 * |---|---|---|---|
 * | a key | can't be read | | use it, unchecked |
 * | none | can't be read | | wait: nothing is made |
 * | a key | has none | | put it there as the account's |
 * | none | has none | nothing | make the first one, unless told not to |
 * | none | has none | a half made minutes ago | wait: another device is making the first one |
 * | none | has none | any other half | say so: the server lost a key, and none is made in its place |
 * | the account's key | has it | | use it; put a copy in the cloud if none of its halves opens one |
 * | none, or another key | has one | a half of one of its copies | ask for the other half |
 * | none, or another key | has one | anything else | the recovery code: never a new key, never a write |
 */

/** The halves in the person's cloud, against the copies the server lists. */
export type HalvesSeen =
  /** The app gave no place for them. */
  | { state: "no-store" }
  /** There is one, and it couldn't be read. */
  | { state: "unreadable" }
  /**
   * Read: the ids of the copies of the account's key its halves open, how many open one of a key that was given up, how
   * many belong to none (and how many of those were made minutes ago, `underWay`), and how many are damaged.
   */
  | { state: "read"; matching: string[]; earlier: number; others: number; recent: number; damaged: number };

export type LockedReason =
  /** The person's cloud has no half for this account: cleared, another cloud account, or still on its way. */
  | "no-half"
  /** Its half is of a key that was given up: somebody started over. `openOlder()` opens that one, and `takeBack()` makes it the account's again. */
  | "given-up"
  /** It has one, of a copy the server doesn't have: another account's cloud, or an old copy restored. It is left as it is. */
  | "other-half"
  /** It has one that can't be read: cut short, or altered. It is left as it is. */
  | "damaged-half"
  /** There is no such cloud here, or it can't be used now (`personalProblem` says why). */
  | "no-store"
  /** Both halves are here and the seal doesn't open, or opens another key: something on the server was changed. */
  | "mismatch"
  /** The server says that the account has no key, and this cloud has a half of one: the server lost it, or it is another server's. */
  | "lost";

export type Step =
  | { do: "use"; checked: boolean }
  | { do: "wait" }
  | { do: "publish" }
  | { do: "create" }
  | { do: "empty" }
  | { do: "release"; copies: string[] }
  | { do: "locked"; why: LockedReason };

export interface Seen {
  /** This device's key: none, the account's (`same`), or one that isn't (`other`). `same` needs the server to say so. */
  here: "none" | "same" | "other";
  account: "unknown" | "none" | "key";
  halves: HalvesSeen;
  /** Whether a first key may be made. */
  create: boolean;
}

export function step(s: Seen): Step {
  if (s.account === "unknown") return s.here === "none" ? { do: "wait" } : { do: "use", checked: false };
  const { halves } = s;
  if (s.account === "none") {
    if (s.here !== "none") return { do: "publish" };
    if (halves.state === "read" && halves.recent > 0) return { do: "wait" };
    if (halves.state === "read" && halves.others + halves.damaged > 0) return { do: "locked", why: "lost" };
    return s.create ? { do: "create" } : { do: "empty" };
  }
  if (s.here === "same") return { do: "use", checked: true };
  if (halves.state !== "read") return { do: "locked", why: "no-store" };
  if (halves.matching.length) return { do: "release", copies: halves.matching };
  return { do: "locked", why: halves.earlier ? "given-up" : halves.others ? "other-half" : halves.damaged ? "damaged-half" : "no-half" };
}

/** What a device remembers of the server, by its clock: how many changes there had been at `at`, and the last one's name. */
export interface LastSeen {
  change: number;
  mark: string;
  at: number;
  /** The ways back to the account's key that there were: the ids of its recovery code and of its copies in use. */
  ways: string[];
  /** Since when the server isn't the one that had that change. */
  away?: number;
}

/**
 * Whether the server goes on from what the device saw: it has that change among those it names, which are the last ones,
 * or there have been more after it than it names. One that doesn't was put back from a backup, or is another.
 */
export const goesOn = (seen: LastSeen | null, s: { change: number; marks: string[] }): boolean =>
  seen === null || s.marks.includes(seen.mark) || s.change - seen.change >= s.marks.length;

/** A server that isn't the one a device knew is taken for good after a week: until then, that one may come back. */
export const AWAY_MS = 7 * 86_400_000;

/** What to remember after hearing the server: its last change if it goes on, or was taken for good; and since when it doesn't. */
export function follow(seen: LastSeen | null, s: { now: number; change: number; marks: string[]; ways: string[] }): LastSeen | null {
  if (seen && !goesOn(seen, s) && s.now - (seen.away ?? s.now) < AWAY_MS) return seen.away === undefined ? { ...seen, away: s.now } : seen;
  const mark = s.marks.at(-1);
  if (mark === undefined) return null;
  const same = seen?.mark === mark && seen.away === undefined && seen.ways.join() === s.ways.join();
  return same ? seen : { change: s.change, mark, at: s.now, ways: s.ways };
}

/**
 * Whether the key in use here stays in use against a server that shows another, there since `since`, and has never heard of
 * this one: it isn't among those it has, nor among those it destroyed. It stays when it is known to be the account's (the
 * server this device knew said so, or this device put it in the place of another) and the other isn't news: then a backup
 * took that server's place, or this is another. One that was only heard of on another server goes when the known one is back.
 * And a first key never counts against one that the account already had: it was made while the server had no data, or not its own.
 */
export const stands = (key: { known?: boolean; first?: number }, seen: LastSeen | null, since: number): boolean =>
  key.known === true && seen !== null && since <= seen.at && (key.first === undefined || since >= key.first);

/** How long another device may take to make the account's first key: its half goes to the cloud before the server has the rest. */
export const MAKING_MS = 10 * 60_000;

/** Whether a half the server knows nothing of may be of a key that is being made right now (`madeAt` is the server's clock). */
export const underWay = (madeAt: number, now: number): boolean => Math.abs(now - madeAt) < MAKING_MS;

/** How long before a copy goes a device whose cloud has only that one puts another. */
export const RENEW_MS = 7 * 86_400_000;

/**
 * For a device that holds the account's key: whether its cloud still opens a copy. `keep` when a half of its is of a
 * copy with time left; `add` when none is, which adds one beside whatever is there; `leave` when the cloud can't be
 * read, or there is none.
 */
export function copyStep(s: { halves: HalvesSeen; copies: { id: string; endsAt: number | null }[]; now: number }): "keep" | "add" | "leave" {
  if (s.halves.state !== "read") return "leave";
  const { matching } = s.halves;
  return s.copies.some((c) => matching.includes(c.id) && (c.endsAt === null || c.endsAt - s.now > RENEW_MS)) ? "keep" : "add";
}

/**
 * The halves to take out of the cloud, by their ids: those of a copy that the server says it had and destroyed. One it
 * says nothing of is left alone, however old: the server may be another, or have gone back in time, and that half be the
 * good one.
 */
export const strays = (halves: string[], copies: string[], ended: string[]): string[] => halves.filter((id) => ended.includes(id) && !copies.includes(id));
