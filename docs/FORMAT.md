# The format, version 1

How the root key is sealed, byte for byte. The TypeScript, Swift and Kotlin here do the same, and
[vectors/v1.json](../vectors/v1.json) holds them to it: a fourth one that gives those values opens what these seal.

A change to any of this is a version 2, with its own prefixes and labels, beside this one.

## Pieces

- **Text** is UTF-8. `b64u(x)` is base64url without padding, read strictly: one text for one value.
- **A context** says what a key is for: `ctx(label, f1, f2…)` is `direct-keys/v1/` and the label, then each field, every
  one with its length in front as four bytes, big-endian. Two lists of fields never give the same bytes.
- **HKDF** is HKDF-SHA-256 (RFC 5869), 32 bytes out, its salt always the 14 bytes of `direct-keys/v1`.
- **AES-GCM** is AES-256-GCM with a random 12-byte nonce and a 16-byte tag, written nonce, ciphertext, tag.

| Name | What it is |
| --- | --- |
| root key | 32 random bytes, made on the device (or the 32-byte key an app already had) |
| half A, half B | 32 random bytes each, made on the device for one copy and never used again |
| key id | 16 bytes, `b64u`, [from the key itself](#a-keys-id) |
| copy id, code id | 16 random bytes, `b64u` |
| version | counts the changes of the key's record: 1 for what is made with the key, and one more for each change after |
| user id | the app's own text for the person, 1 to 256 bytes, the same on every platform and for ever: another one is another person |

`place` below is the four fields `user id, key id, copy or code id, version`, the version in decimal.

## Sealed by two halves

```
wrapping key = HKDF(half A ‖ half B, info = ctx("halves", place))
sealed       = "dk1." + b64u(AES-GCM(wrapping key, root key, associated data = ctx("root", place)))
```

Each pair of halves makes one wrapping key, which seals once. The place goes in twice, in the derivation and as associated
data, so a copy handed over as another person's, another key's, another copy's or another version's gives another key, and
wouldn't authenticate if it didn't.

A device opening a copy takes the place from its own half (below) and its own user id. All it takes from the server is
half B and the seal.

## Sealed by the recovery code

The code is 26 random symbols of Crockford's base32 (130 bits), then four that check them: the first 20 bits of
SHA-256(`ctx("code-check", symbols)`), high bits first. Shown in six groups of five. Read in any case, O as 0, I and L as
1, skipping spaces, hyphens and dashes.

```
code key = HKDF(the 26 symbols in ASCII, info = ctx("code", place))
sealed   = "dk1." + b64u(AES-GCM(code key, root key, associated data = ctx("root-by-code", place)))
```

There is no password hash because it isn't a password: nobody guesses 130 random bits, fast or slow.

## Proofs and checks

What shows that somebody holds a secret, without giving it:

```
half A's proof   = HKDF(half A, info = ctx("proof/half", user id, key id, copy id))
the code's proof = HKDF(the 26 symbols, info = ctx("proof/code", user id, key id, code id))
the root key's   = HKDF(root key, info = ctx("proof/root", user id))
check            = b64u(SHA-256(proof))
```

The server is sent the proof and keeps the check. Half B goes only to who shows half A's proof, the code's copy to who
shows the code's, and a key changes only for who shows its own.

## A key's id

```
key id = b64u(the first 16 bytes of SHA-256(the root key's proof))
```

It comes from the key, and not from a random generator, because that is the way with fewer things to go wrong:

- **One key is never there under two ids, nor two keys under one.** A key that is brought back, by another phone or a month
  later, has the id its documents name; two phones that bring the same key bring the same one. With random ids each of
  those was a case to handle, and one of them was handled wrong.
- **Nobody says which key they mean.** A request shows a proof, and the server works out the id: it can't be told that a key
  is another one, so whoever has a session can't put a key of theirs under the id of the person's.
- **The id in a half says which root key it is for.** What a device opens with that half and the server's is compared with
  the id the half brought from the person's cloud: the server can't make it take another key, whatever it answers.

What it costs: whoever has the id, which the server and the cloud do, can check a guess of the root key against it. Nobody
guesses 32 random bytes; a key that came from a password could be guessed, which is why one is never brought here. And the
same key of the same person has the same id on two servers, so who has both can tell.

## A half in the person's cloud

One entry for each copy, under the copy's id, in the place `tag/copy id`, where `tag` is `b64u` of the first 16 bytes of
SHA-256(`ctx("account", namespace, user id)`), so its name doesn't say whose it is (an id that can be guessed, a number that
counts up say, can be checked against it). Its text is:

```
dk1a.<key id>.<copy id>.<version>.<made at, ms>.<b64u(half A)>.<b64u(first 6 bytes of SHA-256 of all before this dot)>
```

The two numbers are in decimal, up to fifteen digits, with none in front for nothing. The checksum is there to tell a
damaged entry from another copy's. It proves nothing: the copy's check does.

## What a device keeps

One text, in the device's own store: the Keychain, a file under a key of the Android Keystore, whatever a page gives. It never
leaves the device, but it outlives the version that wrote it, so it is a format as well. The three clients write it alike, and
[vectors/kept.json](../vectors/kept.json) has one that each of them wrote, for every version to read.

```json
{
  "v": 1,
  "current": "<key id>",
  "keys": [
    {
      "id": "<key id>", "root": "<b64u(root key)>",
      "code": { "id": "<code id>", "at": 1764700060000, "mark": "<name of a change>" },
      "asked": ["<code id>"], "unused": true, "known": true, "first": 1764700000000
    }
  ],
  "making": {
    "what": "key", "keyId": "<key id>", "root": "<b64u(root key)>", "brought": false, "replaces": "<key id>",
    "copy": { "id": "<copy id>", "version": 1, "place": "…", "entry": "dk1a.…", "half": "<b64u(half B)>", "proof": "…", "sealed": "dk1.…" }
  },
  "seen": { "change": 3, "mark": "<name of a change>", "at": 1764700180000, "ways": ["<copy or code id>"], "away": 1764786580000 }
}
```

- `current` is the account's key as this device last knew it, one of `keys`; null when the account went on to one that isn't
  here.
- `keys` are all the root keys on the device. `code` is the newest recovery code of that key that this device has heard of: when
  it was made, and the server's last change then. `asked` are codes it sent, and never heard whether they were taken. `unused`
  is a key made for a request that was never answered. `known`: it was the account's on the server this device knew, or this
  device put it in the place of another. `first`: it is the first that the account had on that server, and since when it is.
- `making` is what is under way, null when nothing is: a key (`brought` when it may have sealed something already, `replaces`
  the one it takes the place of, or null), or, with `what` `"copy"`, a copy of the key `keyId`.
- `seen` is the server this device knows: how many changes there had been at its last look (`at`), the last one's name, the ways
  back that there were (its recovery code and its copies in use), and since when another is in its place (`away`).

Times are the server's clock. Of a key, only `id` and `root` are always there.

**Whoever reads it drops what it doesn't understand, and never a key.** A field that is missing, or isn't what it should be,
counts as not there: what it said is heard again from the server. But an id or a root that can't be read, in `keys` or in a
`making` that has a `root`, leaves the whole text unread and as it is (`storage_failed`), and so does another `v`. That is never
taken as "no key", nor written over.

## The app's keys

`HKDF(root key, info = ctx("app", name))`: one for each use, by its name.

## For whoever reviews this

It has not been reviewed by a cryptographer. It uses standard pieces the usual way, and these are the places where that
"usual" is a judgement of ours:

1. **Two halves through one HKDF.** The combiner is HKDF over half A ‖ half B, both of fixed length, with a public salt.
   One half may be known to the attacker, or be the attacker's choice (the server's). We rely on HMAC-SHA-256 as a random
   oracle there, as hybrid key exchanges that concatenate their secrets do; HMAC as a PRF alone doesn't cover it, since no
   key of it is secret.
2. **Half A is used twice**: with half B in the derivation, and alone in its proof. So is the code, and so is the root key
   (its proof and its id, and the app's keys; or the app's own algorithm, when an app brings the key it had, an X25519
   private key say). An app's key that isn't random, one from a password, could be guessed from its id: the clients say
   never to bring one, and can't tell. The contexts are separate; that the same secret goes through both is what to look at.
3. **The proofs are bearer values**, the same each time, not an answer to a challenge. Who sees one on the wire can use it
   again, with a session as fresh as it asks for.
4. **AES-GCM doesn't commit to its key.** A seal can be made to open under two keys by who knows both. We found no use for
   that here, and the root key opened has to give the key id that came with half A, which does commit to it: by 16 bytes of
   a SHA-256, so 128 bits against finding another key for an id, and 64 against making two of one's own with the same.
5. **Going back in time.** A server that kept an old half B, or a database restored from a backup, can bring back a copy
   that was ended, or a key that was given up. A device that has the key notices, by the name of the last change it saw; a
   new one can't.
6. **One source of randomness.** The root key and both halves come from the same device's generator. A bad one breaks all
   of it, and nothing here mixes in another.
7. **The five minutes** are the app's to say truly, and the whole of what stands between a cloud and the key.
8. **Memory.** Keys aren't wiped in JavaScript or Kotlin, where nothing guarantees it, and parsing them isn't constant
   time.
