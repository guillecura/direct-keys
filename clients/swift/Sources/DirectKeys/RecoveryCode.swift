import Foundation

/// The recovery code: 26 random symbols of Crockford's base32 (130 bits), and four more that check them, in six groups
/// of five. It is made on the device, shown once, and never leaves it: what opens the key is derived from it there.
///
/// It is read loosely: any case, with or without the hyphens, O as 0, I and L as 1, as Crockford's base32 asks.
enum RecoveryCode {
    /// Crockford's 32 symbols: no I, L, O or U.
    static let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ".utf8)
    /// The random symbols, five bits each.
    static let symbolCount = 26
    /// The symbols that check them: a mistyped code passes once in a million.
    static let checkCount = 4
    static let group = 5

    /// 26 new symbols. A byte's five low bits are uniform, since 256 is a multiple of 32.
    static func newSymbols() -> String {
        String(decoding: Format.random(symbolCount).map { alphabet[Int($0 & 31)] }, as: UTF8.self)
    }

    /// The first 20 bits of a SHA-256 of the symbols, as four more.
    static func checkSymbols(_ symbols: String) -> String {
        let h = [UInt8](Format.sha256(Format.context("code-check", [symbols])))
        let bits = Int(h[0]) << 16 | Int(h[1]) << 8 | Int(h[2])
        return String(decoding: [19, 14, 9, 4].map { alphabet[(bits >> $0) & 31] }, as: UTF8.self)
    }

    /// The symbols as the person sees them: with their check, in groups of five.
    static func write(_ symbols: String) -> String {
        let all = Array(symbols + checkSymbols(symbols))
        return stride(from: 0, to: all.count, by: group).map { String(all[$0..<min($0 + group, all.count)]) }.joined(separator: "-")
    }

    /// What a person typed, as the 26 symbols it stands for. Throws `code_incomplete` (fewer or more symbols than a
    /// code has), `code_symbol` (one no code has) or `code_typo` (one misread, or two swapped). Nobody is asked.
    static func read(_ typed: String) throws(DirectKeysError) -> String {
        var text: [UInt8] = []
        for scalar in typed.unicodeScalars where !between(scalar.value) {
            // By hand and only over ASCII: a language's own upper case has surprises (a dotless i).
            let up = (97...122).contains(scalar.value) ? scalar.value - 32 : scalar.value
            let symbol: UInt32 = up == 79 ? 48 : up == 73 || up == 76 ? 49 : up
            guard symbol < 128, alphabet.contains(UInt8(symbol)) else { throw DirectKeysError("code_symbol") }
            text.append(UInt8(symbol))
        }
        guard text.count == symbolCount + checkCount else { throw DirectKeysError("code_incomplete") }
        let symbols = String(decoding: text.prefix(symbolCount), as: UTF8.self)
        guard checkSymbols(symbols) == String(decoding: text.suffix(checkCount), as: UTF8.self) else { throw DirectKeysError("code_typo") }
        return symbols
    }

    /// What may sit between a code's symbols: spaces and line breaks of any kind, and hyphens, with the dashes phone
    /// keyboards turn them into. The same ones in the three clients.
    private static func between(_ point: UInt32) -> Bool {
        (0x09...0x0D).contains(point) || (0x2000...0x200D).contains(point) || (0x2010...0x2015).contains(point)
            || [0x20, 0x2D, 0x2E, 0x5F, 0x85, 0xA0, 0xAD, 0xB7, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x2060, 0x2212, 0x3000, 0xFEFF].contains(point)
    }
}
