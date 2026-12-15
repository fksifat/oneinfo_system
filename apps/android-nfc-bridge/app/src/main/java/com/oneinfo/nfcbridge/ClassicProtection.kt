package com.oneinfo.nfcbridge

/** NXP AN1304 and MF1S50YYX/V1 tables 7–8; only dedicated NDEF Classic 1K cards. */
object ClassicProtection {
    class SectorException(code: String, val sector: Int, val accessBits: String, val gpb: Int) : IllegalStateException(code)

    class WriteException(val sector: Int, val stage: String, val reason: String, cause: Exception) : IllegalStateException("PROTECTION_INTERRUPTED_RETRY_SAME_PASSWORD", cause)

    interface Card {
        val size: Int
        fun authenticate(sector: Int, key: ByteArray, keyB: Boolean): Boolean
        fun read(block: Int): ByteArray
        fun write(block: Int, bytes: ByteArray)
    }

    private fun hex(value: String) = value.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private val madKey = hex("A0A1A2A3A4A5")
    private val ndefKey = hex("D3F7D3F7D3F7")
    private val defaultKey = hex("FFFFFFFFFFFF")
    private val transportAccess = hex("FF0780")
    private val openAccess = hex("7F0788")
    // Public read, Key B write; used by MAD and some NDEF-formatted data sectors.
    private val keyBWriteAccess = hex("787788")
    // Read-only data blocks, with trailer 011 so private Key B can restore writes.
    private val protectedAccess = hex("0F078F")
    private data class Sector(val number: Int, val trailer: ByteArray, val data: List<ByteArray>, val currentKey: ByteArray, val useKeyB: Boolean, val readKey: ByteArray)

    private fun authenticateRead(card: Card, sector: Int, factoryFirst: Boolean): ByteArray {
        val standard = if (sector == 0) madKey else ndefKey
        val first = if (factoryFirst) defaultKey else standard
        val second = if (factoryFirst) standard else defaultKey
        return when {
            card.authenticate(sector, first, false) -> first
            card.authenticate(sector, second, false) -> second
            else -> throw SectorException("UNSUPPORTED_NDEF_SECTOR_KEY", sector, "", -1)
        }
    }

    private fun readSector(card: Card, sector: Int, publicKey: ByteArray): Sector {
        val trailer = card.read(sector * 4 + 3)
        check(trailer.size == 16) { "INVALID_SECTOR_TRAILER" }
        val access = trailer.copyOfRange(6, 9)
        val transport = access.contentEquals(transportAccess)
        if (!transport && !(if (sector == 0) access.contentEquals(keyBWriteAccess) else access.contentEquals(protectedAccess) || access.contentEquals(openAccess) || access.contentEquals(keyBWriteAccess))) {
            throw SectorException("UNSUPPORTED_SECTOR_ACCESS_BITS", sector, access.joinToString("") { "%02X".format(it) }, trailer[9].toInt() and 0xff)
        }
        if (sector != 0) {
            val gpb = trailer[9].toInt() and 0xff
            if (!(gpb == 0x40 || gpb == 0x43 || (transport && gpb == 0x69))) {
                throw SectorException("UNSUPPORTED_NDEF_LAYOUT", sector, access.joinToString("") { "%02X".format(it) }, gpb)
            }
        }
        val data = (0..2).map { card.read(sector * 4 + it) }
        if (sector == 0) {
            val directory = directoryType(data[1] + data[2])
            check(directory == "NDEF" || directory == "EMPTY") { "ONLY_DEDICATED_NDEF_CARDS_SUPPORTED" }
            check((trailer[9].toInt() and 0xc3) == 0xc1 || ((transport || directory == "EMPTY") && trailer[9] == 0x69.toByte())) { "UNSUPPORTED_MAD_LAYOUT" }
        }
        // NXP table 7: transport trailers are managed by Key A. All other
        // accepted layouts require Key B. The directory is checked before writing.
        return Sector(sector, trailer, data, publicKey, !transport, publicKey)
    }

    // Check write access without reading contact records or changing any block.
    data class AccessReport(val readOnly: Int, val keyRequired: Int) {
        val restricted get() = readOnly + keyRequired
    }

    fun directoryStatus(card: Card): String {
        check(card.size == 1024) { "ONLY_NDEF_CLASSIC_1K_SUPPORTED" }
        authenticateRead(card, 0, false)
        return directoryType(card.read(1) + card.read(2))
    }

    private fun directoryType(bytes: ByteArray): String {
        check(bytes.size == 32) { "INVALID_DIRECTORY" }
        val entries = (1..15).map { (bytes[it*2].toInt() and 255) or ((bytes[it*2+1].toInt() and 255) shl 8) }
        return when {
            entries.all { it == 0xe103 } -> "NDEF"
            bytes.all { it == 0.toByte() } -> "EMPTY"
            bytes.all { it == 0xff.toByte() } -> "ERASED"
            entries.all { it == 0 || it == 0xe103 } -> "NDEF_AND_FREE"
            else -> "OTHER"
        }
    }

    fun requireFormatAccess(card: Card) {
        // Only the data sectors are rewritten when clearing an existing NDEF message.
        val report = inspectAccess(card, 1..15)
        check(report.readOnly == 0) { "FORMAT_READ_ONLY_SECTORS" }
        check(report.keyRequired == 0) { "FORMAT_WRITE_KEY_REQUIRED" }
    }

    fun inspectAccess(card: Card): AccessReport = inspectAccess(card, 0..15)

    private fun inspectAccess(card: Card, sectors: IntRange): AccessReport {
        check(card.size == 1024) { "ONLY_NDEF_CLASSIC_1K_SUPPORTED" }
        // Formatting can leave a mix of factory and NDEF sectors. Inspect only
        // the trailer, without requiring a directory or changing the write path.
        var factoryFirst = false
        var readOnly = 0
        var keyRequired = 0
        for (sector in sectors) {
            val publicKey = authenticateRead(card, sector, factoryFirst)
            factoryFirst = publicKey === defaultKey
            val trailer = card.read(sector * 4 + 3)
            check(trailer.size == 16) { "INVALID_SECTOR_TRAILER" }
            val access = trailer.copyOfRange(6, 9)
            when {
                access.contentEquals(transportAccess) || access.contentEquals(openAccess) -> continue
                access.contentEquals(protectedAccess) -> readOnly++
                !access.contentEquals(keyBWriteAccess) -> throw SectorException("UNSUPPORTED_SECTOR_ACCESS_BITS", sector,
                    access.joinToString("") { "%02X".format(it) }, trailer[9].toInt() and 0xff)
                card.authenticate(sector, defaultKey, true) -> continue
                else -> {
                    check(card.authenticate(sector, publicKey, false)) { "CHECK_FAILED" }
                    keyRequired++
                }
            }
        }
        return AccessReport(readOnly, keyRequired)
    }

    // Without a MAD, require an exact match between Android's full-capacity
    // NDEF message and the TLV in the data sectors before changing any trailer.
    private fun matchesNdef(sectors: List<Sector>, message: ByteArray?): Boolean {
        if (message == null || message.size !in 1..716) return false
        val bytes = sectors.take(15).flatMap { it.data }.fold(byteArrayOf()) { all, block -> all + block }
        val start = bytes.indexOfFirst { it != 0.toByte() }
        if (start !in 0..bytes.size-4 || bytes[start] != 3.toByte()) return false
        val extended = bytes[start+1] == 0xff.toByte()
        val length = if (extended) ((bytes[start+2].toInt() and 255) shl 8) or (bytes[start+3].toInt() and 255)
            else bytes[start+1].toInt() and 255
        val offset = start + if (extended) 4 else 2
        return length == message.size && offset + length <= bytes.size &&
            message.contentEquals(bytes.copyOfRange(offset, offset + length))
    }

    fun apply(card: Card, keyHex: String, protect: Boolean, message: ByteArray? = null): Int {
        require(keyHex.matches(Regex("[0-9a-fA-F]{12}"))) { "INVALID_PROTECTION_PASSWORD" }
        val secret = hex(keyHex)
        require(!secret.contentEquals(defaultKey) && !secret.contentEquals(madKey) && !secret.contentEquals(ndefKey) && secret.any { it != 0.toByte() }) { "DEFAULT_PROTECTION_PASSWORD" }
        check(card.size == 1024) { "ONLY_NDEF_CLASSIC_1K_SUPPORTED" }
        val order = (1..15).toList() + 0
        // Validate every sector and credential before the first trailer write.
        var factoryFirst = false
        val sectors = order.map { sector ->
            val publicKey = authenticateRead(card, sector, sector != 0 && factoryFirst)
            factoryFirst = publicKey === defaultKey
            val snapshot = readSector(card, sector, publicKey)
            if (!snapshot.useKeyB) return@map snapshot
            val trailer = snapshot.trailer
            val access = trailer.copyOfRange(6, 9)
            val factoryWritable = sector == 0 || ((access.contentEquals(openAccess) || access.contentEquals(keyBWriteAccess)) && trailer[9] == 0x40.toByte())
            // Failed authentication reconnects Android. Use the supplied key first
            // when removing protection from data sectors that require Key B.
            val candidates = when {
                !factoryWritable -> listOf(secret)
                !protect && sector != 0 && access.contentEquals(keyBWriteAccess) -> listOf(secret, defaultKey)
                else -> listOf(defaultKey, secret)
            }
            val currentKey = candidates.firstOrNull { card.authenticate(sector, it, true) }
                ?: throw SectorException("WRONG_PASSWORD_OR_ISSUER_KEY", sector,
                    access.joinToString("") { "%02X".format(it) }, trailer[9].toInt() and 0xff)
            snapshot.copy(currentKey = currentKey)
        }
        val directory = sectors.last().data
        val emptyDirectory = directoryType(directory[1] + directory[2]) == "EMPTY"
        if (emptyDirectory) check(matchesNdef(sectors, message)) { "NDEF_CONTENT_NOT_VERIFIED" }
        var writing = false
        var activeSector = -1
        var stage = "AUTHENTICATE"
        try {
            for (sector in sectors) {
                activeSector = sector.number
                stage = "AUTHENTICATE"
                val publicKey = if (emptyDirectory) sector.readKey else if (sector.number == 0) madKey else ndefKey
                val newKey = if (protect) secret else defaultKey
                val access = if (sector.number == 0) keyBWriteAccess else if (protect) protectedAccess else openAccess
                val gpb = when {
                    sector.number != 0 -> (if (protect) 0x43 else 0x40).toByte()
                    !emptyDirectory && sector.trailer[9] == 0x69.toByte() -> 0xc1.toByte() // Verified dedicated MAD1 directory.
                    else -> sector.trailer[9]
                }
                val target = publicKey + access + byteArrayOf(gpb) + newKey
                check(card.authenticate(sector.number, sector.currentKey, sector.useKeyB)) { "AUTHENTICATION_LOST" }
                writing = true
                stage = "WRITE_TRAILER"
                card.write(sector.number * 4 + 3, target)
                stage = "KEY_READBACK"
                check(card.authenticate(sector.number, newKey, true)) { "PROTECTION_KEY_READBACK_FAILED" }
                stage = "ACCESS_READBACK"
                check(card.read(sector.number * 4 + 3).copyOfRange(6, 10).contentEquals(target.copyOfRange(6, 10))) { "PROTECTION_ACCESS_READBACK_FAILED" }
                stage = "PUBLIC_READ_AUTH"
                check(card.authenticate(sector.number, publicKey, false)) { "PUBLIC_READ_FAILED" }
                stage = "DATA_READBACK"
                check((0..2).all { card.read(sector.number * 4 + it).contentEquals(sector.data[it]) }) { "CARD_CONTENT_CHANGED" }
            }
            return sectors.size
        } catch (error: Exception) {
            if (writing) throw WriteException(activeSector, stage, error.message?.takeIf { it.matches(Regex("[A-Z_]+")) } ?: error.javaClass.simpleName, error)
            throw error
        } finally { secret.fill(0) }
    }
}
