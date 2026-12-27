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
| key id, copy id, code id | 16 random bytes, `b64u` |
| version | counts the changes of the key's record: 1 for what is made with the key, and one more for each change after |
| user id | the app's own text for the person, 1 to 256 bytes, the same on every platform |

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
the root key's   = HKDF(root key, info = ctx("proof/root", user id, key id))
check            = b64u(SHA-256(proof))
```

The server is sent the proof and keeps the check. Half B goes only to who shows half A's proof, the code's copy to who
shows the code's, and a record changes only for who shows the root key's.

## A half in the person's cloud

One entry for each copy, under the copy's id, in the place `tag/copy id`, where `tag` is `b64u` of the first 16 bytes of
SHA-256(`ctx("account", namespace, user id)`), so its name doesn't say whose it is (an id that can be guessed, a mail
address say, can be checked against it). Its text is:

```
dk1a.<key id>.<copy id>.<version>.<made at, ms>.<b64u(half A)>.<b64u(first 6 bytes of SHA-256 of all before this dot)>
```

The checksum is there to tell a damaged entry from another copy's. It proves nothing: the copy's check does.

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
   (its proof, and the app's keys; or the app's own algorithm, when an app brings the key it had, an X25519 private key
   say). An app's key that isn't random, one from a password, could be guessed from its check: the clients say never to
   bring one, and can't tell. The contexts are separate; that the same secret goes through both is what to look at.
3. **The proofs are bearer values**, the same each time, not an answer to a challenge. Who sees one on the wire can use it
   again, with a session as fresh as it asks for.
4. **AES-GCM doesn't commit to its key.** A seal can be made to open under two keys by who knows both. We found no use for
   that here, and the root key opened is compared with the account's check, which does commit; the check comes from the same
   server.
5. **Going back in time.** A server that kept an old half B, or a database restored from a backup, can bring back a copy
   that was ended, or a key that was given up. A device that has the key notices; a new one can't.
6. **One source of randomness.** The root key and both halves come from the same device's generator. A bad one breaks all
   of it, and nothing here mixes in another.
7. **The five minutes** are the app's to say truly, and the whole of what stands between a cloud and the key.
8. **Memory.** Keys aren't wiped in JavaScript or Kotlin, where nothing guarantees it, and parsing them isn't constant
   time.
