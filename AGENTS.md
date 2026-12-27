# direct-keys: notes for agents working on this repository

An end-to-end key that follows its person to a new phone: a root key sealed by two random halves, one in the person's own
cloud and one on the app's server, and by a recovery code. A TypeScript server and client, a Swift package and an Android
library. The third of a family with direct-push and direct-auth. The README is the manual: keep it true whenever code
changes, its table of what has been tried included. `docs/API.md` is the HTTP contract every client follows, and
`docs/FORMAT.md` the format, byte for byte.

## Layout

- `src/bytes.ts`, `crypto.ts`: base64url, and WebCrypto's HKDF, AES-GCM and SHA-256. `src/format.ts`: the seals, the
  proofs and the entries of a cloud. `src/code.ts`: the recovery code.
- `src/record.ts`: what the server keeps of a person and every way it changes, as plain functions. `src/store.ts`: the
  storage interface and the one in memory. `src/postgres.ts`: Postgres. `src/server.ts`: the HTTP routes.
- `src/rules.ts`: what a device decides. `src/local.ts`: what it keeps. `src/personal.ts`: the interface of the person's cloud.
  `src/client.ts`: the client, which the Swift (`clients/swift`) and Kotlin (`clients/android`) ones follow function for
  function.
- `clients/android`: the client, and a module for each cloud: `blockstore` (Google), `huawei` (HUAWEI Drive).
- `vectors/v1.json`, made by `scripts/vectors.ts`: what the three have to give, byte for byte, and to decide alike.
  `vectors/kept.json`, made by nobody again: what 0.1.0 of each client kept on a device, for every version to read.
- `test/serve.ts`: the real server on a port, for the Swift and Kotlin tests. `test/ways.ts`: every way a phone may find
  things, and what each call says from there; the three clients go through the same list, and have to answer alike.
- `test/ways-back.test.ts`: every way a key could be lost that somebody found by trying, and histories at random; a new one
  goes there first, failing.
- `examples/`: Supabase, Node. `skills/direct-keys/SKILL.md`: the skill users copy into their projects.

## Rules

- Only the platforms' cryptography: WebCrypto, CryptoKit, JCA and the Android Keystore. Zero runtime dependencies.
- Format 1 never changes once a version is published: another format is `dk2`, beside it. The vectors only gain cases.
- What a device keeps is a format too, with keys in it: a new field is one that every version can do without, `v` stays 1, and
  whoever reads drops what it doesn't understand, never a key. Each version that adds one leaves a text of its own in
  `vectors/kept.json`.
- A change in one client goes in the three, with its case in the vectors or its test in each.
- Whoever has a session alone never closes a way back: not by using up a limit, nor by destroying a key they can't prove
  they hold. What is proven is counted by what proves it (a copy, a key), and what proves nothing by the session.
- A device follows one server, by the names of its changes, and never by a count nor a date alone. What it did on another
  isn't counted on while that one may come back: neither a way back that wasn't on the one it knew, nor a first key against one
  that the account already had.
- A key in hand is handed over before anybody is asked: no network, session or cloud stands between a person and what is on
  their own phone.
- Never write over a half, nor take one out of a cloud unless the server says that it destroyed its copy (`ended`, a month
  after it was replaced), or has just refused it: one it says nothing of may be the good one. A read that failed is never "there is none": not the
  server's, not the cloud's, not the device's.
- A root key that was handed to the app leaves the device only by `forget()` and `erase()`. The calls of every client of one
  store wait for each other, so what one writes is what it read.
- What the person has to hear of is told before it is written, and isn't done when nobody could be told.
- What is about to be done is written on the device before it starts, so stopping anywhere is safe: the tests that cut the
  power at each operation have to keep passing.
- The schema only grows: a change is a new entry at the end of `MIGRATIONS`, never an edit to one that shipped.
- Never log, print or commit a key, a half, a proof or a code; tests use made-up ones.
- Say what it doesn't protect from as plainly as what it does, and boast of nothing.

## Check

```sh
npm test && npm run typecheck && npm run build
swift test
cd clients/android && ./gradlew testDebugUnitTest
```

Releases are a version bump and a `vX.Y.Z` tag, made by the maintainers only (README, Develop).
