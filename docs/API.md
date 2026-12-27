# The HTTP API

What `createKeyServer(…).fetch` answers, and what every client calls. JSON in and out (`content-type:
application/json`; a form is refused), under a base path (`/keys` unless told otherwise). The session goes however the
app's `authorize` reads it: nothing here signs anybody in. No client follows a redirect: give them the address that
answers.

Ids are 16 bytes and proofs, halves and checks 32, all in base64url without padding (22 and 43 characters). A sealed root
key is `dk1.` and 80 characters. Times are milliseconds since 1970. How each value is made is in [FORMAT.md](FORMAT.md).

A key's id comes from its proof, so no request says which key it is about: the root key's `proof` in it does.

| Route | Who | |
| --- | --- | --- |
| `GET /` | the person | What the server has of them |
| `POST /release` | the person, signed in minutes ago, with a half's or the code's proof | Half B and the sealed key |
| `POST /key` | the person; signed in minutes ago to replace a key | The account's first key, another in its place, or one given up, back |
| `POST /copies` | the person, with the root key's proof | A copy added, others ended |
| `POST /code` | the person, with the root key's proof | Another recovery code |
| `POST /used` | the person, with a half's proof | That copy is in use |

## `GET /`

```json
{
  "userId": "7d1f3c2e-…",
  "now": 1764700000000,
  "change": 4,
  "marks": ["TsV0YjdlE1ybNShoQ6tl0g", "p2M7sKDK9wVlQeZH3kFh4A", "Zb1nDq5xk8cJm0R7uYw3tg", "w9QfGa2LrT4oXe6vHsU1Pg"],
  "key": {
    "keyId": "goFwQ4lS4E2rRZwppAaOog", "version": 4, "createdAt": 1764600000000, "since": 1764600000000, "endsAt": null,
    "copies": [
      { "id": "ICEiIyQlJicoKSorLC0uLw", "version": 3, "check": "…", "place": "icloud-keychain", "createdAt": 1764600000000, "releasedAt": null, "usedAt": 1764690000000, "endsAt": null }
    ],
    "code": { "id": "MDEyMzQ1Njc4OTo7PD0-Pw", "version": 2, "createdAt": 1764600000000 }
  },
  "givenUp": [],
  "ended": ["EBESExQVFhcYGRobHB0eHw"],
  "endedKeys": ["YGFiY2RlZmdoaWprbG1ubw"]
}
```

`key` is null when the account has none. `givenUp` are the keys the person replaced, each until its `endsAt`, the last one
first. There is no half and no seal in it. A device tells by the `keyId` whether the root key it holds is this one, and by
`check`, the SHA-256 of half A's proof, whether the half in its cloud is that copy's, without asking for anything.

`change` is how many changes there have been to the account's keys, and `marks` the names of the last 64, the newest at the
end: each is 16 random bytes. **A device remembers the last one it saw. When it isn't there, and there haven't been more
changes after it than names here, this isn't the server the device knew**: a backup was put in its place, or it is another. A count alone
wouldn't tell, since others go on changing things on a backup until it has as many. The device goes on with the one it knew if
that comes back, and takes this one for good after a week; until then it counts only on the copies and the code that the one it
knew had when it last saw it.

`ended` are copies it had and destroyed, by their ids: the last 64, each from the day its wait would have been over if nobody
had hurried it. **A device takes a half out of its cloud only for one of these**, or when a copy it has just offered is
refused. One the server says nothing of stays where it is: this may be another server, or a backup, and that half the good
one.

`endedKeys` are the keys it had and destroyed, by their ids: the last 64, each from the moment it was. A device whose key is one
of these knows that the account went on without it. **One whose key is nowhere here, neither among the keys nor among these, is
in front of a server that never had it**: it keeps its key in use, unless it had only heard of it on another server, or this
one's came after all it has seen, or its own was a first key and this one's was the account's before.

A device compares `endsAt` with `now`, the server's clock, never with its own.

## `POST /release`

```json
{ "copies": [ { "id": "…", "proof": "…" } ], "codes": [ { "id": "…", "proof": "…" } ] }
```

Up to eight of them in all, copies and codes together, of the account's key or of one given up. Each is answered in its
place, and what doesn't exist, was asked for with the wrong proof, or was handed over too many times this hour, is null
(`429 rate_limited` when that last is all there was):

```json
{ "copies": [ { "id": "…", "half": "…", "sealed": "dk1.…" } ], "codes": [ { "id": "…", "sealed": null } ] }
```

The body of every answer to this route is 4096 bytes, filled with spaces after the JSON, so a release that gave something
and one that didn't are the same size on the wire. A session older than `freshMs` gets `401 reauth_needed` before the record
is looked at, the same whether or not there is a key, and however many times it asks.

Before anything is handed over it is written down twice: when each copy was released, and the app's `audit`. A key made,
replaced or taken back, and a code changed, are told to `audit` before they are written too.

## `POST /key`

```json
{ "proof": "…", "copy": { "id": "…", "place": "icloud-keychain", "half": "…", "proof": "…", "sealed": "dk1.…" }, "code": null, "replaces": null }
```

`proof` is the root key's, `copy.proof` half A's; the server keeps what each gives. `copy` and `code` (`{ id, proof,
sealed }`) may be null, and are sealed with version 1. With `replaces` null it is the account's first key, and
`409 conflict` when there is one. With `replaces` the account's key id, another takes its place, which asks for a session
as recent as a release's: the earlier one can still be opened for `graceMs`. The proof of a key among `givenUp`, with
neither copy nor code, makes it the account's again.

Five keys given up wait at once. One more pushes out the one that was the account's for the shortest time, if it was for less
than a day, and never the one made first: so whoever has a session and starts over again and again pushes out what they made
themselves. When all of them were the account's for a day or more, it is refused (`409 too_many_keys`).

Answers `{ "status": …, "copy": { "id", "version", "half", "sealed" } }`: the status as `GET /` has it, and the copy as it
was kept, for the device to open before it counts on it. The same request again is answered the same.

## `POST /copies`

```json
{ "proof": "…", "version": 5, "copy": { … }, "end": ["…"], "when": "later", "drop": [] }
```

`version` is the key's plus one, and the copy is sealed with it: when another device changed the key first, this is
`409 conflict`, and the device reads the status and tries again. `end` is the copies the new one takes the place of, or
`"all"`; with `when` `"later"` (the default) they go after `graceMs`, with `"now"` they are destroyed at once. Without
`copy` it only ends others, never the last way back (`409 last_way`). `drop` are the root key's proofs of keys given up to
destroy now: only who holds a key can cut its wait short, never who gave it up. Past `maxCopies` in use, the one used
longest ago waits to go.

Answers as `POST /key`.

## `POST /code`

```json
{ "proof": "…", "version": 6, "code": { "id": "…", "proof": "…", "sealed": "dk1.…" } }
```

Takes the place of the code there was, at once. Answers `{ "status": … }`.

## `POST /used`

```json
{ "id": "…", "proof": "…" }
```

A device says, once a day, that the half of a copy in use is in its cloud, and good (`proof` is the half's): `usedAt`, which is
what tells it from a copy nobody uses when there are too many. Answers `{}`.

## Errors

`{ "error": "<reason>" }`:

| Status | Reason | |
| --- | --- | --- |
| 400 | `bad_request` | Not the shape above |
| 401 | `unauthorized` | No session, or `authorize` said nobody |
| 401 | `reauth_needed` | The person has to sign in again: a release, or replacing the key |
| 403 | `wrong_proof` | The account has no key, or no copy, with that proof |
| 404 | `not_found` | |
| 409 | `conflict` | The account's key or its version isn't the one named: read the status again |
| 409 | `too_many_copies`, `too_many_keys` | Twice `maxCopies` copies, or five keys given up that were the account's for a day or more, still waiting to go |
| 409 | `last_way` | It would leave the key with no copy and no code |
| 410 | `gone` | The account was deleted, less than a day ago, and this session is from before |
| 413 | `too_large` | A body over 16 KB |
| 415 | `json_only` | |
| 429 | `rate_limited` | With `Retry-After`, in seconds |
| 500 | `internal` | The store failed: never read as "no key" |
| 503 | `audit_failed` | `audit` threw: nothing was handed over, nor made, replaced or changed |
| 503 | `authorize_failed` | `authorize` threw: whose session it is couldn't be asked |
| 503 | `busy` | Too many changes at once: try again |

What was refused for its proof or its session, or for the limit, is told to `audit` as `refused`, up to `misses` an hour and
once more. What is proven is counted by what proves it, each copy that is handed over and each key that is changed; and what
proves nothing (a first key, a start over, a wrong proof) by the session, by when it began. So nobody uses up another's.

## CORS

Browsers on other origins are let in only from the origins the server lists (`origins`), and may read `Retry-After`.
