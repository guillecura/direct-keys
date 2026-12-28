# direct-keys

**A key that follows its person to a new phone by itself, and that neither your server nor their cloud can open alone.** An app that encrypts what people keep in it, end to end, has one hard problem: the key has to outlive the phone. Here the phone makes a random key and seals it with two random halves. One goes to the person's own cloud (the iCloud Keychain, Google Block Store, HUAWEI Drive), the other to your server, which hands it back only to a session that signed in minutes ago, on a device that proves it holds the first. A new phone with both opens the key and asks for nothing; with one missing, a recovery code opens it.

> **No cryptographer has reviewed it yet.** Its tests pass in the three languages, on a computer; no half has reached a second phone yet. [What has been tried, and what hasn't](#what-has-been-tried) says which parts have run, and where.

```ts
// The server: Deno, Node, Bun, Workers. Postgres keeps half B and the sealed keys; it can open none of them.
const server = createKeyServer({ store: postgresJsStore(sql), authorize, audit });
Deno.serve((req) => server.fetch(req));
```

```swift
// The phone, at each start and after each sign-in.
let keys = DirectKeys(url: url, userId: user.id) { ["Authorization": "Bearer \(try await session.accessToken())"] }
if case .open(let open) = try await keys.open(create: !account.hasDocuments) { vault.key = open.key.derive("documents") }
```

Zero dependencies, and no cipher, hash or random generator of its own: AES-256-GCM, SHA-256 and HMAC are WebCrypto's, CryptoKit's and Android's. So is HKDF, but for Android, whose platform has none: there it is [RFC 5869](https://www.rfc-editor.org/rfc/rfc5869)'s two steps over its HMAC. The three clients are held to one format by [shared test vectors](vectors/v1.json).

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
- [The server](#the-server): [when somebody signed in](#when-somebody-signed-in), [Supabase](#on-supabase), [Node](#on-a-server-with-node), [options](#options), [telling the person](#telling-the-person), [deleting an account](#deleting-an-account)
- [The app](#the-app): [the user id](#the-user-id-is-for-ever), [iOS and macOS](#ios-and-macos), [Android](#android), [Huawei](#huaweis-phones), [the web](#the-web)
- [What `open()` answers](#what-open-answers)
- [The recovery code](#the-recovery-code)
- [Rotating, starting over, going back](#rotating-starting-over-going-back)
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
- **A phone that has the key waits for nobody.** `open()` hands it over at once, with no network, a session that ended or a cloud that hangs, and asks meanwhile.
- **Every copy is added beside the others, never over one.** A half may be the only one left: a wrong half, a damaged one or one from another cloud account is told apart, left where it is, and a phone that has the key puts a good one beside it. A copy that was replaced can still be opened for 30 days, because nobody can know whether the new half has reached the cloud yet.
- **It survives stopping anywhere.** What a phone is about to do is written down before it starts, so one that dies halfway goes on with the same thing. The tests cut the power at every read and write of each call that changes something, make each call over every mix of what a phone has and remembers, its app brings, the server says and the cloud holds (5,893 cases, and the three clients answer alike in all), and run a thousand histories at random, with answers lost, requests that arrive late, and a backup, or nothing at all, in the server's place.
- **Two phones at once** never undo each other: each change names the version it makes, and the one that comes second looks again.
- **A server put back from a backup, or another in its place,** is noticed by a phone that knew it: each change there has a name, a random one, and the last one the phone saw isn't among them. It keeps the key in use, tells the app ([`behind`](#what-open-answers)), and counts on nothing that was only done there.
- **A half leaves the cloud** only when the server says that its copy was replaced a month ago and destroyed, or has just refused it: never for being one the server doesn't know.

The person's cloud and the phone's are not the same everywhere, so one account may have several copies, each with its own halves: an iPhone's in iCloud, a Huawei's in HUAWEI Drive. They all seal the same root key.

The format, byte for byte, is in [docs/FORMAT.md](docs/FORMAT.md), with what a reviewer should look at first; the HTTP routes are in [docs/API.md](docs/API.md).

## What it protects from, and what it doesn't

| Who | What they have | Can they open the key? |
| --- | --- | --- |
| Your server; whoever copies its database or a backup of it | half B, the seals, and hashes that prove nothing alone | No. They lack half A (256 random bits) and the code (130) |
| Google, Apple or Huawei; whoever gets into the person's cloud | half A | No. Half B is only handed to the person's own fresh session |
| A thief with the person's session, even a fresh one | what the person's session reaches | No. Half B isn't handed over without half A. The worst they can do is [start over](#rotating-starting-over-going-back), which the person is told of and can undo for 30 days: only who holds a key can cut its wait short, and nothing the thief sends uses up what the person may do |
| **Your server and their cloud together** | both halves | **Yes.** You and the cloud's company, a court that orders both, or a thief who got into both |
| **A fresh session and the person's cloud** | both halves | **Yes.** To your server that is the person. `audit` tells you; it doesn't stop them |
| Whoever has the recovery code and a fresh session | the code | Yes. That is what the code is for |
| Whoever holds the unlocked phone | the key, as the app has it | Yes, like everything else in the app |

Read these before you rely on it:

- **Everything rests on your sign-in.** Half B goes to whoever it says has just signed in. If a session can make itself fresh (change its own password, say, and sign in with that), a stolen one is a fresh one. See [when somebody signed in](#when-somebody-signed-in).
- **The two places are only as separate as the accounts behind them.** If people sign in to your app with Google, or with a code sent to a Gmail address, whoever takes over that Google account can sign in *and* may restore that Google cloud. The same goes for Apple and Huawei. Block Store's cloud copy, when the phone has a screen lock, and the iCloud Keychain are end to end encrypted, so the account alone doesn't open them; HUAWEI Drive is encrypted by Huawei, who doesn't say who holds the key. Asking for something else in `authorize` before a release (a second factor) separates them again.
- **It protects from your server, not from your app.** Whoever can ship an update of the app can ship one that sends the key away. In a browser that is every page load: the code that opens the key comes from the server it is protected from.
- **A server that lies** can refuse, delete, or bring back an older copy of the same person's; it can't read, nor make a phone take one key for another: a key's id comes from the key. A phone that has the key notices most of it; a new one can't tell an old answer from a new one.
- **If somebody had both halves, new halves don't help**: they have the root key. Start over, and seal the data again with the new one.
- **The server knows** who has a key, when, how many copies and in which clouds, and when each was last opened. It isn't hidden from you.
- **The database keeps half B as it is.** Whoever reads the table has it, which is why it opens nothing alone. To seal it under a key of yours as well, wrap the store.

**And if the person loses everything**, the phone that had the key, the half in their cloud and the code, what the key sealed is lost for good. Nobody can reset it: not you, not whoever wrote this. Say so on the screen that shows the code.

## It isn't a passkey

A passkey can do more than sign in. Where the phone's passkeys give it (WebAuthn's PRF extension), a passkey hands the app a secret that comes out only with the person's finger or face. Wrap the root key with that and no session, no server and no mailbox can open it, stolen or not: the person has to be there. **Where you can have that, it is better than this.** Here the person isn't asked, so whoever convinces your sign-in and the cloud that they are the person, is.

This is for when there is no passkey: phones without a provider for them, people who never made one or lost the one they had. The two go together: the root key is 32 bytes, and an app can keep a copy wrapped by each passkey beside these.

## The server

`createKeyServer({ store, authorize, audit })` is a plain `Request → Response`: hand it to whatever serves requests. It makes its tables on the first use.

### When somebody signed in

The one thing to get right is `authorize`. It answers whose session this is, and **when that person last signed in**:

```ts
authorize: async (req) => ({ userId, signedInAt })   // milliseconds or a Date; null for nobody
```

- **Not when the token was issued** (`iat`): a refreshed token is new, and nobody signed in. Taken from there, a stolen session would stay fresh for ever.
- **Nor when the session last did something by itself**, like adding a second factor of the thief's own.
- With [direct-auth](https://github.com/guillecura/direct-auth) it is `sessionCreatedAt`; with Supabase Auth, `created_at` of the session in `auth.sessions`, by the token's `session_id`.
- **A session alone shouldn't be able to become a new one.** Ask for the old password, or a recent sign-in, before changing a password or the address the codes go to.
- **Null is "nobody", and throwing is "I couldn't ask".** Ask your sign-in whether the account is still there, rather than reading the token alone; and when it answers that it is down, throw, or phones that have their key are told that their session ended.

When it can't know `signedInAt`, say null: then nothing is ever handed over.

### On Supabase

```ts
// supabase/functions/keys/index.ts
import postgres from "npm:postgres@3";
import { createKeyServer } from "npm:direct-keys@1.0.0";
import { postgresJsStore } from "npm:direct-keys@1.0.0/postgres";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false });
const server = createKeyServer({ store: postgresJsStore(sql), authorize: session, audit });   // both: see the example
Deno.serve((req) => server.fetch(req));
```

```sh
supabase functions deploy keys --no-verify-jwt     # it checks the session itself
```

The tables (`keys_records`, `keys_limits`, `keys_meta`) have row level security on, no policies, and nothing granted to `anon` or `authenticated`: the Data API can't reach them with a person's session, though it can with the project's service key, like everything else there. `npx direct-keys sql` prints them, for a project that keeps its own migrations. [examples/supabase](examples/supabase/functions/keys/index.ts) has the whole function, with `session`, and [the SQL it needs](examples/supabase/migrations/20261226000000_keys.sql).

Turn **Secure password change** on in the project's Auth settings: with it off, whoever has an old session can change the password with it, and sign in.

### On a server, with Node

```ts
import pg from "pg";
import { createKeyServer } from "direct-keys";
import { pgStore } from "direct-keys/postgres";

const server = createKeyServer({ store: pgStore(new pg.Pool()), authorize, audit });
setInterval(() => void server.prune(), 60 * 60 * 1000).unref();   // destroys what waited out its time
```

[examples/node](examples/node/server.ts) is a whole server beside direct-auth, with [the lines between `node:http` and `server.fetch`](examples/node/listen.ts). On Bun it is `Bun.serve({ fetch: server.fetch })`; Hono, a Next.js route handler or a Worker take `server.fetch` as it is.

### Options

| Option | |
| --- | --- |
| `store` | Where the records are: `postgresJsStore(sql)`, `pgStore(pool)`, `memoryStore()`, or one of your own. |
| `authorize(req)` | Whose session, and when they signed in. Above. |
| `audit(event, req)` | Who hears of what happens to a person's key. Below. It has to be said: `null` is for nobody. |
| `freshMs` | How long after signing in half B may be handed over (5 minutes). |
| `graceMs` | How long a copy that was replaced, or a key given up, can still be opened (30 days). `Infinity` is a hundred years. |
| `maxCopies` | Copies in use at once, one for each cloud of the person's (10). One more makes the one used longest ago wait to go; a phone that opens the app says once a day that it uses its own. |
| `limits` | Per hour: `releases` (10, for each copy by itself), `changes` (60, for each key by itself; for a start over, which proves none, for each session) and `misses` (20, proofs that match nothing, for each session). Whoever has another session uses up nothing of the person's. |
| `basePath`, `origins` | Where it answers (`/keys`); the browser origins allowed to call it. |
| `observe(event)` | Failures worth a look: the store, `authorize` or `audit` throwing, a `signedInAt` in seconds, a record that can't be read. |

`server.status(userId)` says what the server has of a person, without halves; `server.prune()` destroys what is past its wait, and wants calling once an hour or a day.

The limits don't keep half B safe (the proof and the fresh session do; one release is enough for whoever has both). They keep a broken or hostile app from hammering.

### Telling the person

**`audit` is how the person finds out** that somebody opened their key, or put another in its place. What they have to hear of (`created`, `released`, `replaced`, `taken_back`, `code_changed`) is told right before it happens, and doesn't happen if `audit` throws: `503 audit_failed`, and nothing is made, handed over or changed. A server that dies in between, or two phones that ask at once, leave an alarm too many, never one too few. So write the event down there and send the message from a queue, such as [direct-push](https://github.com/guillecura/direct-push)'s outbox; catch your own errors if you would rather go on without it.

```sql
create table if not exists key_events (
  id bigint generated always as identity primary key,
  user_id text not null,
  type text not null,
  detail jsonb not null,
  at timestamptz not null default now()
);
alter table key_events enable row level security;   -- on Supabase: with no policies, only the server reads it
```

```ts
audit: async (event) => {
  await sql`insert into key_events (user_id, type, detail) values (${event.userId}, ${event.type}, ${sql.json({ ...event })})`;
}
```

| `type` | |
| --- | --- |
| `released` | A device has opened the key, or is about to. **Tell the person**, with `ways` (`icloud-keychain`, `block-store`, `huawei-drive`, `code`) |
| `replaced` | Somebody started over. **Tell the person**: if it wasn't them, any phone that still has the key can take it back, and so can their cloud or their code, for 30 days |
| `code_changed` | A new recovery code. Worth telling |
| `refused` | Asked for and not given, with `reason`: `reauth_needed`, `no_match`, `wrong_proof`, `rate_limited`. Told up to the limit, then once more, so nobody can flood you with them |
| `created`, `copy_added`, `copies_ended`, `taken_back`, `deleted` | For the log |

An event never carries a half, a seal or a proof.

### Deleting an account

`await server.deleteUser(userId)`, once the account is gone, destroys half B, the seals and the hashes: the half left in the person's cloud opens nothing. For a day after, nothing is taken from a session that began before it, because a phone whose token outlived the account would put its key back; it hears `gone`. Then the phone that asked for the deletion clears its own copy and the halves in the cloud: `keys.erase(confirmed: true)`, **only once your server has answered that the account is deleted**. A session that ended isn't that answer: it is also what is left when the deletion didn't go through, and the account would be alive with its key gone. Without your word (`confirmed: false`) it goes ahead only if this server says it, `gone`; and never while the server still has a key of the account's (`not_deleted`). When nobody can be asked it throws, with nothing done: call it again later. At a sign-out it is `forget()`, never this. A cloud that nobody cleared keeps a half that opens nothing: if the same user id ever signs up again, the first phone says `lost`, and the person starts over.

On Postgres a trigger makes sure of it, however the account goes. It can be there before direct-keys has made its tables; with a `tablePrefix`, put it in the name:

```sql
create or replace function public.forget_keys() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if to_regclass('public.keys_records') is not null then
    delete from public.keys_records where user_id = old.id::text;
  end if;
  return old;
end $$;

create or replace trigger forget_keys after delete on auth.users for each row execute function public.forget_keys();
```

A row deleted is still in your database's backups until those expire. Say so where you say how long you keep things.

## The app

Made once somebody has signed in, one for each account. The calls of two for the same account wait for each other, but only within one process: an extension of the app, or a second process of its, doesn't open the key by itself; the app gives it what `derive` gives.

### The user id is for ever

It is part of every seal, every proof and the name of what is in the person's cloud. So give it **an id that never changes**, not an address or a phone number: under another one, neither the cloud nor the recovery code opens anything, and moving the row in the database doesn't help. Moving to another sign-in keeps the ids, or starts everybody over.

And it is **the same text on every platform, and the one `authorize` gives**. A UUID goes in lower case (Swift's `uuidString` is upper case). When they differ, the client stops with `other_user` before anything is sealed.

### iOS and macOS

Swift Package Manager: `https://github.com/guillecura/direct-keys`, product `DirectKeys` (iOS 15, macOS 12).

```swift
import DirectKeys

let keys = DirectKeys(url: URL(string: "https://api.example.com/keys")!, userId: user.id.uuidString.lowercased()) {
    ["Authorization": "Bearer \(try await session.accessToken())"]
}

func show(_ answer: Opened) {
    switch answer {
    case .open(let open):
        vault.key = open.key.derive("documents")         // a SymmetricKey; another name is another key
        if open.code == false { offerRecoveryCode() }
    case .locked(let locked):                            // see "What open() answers"
        locked.code ? askForRecoveryCode() : explain(locked)
    case .signIn: signInAgain()                          // then open() again
    case .later: tryLater()
    case .empty: break
    }
}

// At each start, and after each sign-in. `create`: may a first key be made, or does the account have sealed data already?
let first = try await keys.open(create: !account.hasDocuments)
show(first)
if let check = first.check { show(try await check.value) }   // it was on this phone: what the server and iCloud say of it
```

The half is a synchronizable Keychain item, and the root key one of this device only, readable after the first unlock. An iPhone app needs no capability for it; a Mac app has to be signed with an application identifier, and one that shares the halves with it, or with an extension, takes a Keychain access group (`ICloudKeychain(accessGroup:)`).

- Nothing tells an app whether iCloud Keychain is on, and on a new iPhone it can take a while to bring the half: `noHalf` may open by itself later.
- **Transferring the app to another developer account cuts off both the key on the phone and the half in iCloud**, since both are in the Keychain: Apple says that what an app kept there [can't be read after the first update](https://developer.apple.com/help/app-store-connect/transfer-an-app/overview-of-app-transfer) by the new team. Have everybody save a recovery code before.
- Today a Keychain item outlives the app being deleted, and nobody promises that it will.

### Android

JitPack: `maven("https://jitpack.io")` in the repositories, then the client and the cloud the app uses:

```kotlin
implementation("com.github.guillecura.direct-keys:direct-keys:v1.0.0")
implementation("com.github.guillecura.direct-keys:direct-keys-blockstore:v1.0.0")   // phones with Google Play services
implementation("com.github.guillecura.direct-keys:direct-keys-huawei:v1.0.0")       // Huawei's: below
```

```kotlin
val keys = DirectKeys(context, "https://api.example.com/keys", user.id, BlockStore(context)) {
    mapOf("Authorization" to "Bearer ${session.accessToken()}")
}

fun show(answer: Opened) = when (answer) {
    is Opened.Open -> {
        vault.key = SecretKeySpec(answer.key.derive("documents"), "AES")
        if (answer.code == false) offerRecoveryCode() else Unit
    }
    is Opened.Locked -> if (answer.code) askForRecoveryCode() else explain(answer)
    is Opened.SignIn -> signInAgain()
    is Opened.Later -> tryLater()
    is Opened.Empty -> Unit
}

val first = keys.open(create = !account.hasDocuments)   // at each start, and after each sign-in
show(first)
first.check?.let { show(it.await()) }                   // it was on this phone: what the server and the cloud say of it
```

The root key is kept encrypted under a key of the Android Keystore, in a file that no backup takes to another phone. Each cloud is a module of its own, so an app for Huawei's phones never carries Google's library, nor the other way round. Take them by those names: the shorter one JitPack gives every repository, `com.github.guillecura:direct-keys`, brings the three, with both companies' libraries.

What [Google says of Block Store](https://developer.android.com/identity/block-store) decides when a new phone has the half:

- It comes back when the person **sets the new phone up from the old one or from its backup, and takes their Google account along**: [without the account, nothing of it comes](https://developer.android.com/identity/block-store/testing-restore-flows). And with the app when it is installed again, if the phone's Google backup is on. A phone set up as new has nothing: that is `NO_HALF`, and the recovery code.
- **Clearing the app's data [may take the half with it](https://developers.google.com/android/reference/com/google/android/gms/auth/blockstore/BlockstoreClient)**, and always takes the key.
- Restoring from the cloud takes a Pixel with Android 9 or any other phone with Android 12.
- The cloud copy is end to end encrypted with a screen lock and Android 9. Without one Google could read half A, which opens nothing alone; `BlockStore(context, encryptedOnly = true)` rather keeps none.
- If the app keeps anything else there, it must store it with `setShouldBackupToCloud(true)`: storing with it off deletes the app's cloud copy.
- Google steers *signing in* on a new phone to Restore Credentials. That keeps a key to sign in with, not bytes of the app's, so it doesn't take this one's place.

### Huawei's phones

`HuaweiDrive` keeps the half in the folder [HUAWEI Drive Kit](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/client-storing-data-0000001064744958) hides for each app (`applicationData`), in the person's own cloud. **It has not been tried on a phone yet**: it follows Huawei's guide and the libraries' own signatures, and that the folder comes back on a second phone is what the guide implies, not something seen. Drive Kit's last library, 5.2.0.300, is from 28 February 2023; the guide, last changed in September 2025, still gives it. [What a phone has to answer](docs/HUAWEI.md) is written down, in order.

**The person has two moments of their own**, which Huawei shows in one go: they sign in with their HUAWEI ID, and they allow the app its folder. Show them from a button that says what for:

```kotlin
private val huawei = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
    lifecycleScope.launch { if (HuaweiDrive.signedIn(result.data)) keys.open(create = false) }
}

val keys = DirectKeys(context, url, user.id, if (HuaweiDrive.supported) HuaweiDrive(context) else null, headers = headers)
allowButton.setOnClickListener { huawei.launch(HuaweiDrive.signInIntent(this)) }   // "Keep a copy of your key in your HUAWEI Drive"
```

Ask before they sign in to your app, or right after: half B is only handed over in the five minutes that follow. If they say no, nothing breaks: the key works on that phone, the answer says `personal` `FAILED` and why (`personalProblem`), and **the recovery code is the way** to the next one, so offer it there and then. If they take the permission back later in their HUAWEI ID, Huawei deletes the folder and the half in it.

| `personalProblem?.reason` | What to do |
| --- | --- |
| `REFUSED` | They said no, or weren't asked: the button above |
| `TERMS` | Drive's own terms aren't accepted: [`agreement()`](clients/android/huawei/src/main/kotlin/io/directkeys/huawei/HuaweiDrive.kt) gives the page, or cloud.huawei.com |
| `UNSUPPORTED` | Drive isn't offered in their HUAWEI ID's country: the recovery code |
| `FULL` | Their Drive has no room |
| `UNAVAILABLE`, `TIMEOUT`, `PENDING`, `SERVER` | Not now: it is tried again at the next start |
| `FAILED` | Anything else, and most likely yours to fix: its message has the code that [Huawei's table](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/status-code-0000001050992633) explains (4035 is an app without Drive Kit on in AppGallery Connect) |

What it needs: Android 10 (EMUI 10) with HMS Core; in AppGallery Connect, **Account Kit and Drive Kit** on in **Manage APIs**, the signing certificate's SHA-256 fingerprint, and the app's `agconnect-services.json` with its Gradle plugin; and Huawei's Maven repository (`https://developer.huawei.com/repo/`). Its guide also asks for Push Kit in the app, which Drive's library doesn't bring by itself, and for the app to show Drive's terms when they change. The rules it gives for R8 come with the module. An app for older phones too adds `tools:overrideLibrary="io.directkeys.huawei, com.huawei.drive.api"` to its manifest and asks `HuaweiDrive.supported` first. The countries are in [Huawei's list](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/support-regions-0000001050151041).

**Your privacy policy has to say it**: Huawei asks that the app tell its people of the SDK, which sends it the device, the app, the account and the names and sizes of the files, and [keeps that on servers in China](https://developer.huawei.com/consumer/en/doc/HMSCore-Guides/sdk-privacy-statement-0000001670973180).

Account Kit comes with it at 6.11.0.300, from May 2023, on purpose: the next version deprecates the access token, which is what Drive's library signs its calls with. A newer Account Kit or Push Kit in the app raises the libraries they share with Drive's. With Push Kit 6.13.0.302 every method and field they ask of each other is still there, read from the compiled classes; whether they get on is for a phone to say.

### The web

A browser has no cloud of the person's for a page to keep a half in, so a web app opens the key with the recovery code. `direct-keys/client` is the same client in TypeScript; where the key stays between visits is yours to give, two functions:

```ts
import { createKeys, httpKeys, type DeviceStore } from "direct-keys/client";

const device: DeviceStore = {
  read: () => db.get("keys", userId),                                  // your IndexedDB
  write: (text) => db.put("keys", text, userId),
};
const keys = createKeys({ userId, server: httpKeys({ url: "https://api.example.com/keys", headers }), device, personal: null });
const r = await keys.restore(typedCode);
```

The page's tabs take turns with it by themselves (`navigator.locks`), or two at once would write over each other's key. A platform without those locks (React Native, a page that isn't on https, an old browser) says so at once: give the store a lock of yours, `alone`, or `alone: null` when nothing else opens it.

And [what was said above](#what-it-protects-from-and-what-it-doesnt) of pages: this one comes from the server.

## What `open()` answers

It takes one thing, **`create`: whether a first key may be made**. Say false when the account has sealed data already: a server that lost its table looks exactly like a person's first day, and only your app can tell them apart. It never makes a key for an account that has one, nor for one whose cloud shows a half of one.

| Answer | What happened | What to do |
| --- | --- | --- |
| `open` | The key is here: `how` says if it was already (`here`), was `created`, `restored` with both halves, `adopted`, or came from the `code` | Use it. If `code` is false, offer the recovery code. If `personal` is `failed`, the cloud couldn't be read or written now (`personalProblem` says why): offer the code all the more |
| `locked` | The account has a key and this phone can't open it alone | Ask for the recovery code, if `code`. Below, why |
| `sign-in` | The server wants somebody who has signed in within five minutes, or this session ended | Sign in again, and call it again |
| `later` | No network, a server that failed, too many tries; or another phone is making the account's first key this very minute (`under_way`) | Call it again later |
| `empty` | The account has no key, and you said `create: false` | |

**When the key was on this phone, that answer comes at once, before anybody is asked** (`checked` false), and brings a second one, `check`: the same call's, once the server and the cloud have spoken. Handle it like the first: it is what says that the account went on to another key, or that there is no recovery code. It goes on by itself if you don't wait for it, and the next start knows. When the server can't say anything, `check` is `open` again, with `problem`: `offline`, `unauthorized` (sign in again; the key works meanwhile), or `behind`.

**`behind`: the server isn't where this phone left it.** A backup was put in its place, or it is another. Tell whoever runs it; the person has nothing to do. If the one this phone knew comes back, the phone goes on with it; if not, it takes this one for good after a week. Until then it says what this one hasn't got, and counts on nothing that was only done here: `code` is false when the code the server has isn't the last one this phone heard of, so the app offers another; and a sign-out (`forget()`) counts only on a way back that was there when the phone last saw the one it knew.

**`behind` with `checked` false: that server has another key for the account, and has never heard of the one in use here**, which stays in use. Somebody started over after the backup was made, or did it here on the wrong data. The server's own is the first of `older`. **The app must not call `takeBack` on its own**: the right data may be back within the hour, and then the phone settles by itself. If this one is there to stay:

1. Open the server's key before anybody gives it up: `openOlder()` when its `half` is in this cloud, or `restore(code)` when it has a `code`, which goes on to it at once. With both keys on the phone, nothing is lost whichever you keep.
2. `takeBack()` the server's own: it gives nothing up. The other one stays in `older`: open with it what it sealed, and seal that again.
3. Only when the server's can't be opened, `takeBack()` the one in use: it is the account's again, and the server's is given up, and gone in 30 days.

A **first** key asks for none of this. A phone set up while the server has no data makes one, and with the right data back it goes on by itself to the key the account had, or asks for it as any new phone does, and says the other in `older`.

**What no phone can notice.** A phone knows its server by what changed there since. When nothing had since the backup was made, the two are the same for all that anybody can tell, and so is any server for a new phone. Then a recovery code saved on the wrong data by somebody with no cloud, who signs out right after, goes with it when the right data comes back, and so does their key. The same after a week on the wrong data, or once there have been more than 64 changes there. So never serve people from data you aren't sure of: **stop the API until the right data is in its place** (any 503 will do). The phones that have their key go on with it meanwhile.

**`code` is about the paper, as far as this phone knows.** It is false too when the phone sent a code and never heard whether it was saved: the app was told that it couldn't, and nobody knows what the person kept.

| Why it is `locked` | |
| --- | --- |
| `no-half` | The cloud has nothing for this account: cleared, another cloud account, a phone set up as new. Or it is still on its way: try again in a while before giving up |
| `given-up` | Its half is of a key that was given up: somebody started over. If it wasn't the person, [take it back](#rotating-starting-over-going-back) |
| `other-half` | It has a half of a copy the server doesn't know: another person's cloud, or an old copy that came back |
| `damaged-half` | It has one that was cut short or altered, or couldn't be read |
| `no-store` | There is no such cloud here, or it can't be read now: `personalProblem` says why |
| `mismatch` | Both halves are here and the seal doesn't open: something on the server was changed. Look into it |
| `lost` | The server says that the account has no key, and this cloud has a half of one: the server lost it, it is another server, or a phone never finished making the first. A phone that has the key puts it back by itself. Start over only if there is none. For an account that has no data yet there is nothing to lose: start over, and don't alarm anybody |

**Every answer brings `older`**: the account's other keys, the last one given up first. Each says whether this phone has it (`key`), until when the server can still bring it back (`until`), and with what: a half in this cloud (`openOlder()`), or its recovery code. Show those with an `until`: after that date they are gone for good. Keep `key.id` beside what the key seals, and it says which one opens what; the id comes from the key, so it is the same on every phone.

What isn't an answer is thrown, with a `reason`: `gone` (the account was deleted, and this session is from before that), `other_user` (the server's user id isn't the one the client was made with), `storage_failed` (the phone's own store can't be read or written now; no key was made in its place), or [a refusal of the server's](docs/API.md#errors).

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

## Rotating, starting over, going back

- `rotate()` makes new halves for the same key: nothing the app sealed changes. The old pair opens it for 30 more days. One that fails isn't finished later behind your back: ask again.
- `rotate(everywhere: true, now: true)` is for a cloud that was broken into. Every other copy is destroyed at once, whichever cloud its half is in, and so is what the server keeps of the older keys this phone has; what is left is the copy just made and the code. (The old halves open nothing any more, and stay in the cloud for a month: if a backup from before is put in the server's place, they still do there.) The new half may not have left the phone yet, so without a recovery code it is refused (`no_code`), unless you say that you know (`withoutCode`). The person's other phones put their own again when they next open the app. The person should take their cloud account back first.
- `startOver()` is for when there is no phone, no half and no code left: a new key takes the place of the account's. What the first one sealed stays sealed, so ask before. It needs a recent sign-in, and the server keeps the earlier key for 30 days. Up to five of them: past that, the one that was the account's for the shortest time goes first, if it was for less than a day, and never the oldest; when none can go, starting over is refused (`too_many_keys`).
- `takeBack(key)` goes back: it makes a key this phone has the account's again, then or later, and gives up the one in its place. The key is one of `older`; when its half or its code is what there is, `openOlder()` or `restore(code)` open it first. On a server that is `behind`, [read this before](#what-open-answers). If it was somebody else who started over, the person takes their account back first, and signs every other session out: whoever still has one can start over again.
- `forget()` takes the key off the phone at a sign-out, unless this phone is the last to have one. **Look at its answer**: it may have done nothing, and it names the keys that would be lost. A key given up counts as lost: the server only has it for a while.

## An app that has a key already

`open(create: false, adopt: key)` makes a 32-byte key the app has on the phone the account's root key, as it is: an AES key, an X25519 private key. **Only a random one**: what the server and the person's cloud keep to recognize the key would let them guess one that came from a password. The first phone puts it there; the others find it is the account's already, whatever the age of their session, because a phone can tell by itself. Pass it at every start while there are phones that may have it, with `create` false for an account that you know has one somewhere.

Then `key.bytes` is that key. New uses should take `key.derive("…")`. Any other way your app has to the key, a copy wrapped by a passkey say, ends in the same call.

If the account has another key, the app's own comes back in `older`, and stays on the phone with it. When that other one isn't the person's (a thief's, made with their session before they had one), `takeBack` puts the app's own in its place.

## What has been tried

On 27 December 2026, for 0.1.0 and 1.0.0, which are the same code:

| Part | |
| --- | --- |
| Server, format, TypeScript client | 181 tests on Node 24, and on Deno 2.9 all but seven (the examples', the command line's and the version's): memory and Postgres (PGlite), the attacks, the ways back, the 5,893 cases [said above](#how-it-works), a power cut at each operation, 1,050 histories at random. `node:crypto` opens the vectors. The built package went through one whole flow on Bun 1.3, over HTTP. Not run on Workers, nor on a real Supabase project |
| Swift | 44 tests on a Mac: the vectors, and the client against the real server, where it answers as the TypeScript one does in the 5,893 cases. The iCloud Keychain takes a signed app, so no half has reached a second device yet |
| Android | The three modules compile, and 61 tests pass on a computer's JVM: the vectors, the client against the real server (the 5,893 cases too), the store over a Keystore made up to fail, and each cloud's adapter without its service. An app with the three, minified by R8, builds. Nothing has run on a phone: the tests of the real Android Keystore are written ([`src/androidTest`](clients/android/src/androidTest)) and wait for one |
| Block Store | Compiled against Google's library. Not tried on a phone |
| HUAWEI Drive | Compiled against Huawei's libraries. Not tried on a phone |
| What a phone keeps | One text that each client of 0.1.0 wrote stays in the tests ([vectors/kept.json](vectors/kept.json)), and the three read them all |
| An independent reading | Three, by another agent, with a script for each thing it found; each is now a test, most of them in [test/ways-back.test.ts](test/ways-back.test.ts) |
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
npm test                    # the format, the server (memory and PGlite), the client, the attacks, the ways back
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
