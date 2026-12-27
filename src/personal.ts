/**
 * Where half A lives: a place only the person reaches, their own cloud. On a phone it is iCloud Keychain, Google Block
 * Store or HUAWEI Drive, through the Swift and Kotlin clients; here, the interface they all follow and one in memory
 * for tests. A browser has no such place: a web app opens the key with the recovery code.
 */

/** One entry of a person's cloud: a copy's id, and its half as text (`writeHalf`). */
export interface PersonalEntry {
  id: string;
  text: string;
}

export interface PersonalStore {
  /** What this place is called on the server, beside each copy whose half is in it: lower-case letters, digits and hyphens. */
  readonly place: string;
  /**
   * Every entry kept for that account. An empty list means it was looked at and there are none: a place that can't be
   * read now (no network, not signed in) throws a `PersonalStoreError`, never answers empty.
   */
  list(account: string): Promise<PersonalEntry[]>;
  /**
   * Keeps an entry under its id, beside the others. It never takes the place of one: the same id with the same text is
   * done already, and with another text it throws. A half may be the only one there is.
   */
  add(account: string, entry: PersonalEntry): Promise<void>;
  /** Takes one entry away; none there is not an error. */
  remove(account: string, id: string): Promise<void>;
}

/**
 * Why a place couldn't be used, which `open()` passes on to the app (`personalProblem`): `unavailable` (not on this
 * device, no network, nobody signed in to it), `refused` (the person said no, or wasn't asked yet), `terms` (its terms
 * have to be accepted), `unsupported` (not in the person's country), `full`, `failed`.
 */
export type PersonalProblem = "unavailable" | "refused" | "terms" | "unsupported" | "full" | "failed";

export class PersonalStoreError extends Error {
  readonly reason: PersonalProblem;
  constructor(reason: PersonalProblem, message?: string, options?: ErrorOptions) {
    super(message ?? reason, options);
    this.name = "PersonalStoreError";
    this.reason = reason;
  }
}

/** A person's cloud in memory, shared by whatever devices are given it. For tests. */
export function memoryPersonal(place = "memory"): PersonalStore & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  const name = (account: string, id: string) => `${account}/${id}`;
  return {
    place,
    entries,
    async list(account) {
      return [...entries].filter(([k]) => k.startsWith(`${account}/`)).map(([k, text]) => ({ id: k.slice(account.length + 1), text }));
    },
    async add(account, { id, text }) {
      const there = entries.get(name(account, id));
      if (there !== undefined && there !== text) throw new PersonalStoreError("failed", "another entry has that id");
      entries.set(name(account, id), text);
    },
    async remove(account, id) {
      entries.delete(name(account, id));
    },
  };
}
