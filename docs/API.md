# The HTTP API

What `createKeyServer(…).fetch` answers, and what every client calls. JSON in and out (`content-type:
application/json`; a form is refused), under a base path (`/keys` unless told otherwise). The session goes however the
app's `authorize` reads it: nothing here signs anybody in.

Ids are 16 random bytes and proofs, halves and checks 32, all in base64url without padding (22 and 43 characters). A
sealed root key is `dk1.` and 80 characters. Times are milliseconds since 1970. How each value is made is in
[FORMAT.md](FORMAT.md).

| Route | Who | |
| --- | --- | --- |
| `GET /` | the person | What the server has of them |
| `POST /release` | the person, signed in minutes ago, with a half's or the code's proof | Half B and the sealed key |
| `POST /key` | the person; signed in minutes ago to replace a key | The account's first key, another in its place, or one given up, back |
| `POST /copies` | the person, with the root key's proof | A copy added, others ended |
| `POST /code` | the person, with the root key's proof | Another recovery code |

## `GET /`

```json
{
  "userId": "7d1f3c2e-…",
  "now": 1764700000000,
  "key": {
    "keyId": "EBESExQVFhcYGRobHB0eHw", "version": 4, "check": "…", "createdAt": 1764600000000, "endsAt": null,
    "copies": [
      { "id": "ICEiIyQlJicoKSorLC0uLw", "version": 3, "check": "…", "place": "icloud-keychain", "createdAt": 1764600000000, "releasedAt": null, "endsAt": null }
    ],
    "code": { "id": "MDEyMzQ1Njc4OTo7PD0-Pw", "version": 2, "createdAt": 1764600000000 }
  },
  "givenUp": []
}
```

`key` is null when the account has none. `givenUp` are the keys the person replaced, each until its `endsAt`. There is no
half and no seal in it. `check` is the SHA-256 of a proof: with it a device tells whether the root key it holds is this
one, and whether the half in its cloud is that copy's, without asking for anything.

A device compares `endsAt` with `now`, the server's clock, never with its own.

## `POST /release`

```json
{ "copies": [ { "id": "…", "proof": "…" } ], "codes": [ { "id": "…", "proof": "…" } ] }
```

Up to eight of them in all, of the account's key or of one given up. Each is answered in its place, and what doesn't
exist, or was asked for with the wrong proof, is null:

```json
{ "copies": [ { "id": "…", "half": "…", "sealed": "dk1.…" } ], "codes": [ { "id": "…", "sealed": null } ] }
```

The body of every answer to this route is 4096 bytes, filled with spaces after the JSON, so a release that gave something
and one that didn't are the same size on the wire. A session older than `freshMs` gets `401 reauth_needed` before the record is looked at,
the same whether or not there is a key.

Before anything is handed over it is written down twice: when each copy was released, and the app's `audit`.

## `POST /key`

```json
{ "keyId": "…", "proof": "…", "copy": { "id": "…", "place": "icloud-keychain", "half": "…", "proof": "…", "sealed": "dk1.…" }, "code": null, "replaces": null }
```

`proof` is the root key's, `copy.proof` half A's; the server keeps the SHA-256 of each. `copy` and `code` (`{ id, proof,
sealed }`) may be null, and are sealed with version 1. With `replaces` null it is the account's first key, and
`409 conflict` when there is one. With `replaces` the account's key id, another takes its place, which asks for a session
as recent as a release's: the earlier one can still be opened for `graceMs`. A `keyId` that is among `givenUp`, with its
own root key's proof and neither copy nor code, is the account's again.

Answers `{ "status": …, "copy": { "id", "version", "half", "sealed" } }`: the status as `GET /` has it, and the copy as it
was kept, for the device to open before it counts on it. The same request again is answered the same.

## `POST /copies`

```json
{ "keyId": "…", "proof": "…", "version": 5, "copy": { … }, "end": ["…"], "when": "later" }
```

`version` is the key's plus one, and the copy is sealed with it: when another device changed the key first, this is
`409 conflict`, and the device reads the status and tries again. `end` is the copies the new one takes the place of, or
`"all"`; with `when` `"later"` (the default) they go after `graceMs`, with `"now"` they are destroyed at once (with
`"all"`, so are the keys given up). Without `copy` it only ends others, never the last way back (`409 last_way`).

Answers as `POST /key`.

## `POST /code`

```json
{ "keyId": "…", "proof": "…", "version": 6, "code": { "id": "…", "proof": "…", "sealed": "dk1.…" } }
```

Takes the place of the code there was, at once. Answers `{ "status": … }`.

## Errors

`{ "error": "<reason>" }`:

| Status | Reason | |
| --- | --- | --- |
| 400 | `bad_request` | Not the shape above |
| 401 | `unauthorized` | No session, or `authorize` said nobody |
| 401 | `reauth_needed` | The person has to sign in again: a release, or replacing the key |
| 403 | `wrong_proof` | Not the root key's proof |
| 404 | `not_found` | |
| 409 | `conflict` | The account's key or its version isn't the one named: read the status again |
| 409 | `too_many_copies`, `too_many_keys` | Twice `maxCopies` copies, or five keys given up, still waiting to go |
| 409 | `last_way` | It would leave the key with no copy and no code |
| 410 | `gone` | The account was deleted, less than a day ago, and this session is from before |
| 413 | `too_large` | A body over 16 KB |
| 415 | `json_only` | |
| 429 | `rate_limited` | With `Retry-After`, in seconds |
| 503 | `audit_failed` | `audit` threw: nothing was handed over |
| 503 | `busy` | Too many changes at once: try again |

## CORS

Browsers on other origins are let in only from the origins the server lists (`origins`).
