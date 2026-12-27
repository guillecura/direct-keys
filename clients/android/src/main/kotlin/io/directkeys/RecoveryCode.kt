package io.directkeys

/**
 * The recovery code: 26 random symbols of Crockford's base32 (130 bits), and four more that check them, in six groups of
 * five. It is made on the phone, shown once, and never leaves it: what opens the key is derived from it there.
 *
 * It is read loosely: any case, with or without the hyphens, O as 0, I and L as 1, as Crockford's base32 asks.
 */
internal object RecoveryCode {
    /** Crockford's 32 symbols: no I, L, O or U. */
    const val ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    /** The random symbols, five bits each. */
    const val SYMBOLS = 26
    /** The symbols that check them: a mistyped code passes once in a million. */
    const val CHECK = 4
    private const val GROUP = 5

    /** 26 new symbols. A byte's five low bits are uniform, since 256 is a multiple of 32. */
    fun newSymbols(): String = Format.random(SYMBOLS).map { ALPHABET[it.toInt() and 31] }.joinToString("")

    /** The first 20 bits of a SHA-256 of the symbols, as four more. */
    private fun checkSymbols(symbols: String): String {
        val h = Format.sha256(Format.context("code-check", symbols)).map { it.toInt() and 0xff }
        val bits = (h[0] shl 16) or (h[1] shl 8) or h[2]
        return listOf(19, 14, 9, 4).map { ALPHABET[(bits shr it) and 31] }.joinToString("")
    }

    /** The symbols as the person sees them: with their check, in groups of five. */
    fun write(symbols: String): String = (symbols + checkSymbols(symbols)).chunked(GROUP).joinToString("-")

    /**
     * What a person typed, as the 26 symbols it stands for. Throws `code_incomplete` (fewer or more symbols than a code
     * has), `code_symbol` (one no code has) or `code_typo` (one misread, or two swapped). Nobody is asked.
     */
    fun read(typed: String): String {
        val text = StringBuilder()
        for (c in typed) {
            if (between(c.code)) continue
            // By hand and only over ASCII: a language's own upper case has surprises (a dotless i).
            val up = if (c in 'a'..'z') c - 32 else c
            val symbol = if (up == 'O') '0' else if (up == 'I' || up == 'L') '1' else up
            if (symbol !in ALPHABET) throw DirectKeysException("code_symbol")
            text.append(symbol)
        }
        if (text.length != SYMBOLS + CHECK) throw DirectKeysException("code_incomplete")
        val symbols = text.substring(0, SYMBOLS)
        if (checkSymbols(symbols) != text.substring(SYMBOLS)) throw DirectKeysException("code_typo")
        return symbols
    }

    /**
     * What may sit between a code's symbols: spaces and line breaks of any kind, and hyphens, with the dashes phone
     * keyboards turn them into. The same ones in the three clients.
     */
    private fun between(point: Int): Boolean =
        point in 0x09..0x0d || point in 0x2000..0x200d || point in 0x2010..0x2015 || point in BETWEEN

    private val BETWEEN = setOf(
        0x20, 0x2d, 0x2e, 0x5f, 0x85, 0xa0, 0xad, 0xb7, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x2060, 0x2212, 0x3000, 0xfeff,
    )
}
