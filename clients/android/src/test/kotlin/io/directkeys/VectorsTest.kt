package io.directkeys

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** vectors/v1.json, the file the TypeScript and Swift tests read too: what one of the three seals, the others open. */
class VectorsTest {
    private val file = JSONObject(File(repository, "vectors/v1.json").readText())
    private fun cases(name: String): List<JSONObject> = file.getJSONArray(name).objects()
    private fun hex(text: String): ByteArray = text.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private fun JSONObject.bytes(name: String): ByteArray = hex(getString(name))
    private fun JSONObject.place() = Format.Place(getString("userId"), getString("keyId"), getString("id"), getLong("version"))
    private fun JSONArray.strings(): List<String> = List(length()) { getString(it) }

    @Test fun hkdfAndAesGcmGiveTheirSpecificationsOwnExamples() {
        for (c in cases("hkdf")) {
            assertArrayEquals(c.getString("from"), c.bytes("out"), Format.hkdf(c.bytes("secret"), c.bytes("info"), c.getInt("length"), c.bytes("salt")))
        }
        for (c in cases("aesGcm")) {
            val box = Format.sealBox(c.bytes("plain"), c.bytes("key"), c.bytes("aad"), c.bytes("nonce"))
            assertArrayEquals(c.bytes("nonce") + c.bytes("sealed"), box)
            assertArrayEquals(c.bytes("plain"), Format.openBox(box, c.bytes("key"), c.bytes("aad")))
        }
    }

    @Test fun contexts() {
        for (c in cases("contexts")) assertArrayEquals(c.bytes("bytes"), Format.context(c.getString("label"), *c.getJSONArray("fields").strings().toTypedArray()))
    }

    @Test fun copiesSealedByTheOthersOpenAndAreSealedAlike() {
        for (c in cases("copies")) {
            val at = c.place()
            val personal = c.bytes("personalHalf")
            val server = c.bytes("serverHalf")
            assertArrayEquals(c.bytes("wrappingKey"), Format.wrappingKey(personal, server, at))
            assertArrayEquals(c.bytes("root"), Format.openWithHalves(c.getString("sealed"), personal, server, at))
            assertEquals(c.getString("sealed"), Format.sealWithHalves(c.bytes("root"), personal, server, at, c.bytes("nonce")))
            val proof = Format.halfProof(personal, at.userId, at.keyId, at.id)
            assertEquals(c.getString("halfProof"), proof.base64Url())
            assertEquals(c.getString("halfCheck"), Format.check(proof))
            assertEquals(c.getString("entry"), Format.Half(at.keyId, at.id, at.version, c.getLong("madeAt"), personal).entry)
            val half = Format.Half.of(c.getString("entry"))
            assertNotNull(half)
            assertArrayEquals(personal, half!!.personal)
            assertEquals(at.version, half.version)
        }
    }

    @Test fun nothingChangedOpens() {
        val refused = cases("refusedCopies")
        assertEquals(16, refused.size)
        for (c in refused) assertNull(c.getString("why"), Format.openWithHalves(c.getString("sealed"), c.bytes("personalHalf"), c.bytes("serverHalf"), c.place()))
    }

    @Test fun codes() {
        for (c in cases("codes")) {
            val at = c.place()
            val symbols = c.getString("symbols")
            assertEquals(c.getString("code"), RecoveryCode.write(symbols))
            assertArrayEquals(c.bytes("codeKey"), Format.codeKey(symbols, at))
            assertArrayEquals(c.bytes("root"), Format.openWithCode(c.getString("sealed"), symbols, at))
            assertEquals(c.getString("sealed"), Format.sealWithCode(c.bytes("root"), symbols, at, c.bytes("nonce")))
            val proof = Format.codeProof(symbols, at.userId, at.keyId, at.id)
            assertEquals(c.getString("codeProof"), proof.base64Url())
            assertEquals(c.getString("codeCheck"), Format.check(proof))
        }
        for (c in cases("typedCodes")) {
            val typed = c.getString("typed")
            assertEquals(typed, if (c.has("reason")) c.getString("reason") else null, DirectKeys.codeProblem(typed))
            if (c.has("symbols")) assertEquals(c.getString("symbols"), RecoveryCode.read(typed))
        }
        // A new one reads back as itself, however it is typed.
        repeat(50) {
            val symbols = RecoveryCode.newSymbols()
            assertEquals(26, symbols.length)
            assertEquals(symbols, RecoveryCode.read(RecoveryCode.write(symbols).lowercase()))
        }
    }

    @Test fun theRootKeysProofTheAppsKeysAndTheAccountsName() {
        val c = file.getJSONObject("root")
        assertEquals(c.getString("rootProof"), Format.rootProof(c.bytes("root"), c.getString("userId")).base64Url())
        for (at in listOf(c) + c.getJSONArray("others").objects() + cases("copies") + cases("codes")) {
            assertEquals("a key's id comes from the key", at.getString("keyId"), Format.keyId(c.bytes("root"), at.getString("userId")))
        }
        for (k in c.getJSONArray("appKeys").objects()) assertArrayEquals(k.bytes("key"), RootKey("id", c.bytes("root")).derive(k.getString("name")))
        for (a in cases("accounts")) assertEquals(a.getString("tag"), Format.accountTag(a.getString("namespace"), a.getString("userId")))
    }

    @Test fun damagedEntriesAreNoHalves() {
        val c = file.getJSONObject("entries")
        assertEquals(3L, Format.Half.of(c.getString("good"))?.version)
        for (damaged in c.getJSONArray("damaged").strings()) assertNull(damaged, Format.Half.of(damaged))
    }

    @Test fun theRulesDecideAsTheOthers() {
        fun halves(o: JSONObject): Rules.Halves = when (o.getString("state")) {
            "no-store" -> Rules.Halves.NoStore
            "unreadable" -> Rules.Halves.Unreadable
            else -> Rules.Halves.Read(o.getJSONArray("matching").strings(), o.getInt("earlier"), o.getInt("others"), o.getInt("recent"), o.getInt("damaged"))
        }

        fun then(o: JSONObject): Rules.Step = when (o.getString("do")) {
            "use" -> Rules.Step.Use(o.getBoolean("checked"))
            "wait" -> Rules.Step.Wait
            "publish" -> Rules.Step.Publish
            "create" -> Rules.Step.Create
            "empty" -> Rules.Step.Empty
            "release" -> Rules.Step.Release(o.getJSONArray("copies").strings())
            else -> Rules.Step.Locked(LockedReason.entries.first { it.text == o.getString("why") })
        }
        assertTrue(cases("steps").size > 20)
        for (c in cases("steps")) {
            val here = Rules.Here.valueOf(c.getString("here").uppercase())
            val account = Rules.Account.valueOf(c.getString("account").uppercase())
            assertEquals(c.getString("name"), then(c.getJSONObject("then")), Rules.step(here, account, halves(c.getJSONObject("halves")), c.getBoolean("create")))
        }
        for (c in cases("copySteps")) {
            val copies = c.getJSONArray("copies").objects().map { it.getString("id") to it.longOrNull("endsAt") }
            assertEquals(c.getString("name"), c.getString("then"), Rules.copyStep(halves(c.getJSONObject("halves")), copies, c.getLong("now")).name.lowercase())
        }
        for (c in cases("strays")) {
            val (halves, copies, ended) = listOf("halves", "copies", "ended").map { c.getJSONArray(it).strings() }
            assertEquals(c.getString("name"), c.getJSONArray("then").strings(), Rules.strays(halves, copies, ended))
        }
        for (c in cases("follow")) {
            fun seen(of: String) = c.optJSONObject(of)?.let { Rules.LastSeen(it.getLong("change"), it.getString("mark"), it.getLong("at"), it.getJSONArray("ways").strings(), it.longOrNull("away")) }
            val server = c.getJSONObject("server")
            val marks = server.getJSONArray("marks").strings()
            assertEquals(c.getString("name"), c.getBoolean("goesOn"), Rules.goesOn(seen("seen"), server.getLong("change"), marks))
            assertEquals(c.getString("name"), seen("then"), Rules.follow(seen("seen"), server.getLong("now"), server.getLong("change"), marks, server.getJSONArray("ways").strings()))
        }
        for (c in cases("stands")) {
            val key = c.getJSONObject("key")
            val seen = c.longOrNull("seenAt")?.let { Rules.LastSeen(3, "m3", it, emptyList()) }
            assertEquals(c.getString("name"), c.getBoolean("then"), Rules.stands(key.optBoolean("known"), key.longOrNull("first"), seen, c.getLong("since")))
        }
        for (c in cases("underWay")) assertEquals(c.getBoolean("then"), Rules.underWay(c.getLong("madeAt"), c.getLong("now")))
    }

    @Test fun base64UrlIsReadOneWayOnly() {
        assertArrayEquals(byteArrayOf(0, 1, 2, 3), fromBase64Url("AAECAw", 4))
        for (bad in listOf("AAECAw==", "AAECAx", "AAEC+w", "AAECA", "AAECAwA", "", "AAE AAw")) assertNull(bad, fromBase64Url(bad, 4))
    }

    /** What a phone keeps, written and read back. */
    @Test fun whatThisPhoneKeepsReadsBackAsItWas() {
        val made = MadeCopy(Format.newId(), 3, "block-store", "dk1a.…", "half", "proof", "sealed")
        val key = HeldKey(Format.newId(), Format.random(32).base64Url())
        val seen = Rules.LastSeen(7, Format.newId(), 1_764_700_000_000, listOf(Format.newId(), Format.newId()))
        val kept = listOf(
            Local(),
            Local(key.id, listOf(key)),
            Local(null, listOf(key), Making.Key(Format.newId(), Format.random(32).base64Url(), true, null, null)),
            Local(null, emptyList(), Making.Key(Format.newId(), Format.random(32).base64Url(), false, key.id, made)),
            Local(key.id, listOf(key, HeldKey(Format.newId(), Format.random(32).base64Url(), unused = true)), Making.Copy(key.id, made)),
            Local(key.id, listOf(key), seen = seen),
            Local(key.id, listOf(key.copy(known = true, first = 1_764_700_000_000)), seen = seen.copy(away = 1_764_700_000_001)),
            Local(key.id, listOf(key.copy(code = Paper(Format.newId(), 1_764_700_000_000, Format.newId()), asked = listOf(Format.newId(), Format.newId())))),
        )
        for (local in kept) assertEquals(local, Local.of(local.json()))
        assertTrue("nothing of a key in a log", kept.all { key.root !in it.toString() })
    }

    /**
     * vectors/kept.json: what 0.1.0 of each client kept, read by this one, whole; and texts with something in them that can't
     * be understood, which is dropped, and never a key.
     */
    @Test fun whatAnyClientKeptIsReadForEver() {
        val kept = JSONObject(File(repository, "vectors/kept.json").readText())
        val texts = kept.getJSONArray("texts").objects()
        assertEquals(listOf("TypeScript 0.1.0", "Swift 0.1.0", "Android 0.1.0"), texts.map { it.getString("from") })
        for (c in texts) {
            val text = c.getString("text")
            assertEquals(c.getString("from"), plain(JSONObject(text)), plain(JSONObject(Local.of(text)!!.json())))
        }
        for (c in kept.getJSONArray("others").objects()) {
            val read = Local.of(c.getString("text"))
            assertEquals(c.getString("what"), plain(c.get("reads")), read?.let { plain(JSONObject(it.json())) })
        }
    }

    /** JSON as maps and lists, to compare whatever the order. */
    private fun plain(of: Any?): Any? = when (of) {
        is JSONObject -> of.keys().asSequence().toList().associateWith { plain(of.get(it)) }
        is JSONArray -> List(of.length()) { plain(of.get(it)) }
        is Number -> of.toLong()
        JSONObject.NULL -> null
        else -> of
    }
}
