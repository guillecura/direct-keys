---
name: direct-keys
description: Give an app an end-to-end encryption key that follows its person to a new phone, with the direct-keys package (a root key sealed by two halves, one in the person's own cloud and one on the project's server, and by a recovery code). Use when an app encrypts what people keep in it and the key has to survive a lost phone, for key backup or restore, a recovery code, iCloud Keychain, Google Block Store or HUAWEI Drive as a place for a key, or the server that keeps the other half.
---

# direct-keys

A root key made on the device, sealed by two random halves: half A in the person's own cloud (iCloud Keychain, Block
Store, HUAWEI Drive), half B on the project's server, handed back only to a session that signed in minutes ago, on a
device that proves it holds half A. A recovery code opens it when a half is missing. The full manual is the package's
README: `node_modules/direct-keys/README.md`; the HTTP contract and the format are `docs/API.md` and `docs/FORMAT.md` in
the repository. Read "What it protects from, and what it doesn't" before promising anybody anything.

## Putting it in

1. The server: `createKeyServer({ store, authorize, audit })`, on the project's Postgres. `audit` writes in a table of the
   project's own (the README has its SQL): make it first, or no key is ever made.
   - Supabase Edge Functions, Deno: `npm:direct-keys@1.0.0`, and `postgresJsStore` from `npm:direct-keys@1.0.0/postgres`.
   - Node, Bun: `direct-keys`, and `pgStore` from `direct-keys/postgres`.
   - The tables are made on the first use; `npx direct-keys sql` prints them for a project with its own migrations.
2. The app: the Swift package `DirectKeys`; on Android, from JitPack, `com.github.guillecura.direct-keys:direct-keys` with
   `:direct-keys-blockstore` or `:direct-keys-huawei` of the same group (never the short `com.github.guillecura:direct-keys`,
   which brings the three); `direct-keys/client` in a browser, which opens the key with the code only.
3. Call `open({ create })` at each start and after each sign-in, and handle its five answers (`open`, `locked`, `sign-in`,
   `later`, `empty`) and what it throws (`gone`, `other_user`, `storage_failed`): none of them is a reason to start over.
   With the key on the phone it answers at once and brings `check`: handle that answer too, with the same code. Show the
   recovery code (`newCode`, then `save` once the person says they wrote it down) to everybody, and show what comes in
   `older` with an `until`: a key that can still be brought back, until that day.
4. Call `server.deleteUser(id)` once the account is deleted (never before), then `erase({ confirmed: true })` on the phone
   that asked for it, only once the project's server has answered that it is (a session that ended isn't that answer), and
   `server.prune()` from a cron. `gone` is what other phones of a deleted account hear: don't erase on it by yourself.
5. At a sign-out, `forget()`, and look at its answer: it does nothing when the phone would be the last to have a key. Never
   `erase()`.

## Rules

- `authorize` returns `{ userId, signedInAt }`, where `signedInAt` is when the person last **signed in**, in
  milliseconds. Never the token's `iat` or `exp`: a refreshed token is new, and a stolen session would stay fresh for ever.
  direct-auth: `sessionCreatedAt`. Supabase Auth: `auth.sessions.created_at`, by the token's `session_id`; never its `amr`,
  which a second factor enrolled by whoever has the session makes new. Null when it can't be known. Never trust a user id
  sent in a body.
- `authorize` returns null for nobody and throws when it couldn't ask (the sign-in server down, too many requests).
- The user id is part of what the key is sealed with, for ever: an id that never changes (no mail address, no phone), the
  same text on every platform and in `authorize`. UUIDs in lower case (Swift's `uuidString` is upper case).
- Never log, store, print or send a root key, a half, a proof or a recovery code, and never put a request body of these
  routes in a log. Don't add analytics to the screen that shows the code, and block screenshots there if the app does so
  elsewhere.
- Seal with `key.derive("name")`, one name for each use, and keep `key.id` beside what was sealed. Use `key.bytes` only for
  a key the app already had (`adopt`), which has to be a random one: never adopt a key derived from a password.
- A test build that talks to another server with the same people needs a `namespace` of its own.
- Pass `create: false` when the account already has sealed data: an empty table and a new person look the same to a server.
- `startOver()` leaves everything sealed so far without its key, unless a half, the code or a phone brings the earlier one
  back within 30 days. Only after the person was asked, with those words; never as a way out of an error, nor of `lost`.
  To go back to a key there is `takeBack(key)`.
- `behind` in an answer means that the server isn't the one this phone knew (a backup in its place, another database): tell
  whoever runs it, and go on. `code: false` offers a recovery code even if one was saved before: the server hasn't got it.
- `behind` with `checked: false`: that server has another key for the account, the first of `older`, and never heard of the one
  in use. Go on with the one in use, and **never call `takeBack(r.key)` by itself**: it gives up the server's, which is destroyed
  30 days later. Only when whoever runs the server says that this data is there to stay: open the server's (`openOlder()`, or
  `restore(code)`), `takeBack` that one, and seal again with it what the other sealed. `checked: false` without `behind` only says
  that nobody has been asked yet (`check`) or could be (`problem`).
- Never put the project's API on a backup for a while, nor on another database, to see: stop it (503) until the right data is
  there. The phones that have their key go on with it.
- `lost` in an account that has no data yet is no alarm: start over.
- Writing the audit event is waited for before a key is handed over, made or replaced, and a failure there stops it: write a
  row, and send the message from a queue. Tell the person of `released` and `replaced`.
- The client runs in the app's own process only: not in an extension or a second process, which are given derived keys. A
  page's tabs take turns by themselves where there is `navigator.locks`; where there isn't, `DeviceStore` has to say `alone`.
- Don't call it a passkey, don't say nobody can open it: the server and the person's cloud together can, and so can a fresh
  session with that cloud. Where the project can have passkeys with the PRF extension, offer those too.
- HUAWEI Drive asks the person to sign in with HUAWEI ID and to allow a folder: from a button that says what for, and with
  the recovery code offered when they say no. It hasn't been tried on a phone: prove it on one before shipping it.
