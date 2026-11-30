package com.fhcpeboard.android

import org.json.JSONObject
import java.nio.charset.StandardCharsets

/**
 * Pure-Kotlin 3GPP TS 23.040 SMS PDU decoder backing `AndroidCore.decodeSmsPdu(pdu)`.
 * Matches the JSON contract of FHCpeBoard/Web/SmsPdu.js:
 * `{"ok":true,"outgoing":false,"number":"...","time":"YYYY/MM/DD HH:MM:SS","text":"..."}`
 * or `"null"` on malformed input.
 */
object SmsPduDecoder {
    private const val GSM_DEFAULT =
        "@£\$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001BÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà"

    fun decodeToJson(rawHex: String?): String {
        val hex = rawHex?.trim()?.replace("\\s+".toRegex(), "") ?: return "null"
        if (hex.length < 16 || hex.length % 2 != 0 || !hex.matches(Regex("^[0-9a-fA-F]+$"))) {
            return "null"
        }
        return try {
            val bytes = ByteArray(hex.length / 2) { i ->
                hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
            }
            var pos = 0
            val smscLen = bytes[pos++].toInt() and 0xFF
            pos += smscLen
            if (pos >= bytes.size) return "null"

            val firstOctet = bytes[pos++].toInt() and 0xFF
            val mti = firstOctet and 0x03
            val outgoing = (mti == 1)
            val udhi = (firstOctet and 0x40) != 0

            if (outgoing) pos++ // TP-MR

            if (pos + 2 > bytes.size) return "null"
            val addrDigits = bytes[pos++].toInt() and 0xFF
            val addrType = bytes[pos++].toInt() and 0xFF
            val addrBytes = (addrDigits + 1) / 2
            if (pos + addrBytes > bytes.size) return "null"
            val number = decodeAddress(bytes, pos, addrBytes, addrDigits, addrType)
            pos += addrBytes

            if (pos + 2 > bytes.size) return "null"
            pos++ // TP-PID
            val dcs = bytes[pos++].toInt() and 0xFF

            var time = ""
            if (!outgoing) {
                if (pos + 7 > bytes.size) return "null"
                time = decodeScts(bytes, pos)
                pos += 7
            } else {
                val vpf = (firstOctet shr 3) and 0x03
                pos += when (vpf) {
                    2 -> 1
                    1, 3 -> 7
                    else -> 0
                }
            }
            if (pos >= bytes.size) return "null"
            val udl = bytes[pos++].toInt() and 0xFF
            val udStart = pos
            var udHeaderBytes = 0
            if (udhi && udStart < bytes.size) {
                udHeaderBytes = 1 + (bytes[udStart].toInt() and 0xFF)
            }

            val alphabet = (dcs shr 2) and 0x03
            val text = when {
                (dcs and 0xC0) == 0 && alphabet == 2 -> {
                    val start = udStart + udHeaderBytes
                    val len = minOf(bytes.size - start, maxOf(0, udl - udHeaderBytes))
                    if (len > 0) String(bytes, start, len, StandardCharsets.UTF_16BE) else ""
                }
                (dcs and 0xC0) == 0 && alphabet == 1 -> {
                    val start = udStart + udHeaderBytes
                    val len = minOf(bytes.size - start, maxOf(0, udl - udHeaderBytes))
                    if (len > 0) String(bytes, start, len, StandardCharsets.ISO_8859_1) else ""
                }
                else -> decodeGsm7(bytes, udStart, udl, udHeaderBytes)
            }

            JSONObject()
                .put("ok", true)
                .put("outgoing", outgoing)
                .put("number", number)
                .put("time", time)
                .put("text", text)
                .toString()
        } catch (_: Exception) {
            "null"
        }
    }

    private fun decodeAddress(bytes: ByteArray, offset: Int, len: Int, digits: Int, type: Int): String {
        if ((type and 0x70) == 0x50) {
            return decodeGsm7(bytes, offset, (digits * 4) / 7, 0)
        }
        val sb = StringBuilder()
        if ((type and 0x70) == 0x10) sb.append('+')
        for (i in 0 until len) {
            val b = bytes[offset + i].toInt() and 0xFF
            val lo = b and 0x0F
            val hi = (b shr 4) and 0x0F
            if (lo <= 9) sb.append(lo)
            if (hi <= 9) sb.append(hi)
        }
        return sb.toString()
    }

    private fun decodeScts(bytes: ByteArray, offset: Int): String {
        fun bcd(i: Int): Int {
            val b = bytes[offset + i].toInt() and 0xFF
            return (b and 0x0F) * 10 + ((b shr 4) and 0x0F)
        }
        val yy = bcd(0)
        val year = if (yy >= 70) 1900 + yy else 2000 + yy
        val mm = bcd(1)
        val dd = bcd(2)
        val hh = bcd(3)
        val mi = bcd(4)
        val ss = bcd(5)
        return "%04d/%02d/%02d %02d:%02d:%02d".format(year, mm, dd, hh, mi, ss)
    }

    private fun decodeGsm7(bytes: ByteArray, udStart: Int, septetCount: Int, udhBytes: Int): String {
        val skipSeptets = if (udhBytes > 0) ((udhBytes * 8) + 6) / 7 else 0
        val sb = StringBuilder()
        var escape = false
        for (i in skipSeptets until septetCount) {
            val bitPos = i * 7
            val byteIdx = udStart + (bitPos / 8)
            val bitOffset = bitPos % 8
            if (byteIdx >= bytes.size) break
            var septet = (bytes[byteIdx].toInt() and 0xFF) shr bitOffset
            if (bitOffset > 1 && byteIdx + 1 < bytes.size) {
                septet = septet or ((bytes[byteIdx + 1].toInt() and 0xFF) shl (8 - bitOffset))
            }
            septet = septet and 0x7F
            if (escape) {
                escape = false
                sb.append(
                    when (septet) {
                        0x14 -> '^'
                        0x28 -> '{'
                        0x29 -> '}'
                        0x2F -> '\\'
                        0x3C -> '['
                        0x3D -> '~'
                        0x3E -> ']'
                        0x40 -> '|'
                        0x65 -> '€'
                        else -> ' '
                    }
                )
            } else if (septet == 0x1B) {
                escape = true
            } else if (septet < GSM_DEFAULT.length) {
                sb.append(GSM_DEFAULT[septet])
            }
        }
        return sb.toString()
    }
}
