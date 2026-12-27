# direct-keys

**A key that follows its person to a new phone by itself, and that neither your server nor their cloud can open alone.** An app that encrypts what people keep in it, end to end, has one hard problem: the key has to outlive the phone. Here the phone makes a random key and seals it with two random halves. One goes to the person's own cloud (the iCloud Keychain, Google Block Store, HUAWEI Drive), the other to your server, which hands it back only to a session that signed in minutes ago, on a device that proves it holds the first. A new phone with both opens the key and asks for nothing; with one missing, a recovery code opens it.

> **0.1.0 is not published, and no cryptographer has reviewed it.** The Android library hasn't been compiled yet. [What has been tried, and what hasn't](#what-has-been-tried) says which parts have run, and where.

```ts
// The server: Deno, Node, Bun, Workers. Postgres keeps half B and the sealed keys; it can open none of them.
const server = createKeyServer({ store: postgresJsStore(sql), authorize });
Deno.serve((req) => server.fetch(req));
```

```swift
// The phone, at each start and after each sign-in.
let keys = DirectKeys(url: url, userId: user.id) { ["Authorization": "Bearer \(try await session.accessToken())"] }
if case .open(let open) = try await keys.open() { vault.key = open.key.derive("documents") }
```

Zero dependencies, and no cryptography of its own: HKDF-SHA-256 and AES-256-GCM as WebCrypto, CryptoKit and Android's JCA have them. The three clients are held to one format by [shared test vectors](vectors/v1.json).

| Where half A goes | Adapter | Nothing asked of the person |
| --- | --- | --- |
| iCloud Keychain (iPhone, iPad, Mac) | `ICloudKeychain`, in the Swift package | Yes |
| Google Block Store (phones with Google Play services) | `BlockStore`, `direct-keys-blockstore` | Yes |
| HUAWEI Drive, the app's hidden folder (Huawei's phones, and others with HMS Core) | `HuaweiDrive`, `direct-keys-huawei` | No: they sign in with their HUAWEI ID and allow the folder, once |
| Anywhere else only the person reaches | `PersonalStore`, three functions | |

| Where half B goes | |
| --- | --- |
| Postgres (Supabase, Neon, Vercel Postgres, RDS, your own, PGlite) | `direct-keys/postgres` |
| Memory, for tests | `memoryStore()` |
| Any other database | `KeyStore`, six short functions |

## Contents

- [How it works](#how-it-works)
- [What it protects from, and what it doesn't](#what-it-protects-from-and-what-it-doesnt)
- [It isn't a passkey](#it-isnt-a-passkey)
- [The server](#the-server): [Supabase](#on-supabase), [Node](#on-a-server-with-node), [options](#options), [who is told](#telling-the-person), [deleting an account](#deleting-an-account)
- [The app](#the-app): [iOS and macOS](#ios-and-macos), [Android](#android), [Huawei](#huaweis-phones), [the web](#the-web)
- [What `open()` answers](#what-open-answers)
- [The recovery code](#the-recovery-code)
- [Rotating, and starting over](#rotating-and-starting-over)
- [An app that has a key already](#an-app-that-has-a-key-already)
- [What has been tried](#what-has-been-tried)
- [With an AI agent](#with-an-ai-agent)
- [Develop](#develop)

## How it works

```
root key: 32 random bytes, made on the phone. The app's keys come from it.

  sealed with HKDF(half A + half B) ─────────────▶ your server keeps the seal
       half A, 32 random bytes ──────────────────▶ the person's own cloud
       half B, 32 random bytes ──────────────────▶ your server
  sealed again with the recovery code ───────────▶ your server keeps the seal
       the code ─────────────────────────────────▶ paper; shown once, never sent
```

- **A new phone** finds half A in the person's cloud, proves to your server that it holds it (a value derived from it, one way), gets half B and the seal, and opens the root key. The person signed in; that is all they did.
- **Half B leaves the server only** for that person, in a session that signed in within five minutes, on a device that proved it holds half A. A stolen session without the cloud gets nothing, not even to keep for later.
- **Your server is told before it happens** (`audit`), so the app can write to the person: "your key was opened on a new phone".
- **Every copy is added beside the others, never over one.** A half may be the only one left: a wrong half, a damaged one or one from another cloud account is told apart, left where it is, and a phone that has the key puts a good one beside it. A copy that was replaced can still be opened for 30 days, because nobody can know whether the new half has reached the cloud yet.
- **It survives stopping anywhere.** What a phone is about to do is written down before it starts, so one that dies halfway goes on with the same thing. The tests cut the power at every single read and write.
- **Two phones at once** never undo each other: each change names the version it makes, and the one that comes second looks again.

The person's cloud and the phone's are not the same everywhere, so one account may have several copies, each with its own halves: an iPhone's in iCloud, a Huawei's in HUAWEI Drive. They all seal the same root key.

The format, byte for byte, is in [docs/FORMAT.md](docs/FORMAT.md), with what a reviewer should look at first; the HTTP routes are in [docs/API.md](docs/API.md).

## What it protects from, and what it doesn't

| Who | What they have | Can they open the key? |
| --- | --- | --- |
| Your server; whoever copies its database or a backup of it | half B, the seals, and hashes that prove nothing alone | No. They lack half A (256 random bits) and the code (130) |
| Google, Apple or Huawei; whoever gets into the person's cloud | half A | No. Half B is only handed to the person's own fresh session |
| A thief with the person's session, even a fresh one | what the person's session reaches | No. Half B isn't handed over without half A. The worst they can do is [start over](#rotating-and-starting-over), which the person is told of and can undo for 30 days |
| **Your server and their cloud together** | both halves | **Yes.** You and the cloud's company, a court that orders both, or a thief who got into both |
| **A fresh session and the person's cloud** | both halves | **Yes.** To your server that is the person. `audit` tells you; it doesn't stop them |
| Whoever has the recovery code and a fresh session | the code | Yes. That is what the code is for |
| Whoever holds the unlocked phone | the key, as the app has it | Yes, like everything else in the app |

Read these before you rely on it:

- **The two places are only as separate as the accounts behind them.** If people sign in to your app with Google, or with a code sent to a Gmail address, whoever takes over that Google account can sign in *and* may restore that Google cloud. The same goes for Apple and Huawei. Block Store's cloud copy, when the phone has a screen lock, and the iCloud Keychain are end to end encrypted, so the account alone doesn't open them; HUAWEI Drive is encrypted by Huawei, who doesn't say who holds the key. Asking for something else in `authorize` before a release (a second factor) separates them again.
- **It protects from your server, not from your app.** Whoever can ship an update of the app can ship one that sends the key away. In a browser that is every page load: the code that opens the key comes from the server it is protected from.
- **A server that lies** can refuse, delete, or bring back an older copy of the same person's; it can't read, nor make a phone take one key for another. A phone that has the key notices most of it; a new one can't tell an old answer from a new one.
- **If somebody had both halves, new halves don't help**: they have the root key. Start over, and seal the data again with the new one.
- **The server knows** who has a key, when, how many copies and in which clouds, and when each was last opened. It isn't hidden from you.
- **The database keeps half B as it is.** Whoever reads the table has it, which is why it opens nothing alone. To seal it under a key of yours as well, wrap the store.

**And if the person loses everything**, the phone that had the key, the half in their cloud and the code, what the key sealed is lost for good. Nobody can reset it: not you, not whoever wrote this. Say so on the screen that shows the code.

## It isn't a passkey

A passkey can do more than sign in. Where the phone's passkeys give it (WebAuthn's PRF extension), a passkey hands the app a secret that comes out only with the person's finger or face. Wrap the root key with that and no session, no server and no mailbox can open it, stolen or not: the person has to be there. **Where you can have that, it is better than this.** Here the person isn't asked, so whoever convinces your sign-in and the cloud that they are the person, is.

This is for when there is no passkey: phones without a provider for them, people who never made one or lost the one they had. The two go together: the root key is 32 bytes, and an app can keep a copy wrapped by each passkey beside these.

## The server

`createKeyServer({ store, authorize })` is a plain `Request → Response`: hand it to whatever serves requests. It makes its tables on the first use.

The one thing to get right is `authorize`. It answers whose session this is, and **when that person last signed in**:

```ts
authorize: async (req) => ({ userId, signedInAt })   // milliseconds or a Date; null for nobody
```

Not when the token was issued: a refreshed token is new, and nobody signed in. Taken from there, a stolen session would stay fresh for ever. With [direct-auth](https://github.com/guillecura/direct-auth) it is `sessionCreatedAt`; with Supabase Auth, the newest `timestamp` in the token's `amr` claim, which is in seconds. Without it nothing is ever handed over. And ask your sign-in whether the account is still there, rather than reading the token alone.

### On Supabase

```ts
// supabase/functions/keys/index.ts
import postgres from "npm:postgres@3";
import { createKeyServer } from "npm:direct-keys@0.1.0";
import { postgresJsStore } from "npm:direct-keys@0.1.0/postgres";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false });
const server = createKeyServer({ store: postgresJsStore(sql), authorize: session, audit });   // session: see the example
Deno.serve((req) => server.fetch(req));
```

```sh
supabase functions deploy keys --no-verify-jwt     # it checks the session itself
```

The tables (`keys_records`, `keys_limits`, `keys_meta`) have row level security on, no policies, and nothing granted to `anon` or `authenticated`: the Data API can't reach them. `npx direct-keys sql` prints them, for a project that keeps its own migrations. [examples/supabase](examples/supabase/functions/keys/index.ts) has the whole function, with `session`.

### On a server, with Node

```ts
import pg from "pg";
import { createKeyServer } from "direct-keys";
import { pgStore } from "direct-keys/postgres";

const server = createKeyServer({ store: pgStore(new pg.Pool()), authorize, audit });
setInterval(() => void server.prune(), 60 * 60 * 1000).unref();   // destroys what waited out its time
```

[examples/node](examples/node/server.ts) has the dozen lines between `node:http` and `server.fetch`, beside direct-auth. On Bun it is `Bun.serve({ fetch: server.fetch })`; Hono, a Next.js route handler or a Worker take `server.fetch` as it is.

### Options

| Option | |
| --- | --- |
| `store` | Where the records are: `postgresJsStore(sql)`, `pgStore(pool)`, `memoryStore()`, or one of your own. |
| `authorize(req)` | Whose session, and when they signed in. Above. |
| `audit(event, req)` | Told of everything that happens to a person's key. Below. |
| `freshMs` | How long after signing in half B may be handed over (5 minutes). |
| `graceMs` | How long a copy that was replaced, or a key given up, can still be opened (30 days). |
| `maxCopies` | Copies in use at once, one for each cloud of the person's (10). One more makes the one used longest ago wait to go. |
| `limits` | Per person and hour: `releases` (10), `misses` (20), `changes` (60). A thief's misses never use up the person's releases. |
| `basePath`, `origins` | Where it answers (`/keys`); the browser origins allowed to call it. |
| `observe(event)` | Failures worth a look: the store, `authorize` or `audit` throwing, a `signedInAt` in seconds. |

`server.status(userId)` says what the server has of a person, without halves; `server.prune()` destroys what is past its wait, and wants calling once an hour or a day.

The limits don't keep half B safe (the proof and the fresh session do; one release is enough for whoever has both). They keep a broken or hostile app from hammering.

### Telling the person

`audit` is what makes a break-in visible. For `released`, half B or the code's copy is about to be handed over: it is waited for, and **if it throws, nothing is handed over** (`503 audit_failed`). So write the event down there and send the message from a queue, such as [direct-push](https://github.com/guillecura/direct-push)'s outbox; catch your own errors if you would rather release anyway.

```ts
audit: async (event) => {
  await sql`insert into key_events (user_id, type, detail) values (${event.userId}, ${event.type}, ${JSON.stringify(event)})`;
}
```

| `type` | |
| --- | --- |
| `released` | A device has opened the key, or is about to. **Tell the person**, with `ways` (`icloud-keychain`, `block-store`, `huawei-drive`, `code`) |
| `replaced` | Somebody started over. **Tell the person**: if it wasn't them, any phone that still has the key can take it back |
| `code_changed` | A new recovery code. Worth telling |
| `refused` | Asked for and not given, with `reason`: `reauth_needed`, `no_match`, `wrong_proof`, `rate_limited`. Told up to the limit, then once more, so nobody can flood you with them |
| `created`, `copy_added`, `copies_ended`, `taken_back`, `deleted` | For the log |

An event never carries a half, a seal or a proof.

### Deleting an account

`await server.deleteUser(userId)`, once the account is gone, destroys half B, the seals and the hashes: the half left in the person's cloud opens nothing. For a day after, nothing is taken from a session that began before it, because a phone whose token outlived the account would put its key back; it hears `gone`. Then the phone that asked for the deletion calls `keys.erase()`, which clears its own copy and the halves in the cloud.

On Postgres a trigger makes sure of it, however the account goes:

```sql
create function public.forget_keys() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.keys_records where user_id = old.id::text;
  return old;
end $$;

create trigger forget_keys after delete on auth.users for each row execute function public.forget_keys();
```

A row deleted is still in your database's backups until those expire. Say so where you say how long you keep things.

## The app

One instance per account, in one process, made once somebody has signed in. **The user id has to be the same text on every platform, and the one `authorize` gives**: it is part of what the key is sealed with. A UUID goes in lower case (Swift's `uuidString` is upper case). When they differ, the client stops with `other_user` before anything is sealed.

### iOS and macOS

Swift Package Manager: `https://github.com/guillecura/direct-keys`, product `DirectKeys` (iOS 15, macOS 12).

```swift
import DirectKeys

let keys = DirectKeys(url: URL(string: "https://api.example.com/keys")!, userId: user.id.uuidString.lowercased()) {
    ["Authorization": "Bearer \(try await session.accessToken())"]
}

switch try await keys.open() {                       // at each start, and after each sign-in
case .open(let open):
    vault.key = open.key.derive("documents")         // a SymmetricKey; another name is another key
    if open.code == false { offerRecoveryCode() }
case .locked(let why, code: let code, older: _):     // see "What open() answers"
    code ? askForRecoveryCode() : explain(why)
case .signIn: signInAgain()                          // then open() again
case .later: tryLater()
case .empty: break
}
```

The half is a synchronizable Keychain item, and the root key one of this device only, readable after the first unlock. An iPhone app needs no capability for it; a Mac app has to be signed with an application identifier, and one that shares the halves with it, or with an extension, takes a Keychain access group (`ICloudKeychain(accessGroup:)`). Nothing tells an app whether iCloud Keychain is on, and on a new iPhone it can take a while to bring the half: `locked(.noHalf)` may open by itself later.

### Android

JitPack: `maven("https://jitpack.io")` in the repositories, then the client and the cloud the app uses:

```kotlin
implementation("com.github.guillecura:direct-keys:v0.1.0")
implementation("com.github.guillecura.direct-keys:direct-keys-blockstore:v0.1.0")   // phones with Google Play services
implementation("com.github.guillecura.direct-keys:direct-keys-huawei:v0.1.0")       // Huawei's: below
```

```kotlin
val keys = DirectKeys(context, "https://api.example.com/keys", user.id, BlockStore(context)) {
    mapOf("Authorization" to "Bearer ${session.accessToken()}")
}

when (val r = keys.open()) {
    is Opened.Open -> {
        vault.key = SecretKeySpec(r.key.derive("documents"), "AES")
        if (r.code == false) offerRecoveryCode()
    }
    is Opened.Locked -> if (r.code) askForRecoveryCode() else explain(r.why)
    is Opened.SignIn -> signInAgain()
    is Opened.Later -> tryLater()
    Opened.Empty -> Unit
}
```

The root key is kept encrypted under a key of the Android Keystore. Each cloud is a module of its own, so an app for Huawei's phones never carries Google's library, nor the other way round.

What [Google says of Block Store](https://developer.android.com/identity/block-store) decides when a new phone has the half:

- It comes back when the person **sets the new phone up from the old one or from its backup**, and with the app when it is installed again if the phone's Google backup is on. A phone set up as new has nothing: that is `NO_HALF`, and the recovery code.
- Restoring from the cloud takes a Pixel with Android 9 or any other phone with Android 12.
- The cloud copy is end to end encrypted with a screen lock and Android 9. Without one Google could read half A, which opens nothing alone; `BlockStore(context, encryptedOnly = true)` rather keeps none.
- If the app keeps anything else there, it must store it with `setShouldBackupToCloud(true)`: storing with it off deletes the app's cloud copy.
- Google steers *signing in* on a new phone to Restore Credentials. That keeps a key to sign in with, not bytes of the app's, so it doesn't take this one's place.

### Huawei's phones

`HuaweiDrive` keeps the half in the folder [HUAWEI Drive Kit](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/client-storing-data-0000001064744958) hides for each app (`applicationData`), in the person's own cloud. **It has not been tried on a phone yet**: it follows Huawei's guide and the libraries' own signatures, and that the folder comes back on a second phone is what the guide implies, not something seen. Drive Kit's last library, 5.2.0.300, is from 28 February 2023; the guide, last changed in September 2025, still gives it.

**The person has two moments of their own**, which Huawei shows in one go: they sign in with their HUAWEI ID, and they allow the app its folder. Show them from a button that says what for:

```kotlin
private val huawei = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
    lifecycleScope.launch { if (HuaweiDrive.signedIn(result.data)) keys.open() }
}

val keys = DirectKeys(context, url, user.id, if (HuaweiDrive.supported) HuaweiDrive(context) else null, headers = headers)
allowButton.setOnClickListener { huawei.launch(HuaweiDrive.signInIntent(this)) }   // "Keep a copy of your key in your HUAWEI Drive"
```

Ask before they sign in to your app, or right after: half B is only handed over in the five minutes that follow. If they say no, nothing breaks: the key works on that phone, `open()` answers `FAILED` for the cloud, and **the recovery code is the way** to the next one, so offer it there and then. If they take the permission back later in their HUAWEI ID, Huawei deletes the folder and the half in it.

What it needs: Android 10 (EMUI 10) with HMS Core; in AppGallery Connect, **Account Kit and Drive Kit** on in **Manage APIs**, the signing certificate's SHA-256 fingerprint, and the app's `agconnect-services.json` with its Gradle plugin; and Huawei's Maven repository (`https://developer.huawei.com/repo/`). Its guide also asks for Push Kit in the app, which Drive's library doesn't bring by itself, and for the app to show Drive's terms when they change: `agreement()` gives the page. An app for older phones too adds `tools:overrideLibrary="io.directkeys.huawei, com.huawei.drive.api"` to its manifest and asks `HuaweiDrive.supported` first. The countries are in [Huawei's list](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/support-regions-0000001050151041).

### The web

A browser has no cloud of the person's for a page to keep a half in, so a web app opens the key with the recovery code. `direct-keys/client` is the same client in TypeScript; where the key stays between visits is yours to give, two functions (`DeviceStore`):

```ts
import { createKeys, httpKeys } from "direct-keys/client";

const keys = createKeys({ userId, server: httpKeys({ url: "https://api.example.com/keys", headers }), device: indexedDbStore(userId) });
const r = await keys.restore(typedCode);
```

And [what was said above](#what-it-protects-from-and-what-it-doesnt) of pages: this one comes from the server.

## What `open()` answers

It never makes a key for an account that has one, and never ends a way back to it.

| Answer | What happened | What to do |
| --- | --- | --- |
| `open` | The key is here: `how` says if it was already (`here`), was `created`, `restored` with both halves, `adopted`, or came from the `code` | Use it. If `code` is false, offer the recovery code. If `personal` is `failed`, there is no copy in the cloud now: offer the code all the more |
| `locked` | The account has a key and this phone can't open it alone | Ask for the recovery code, if `code`. Below, why |
| `sign-in` | Both halves are there, and the session is older than five minutes | Sign in again, and call it again |
| `later` | No network, a server that failed, too many tries | Call it again later. A phone that already has the key gets `open`, with `checked` false, instead |
| `empty` | The account has no key, and you said `create: false` | |

| Why it is `locked` | |
| --- | --- |
| `no-half` | The cloud has nothing for this account: cleared, another cloud account, a phone set up as new. Or it is still on its way: try again in a while before giving up |
| `other-half` | It has a half of a copy the server doesn't know: another person's cloud, or an old copy that came back |
| `damaged-half` | It has one that was cut short or altered |
| `no-store` | There is no such cloud here, or it can't be read now (nobody signed in to it) |
| `mismatch` | Both halves are here and the seal doesn't open: something on the server was changed. Look into it |

Two things to pass it when they are so:

- **`create: false` if the account already has sealed data.** A server that lost its table looks exactly like a person's first day, and only your app can tell them apart.
- **Keep `key.id` beside what the key seals.** After a start over it says which key opens what; the earlier ones this phone still has come in `older`.

## The recovery code

```
7K2QX-9MZ4T-0RWNC-V83HD-YB6EJ-FJJKG
```

Twenty-six random symbols (130 bits) and four that check them, so a typo is told on the phone, before anybody is asked. It is read in any case, with or without the hyphens, O as 0 and I or L as 1.

```swift
let draft = keys.newCode()          // nothing has changed yet
show(draft.code)                    // once
try await keys.save(draft)          // when they say they wrote it down: only now does the one before stop working
…
let opened = try await keys.restore(code: typed)
```

The code never leaves the phone. What goes to the server is the root key sealed with it, and to restore, a value derived from it one way, which shows the code is right without saying it. It isn't kept on the phone either: a lost code is a new code, made by any phone that has the key.

Offer it to everybody. Nothing can tell your app whether a person's cloud backup really happened.

## Rotating, and starting over

- `rotate()` makes new halves for the same key: nothing the app sealed changes. The old pair opens it for 30 more days.
- `rotate(everywhere: true, now: true)` is for a cloud that was broken into. Every other copy is destroyed at once, in every cloud; what is left is the one just made and the code. The person's other phones put their own again when they next open the app. The person should take their cloud account back first.
- `startOver()` is for when there is no phone, no half and no code left: another key takes the place of the account's. What the first one sealed stays sealed, so ask before. It needs a recent sign-in, and the server keeps the earlier key for 30 days: a half that turns up late still opens it (`openOlder()`), the code does too, and a phone that still has it can make it the account's again: `startOver(with: older)`.
- `forget()` takes the key off the phone at a sign-out, and refuses when it would be the last way to it.

## An app that has a key already

`open(adopt: key)` makes a 32-byte key the app has on the phone the account's root key, as it is: an AES key, an X25519 private key. **Only a random one**: what the server keeps to recognize the key would let it guess one that came from a password. The first phone puts it there; the others find it is the account's already, whatever the age of their session, because the server's status lets a phone check it by itself. Pass it at every start while there are phones that may have it, with `create` false for an account that you know has one somewhere.

Then `key.bytes` is that key. New uses should take `key.derive("…")`. Any other way your app has to the key, a copy wrapped by a passkey say, ends in the same call. And if the account has another key that isn't the person's (a thief's, made with their session before they had one), `startOver` takes the app's own: `startOver(with: RootKey(bytes: key))`.

## What has been tried

0.1.0, on 26 December 2026:

| Part | |
| --- | --- |
| Server, format, TypeScript client | The tests here on Node 24 and, all but the command line's, on Deno 2.9: in memory and on Postgres (PGlite), with the attacks and the power cuts. `node:crypto` opens the vectors by itself, from docs/FORMAT.md. On Bun 1.3, one flow of the built package. Not run on Workers, nor on a real Supabase project |
| Swift | `swift test` on a Mac, 23 tests: the shared vectors, and the client against the real server. A 24th, starting over with the app's own key, came after that run and has only been type-checked. The iCloud Keychain needs a signed app, so nobody has seen a half reach a second device yet |
| Android | Written with its tests, against the libraries' own signatures. **Not compiled yet**, so its tests haven't run |
| Block Store | Not tried on a phone |
| HUAWEI Drive | Not tried on a phone |
| A cryptographer's review | Not done. [Where to look first](docs/FORMAT.md#for-whoever-reviews-this) |

## With an AI agent

The package ships a [skill for coding agents](skills/direct-keys/SKILL.md): how to put it in, and what never to do with a key. Put it in the project and Claude Code reads it when the task calls for it:

```sh
npx direct-keys skill                       # into .claude/skills/direct-keys (a copy there that differs is replaced only after a yes)
npx direct-keys skill --dir .agents/skills  # another agent's folder
```

Other agents can read the same file, or this README at `node_modules/direct-keys/README.md`.

## Develop

```sh
npm install
npm test                    # the format, the server (memory and PGlite), the client, the attacks
npm run typecheck
npm run build
npm run vectors             # writes vectors/v1.json again
swift test                  # the Swift client, against the server run by Node
cd clients/android && ./gradlew testDebugUnitTest   # the three Android modules (JDK 17, the Android SDK, and Node for the server)
```

A release is a version in `package.json`, which `npm version` writes everywhere else it is kept, and a `vX.Y.Z` tag: [the release workflow](.github/workflows/release.yml) stages it on npm, and Swift Package Manager and JitPack read the tag.

## Credits

Made by [Guille Cura](https://github.com/guillecura) at [Whitebear](https://whitebear.io).

## License

MIT
