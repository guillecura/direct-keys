/**
 * What a device does, decided from what it can see: the key it holds, what the server says, and the halves in the
 * person's cloud. Plain functions, the same table in the three clients; vectors/v1.json has the cases they all pass.
 *
 * | This device | The server | The person's cloud | Then |
 * |---|---|---|---|
 * | a key | can't be read | | use it, unchecked |
 * | none | can't be read | | wait: nothing is made |
 * | a key | has none | | put it there as the account's |
 * | none | has none | | make the first one, unless told not to |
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
  /** Read: the ids of the copies its halves open, how many belong to none, and how many are damaged. */
  | { state: "read"; matching: string[]; others: number; damaged: number };

export type LockedReason =
  /** The person's cloud has no half for this account: cleared, another cloud account, or still on its way. */
  | "no-half"
  /** It has one, of a copy the server doesn't have: another account's cloud, or an old copy restored. It is left as it is. */
  | "other-half"
  /** It has one that can't be read: cut short, or altered. It is left as it is. */
  | "damaged-half"
  /** There is no such cloud here, or it can't be used now. */
  | "no-store"
  /** Both halves are here and the seal doesn't open, or opens another key: something on the server was changed. */
  | "mismatch";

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
  if (s.account === "none") return s.here !== "none" ? { do: "publish" } : s.create ? { do: "create" } : { do: "empty" };
  if (s.here === "same") return { do: "use", checked: true };
  if (s.halves.state !== "read") return { do: "locked", why: "no-store" };
  if (s.halves.matching.length) return { do: "release", copies: s.halves.matching };
  return { do: "locked", why: s.halves.others ? "other-half" : s.halves.damaged ? "damaged-half" : "no-half" };
}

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

/** How old a half the server knows nothing of must be before a device that holds the key clears it. */
export const STRAY_MS = 7 * 86_400_000;

/**
 * The halves in the cloud that open nothing any more, of those of the account's own keys: of copies the server no longer
 * has, made more than a week ago, so none is one another device is putting there right now. Only a device with the
 * account's key and a copy that works asks this, so what it clears is never the only way back.
 */
export function strays(halves: { id: string; madeAt: number }[], known: string[], now: number): string[] {
  return halves.filter((h) => !known.includes(h.id) && now - h.madeAt > STRAY_MS).map((h) => h.id);
}
