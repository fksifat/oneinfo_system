package com.oneinfo.nfcbridge

import org.junit.Assert.*
import org.junit.Test
import java.io.IOException

class ClassicProtectionTest {
    private fun hex(value: String) = value.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private val password = "49C26785A1FE"
    private class MemoryCard : ClassicProtection.Card {
        override var size = 1024
        val blocks = Array(64) { block -> ByteArray(16) { (block + it).toByte() } }
        var writes = 0
        var failAfter = Int.MAX_VALUE
        private var authenticated = -1
        private var withB = false
        init {
            for (sector in 0..15) {
                val keyA = if (sector == 0) byteArrayOf(0xa0.toByte(),0xa1.toByte(),0xa2.toByte(),0xa3.toByte(),0xa4.toByte(),0xa5.toByte()) else byteArrayOf(0xd3.toByte(),0xf7.toByte(),0xd3.toByte(),0xf7.toByte(),0xd3.toByte(),0xf7.toByte())
                val access = if (sector == 0) byteArrayOf(0x78,0x77,0x88.toByte()) else byteArrayOf(0x7f,0x07,0x88.toByte())
                blocks[sector*4+3] = keyA + access + byteArrayOf(if (sector == 0) 0xc1.toByte() else 0x40) + ByteArray(6) { 0xff.toByte() }
            }
            val mad = ByteArray(32)
            mad[1] = 1
            for (sector in 1..15) { mad[sector*2] = 0x03; mad[sector*2+1] = 0xe1.toByte() }
            blocks[1] = mad.copyOfRange(0,16); blocks[2] = mad.copyOfRange(16,32)
        }
        override fun authenticate(sector: Int, key: ByteArray, keyB: Boolean): Boolean {
            val start = if (keyB) 10 else 0
            val accepted = key.contentEquals(blocks[sector*4+3].copyOfRange(start,start+6))
            authenticated = if (accepted) sector else -1; withB = keyB
            return accepted
        }
        override fun read(block: Int): ByteArray {
            check(authenticated == block/4)
            val bytes = blocks[block].copyOf()
            if (block%4 == 3) { bytes.fill(0,0,6); bytes.fill(0,10,16) }
            return bytes
        }
        override fun write(block: Int, bytes: ByteArray) {
            check(authenticated == block/4)
            if (block%4 != 3 && blocks[block/4*4+3][6] == 0x0f.toByte()) error("WRITE_DENIED")
            if (block%4 == 3 && blocks[block][6] == 0xff.toByte()) check(!withB) { "TRANSPORT_NEEDS_A" }
            else if (block%4 == 3 || blocks[block/4*4+3][6] == 0x78.toByte()) check(withB) { "WRITE_DENIED" }
            if (writes >= failAfter) throw IOException("RF removed")
            blocks[block] = bytes.copyOf(); writes++
        }
    }

    @Test fun checksWithoutWritingOrNeedingThePrivateKey() {
        val card = MemoryCard()
        card.failAfter = 0
        assertEquals(0, ClassicProtection.inspectAccess(card).restricted)
        hex("787788").copyInto(card.blocks[7], 6)
        assertEquals(0, ClassicProtection.inspectAccess(card).restricted)
        card.blocks[7][10] = 1
        assertEquals(ClassicProtection.AccessReport(0, 1), ClassicProtection.inspectAccess(card))
        card.blocks[7][10] = 0xff.toByte()
        card.failAfter = 16
        ClassicProtection.apply(card, password, true)
        assertEquals(ClassicProtection.AccessReport(15, 1), ClassicProtection.inspectAccess(card))
        assertEquals(16, card.writes)
        card.blocks[63][6] = 0
        assertThrows(ClassicProtection.SectorException::class.java) { ClassicProtection.inspectAccess(card).restricted }
    }

    @Test fun inspectsResetAndMixedTagsWithoutChangingWriteEligibility() {
        val card = MemoryCard()
        card.failAfter = 0
        for (sector in 0..15) card.blocks[sector * 4 + 3] = hex("FFFFFFFFFFFFFF078069FFFFFFFFFFFF")
        card.blocks[1].fill(0)
        assertEquals(0, ClassicProtection.inspectAccess(card).restricted)
        card.blocks[7] = hex("D3F7D3F7D3F70F078F4349C26785A1FE")
        assertEquals(1, ClassicProtection.inspectAccess(card).restricted)
        assertThrows(IllegalStateException::class.java) { ClassicProtection.apply(card, password, true) }
        card.blocks[11][0] = 1
        val failure = assertThrows(ClassicProtection.SectorException::class.java) { ClassicProtection.inspectAccess(card).restricted }
        assertEquals(2, failure.sector)
        assertEquals(0, card.writes)
    }

    @Test fun formatPreflightDoesNotWriteOrTreatDirectoryAsContent() {
        val card = MemoryCard()
        card.failAfter = 0
        card.blocks[3][10] = 1
        ClassicProtection.requireFormatAccess(card)
        hex("787788").copyInto(card.blocks[7], 6)
        card.blocks[7][10] = 1
        assertEquals("FORMAT_WRITE_KEY_REQUIRED", assertThrows(IllegalStateException::class.java) {
            ClassicProtection.requireFormatAccess(card)
        }.message)
        hex("0F078F").copyInto(card.blocks[7], 6)
        assertEquals("FORMAT_READ_ONLY_SECTORS", assertThrows(IllegalStateException::class.java) {
            ClassicProtection.requireFormatAccess(card)
        }.message)
        assertEquals(0, card.writes)
    }

    @Test fun removesKeyBOnlyProtectionWithoutFirstDisconnectingOnTheFactoryKey() {
        val memory = MemoryCard()
        for (sector in 1..15) {
            hex("787788").copyInto(memory.blocks[sector*4+3], 6)
            hex(password).copyInto(memory.blocks[sector*4+3], 10)
        }
        val before = memory.blocks.map { it.copyOf() }
        val card = object : ClassicProtection.Card by memory {
            override fun authenticate(sector: Int, key: ByteArray, keyB: Boolean): Boolean {
                if (!memory.authenticate(sector, key, keyB)) throw IOException("Connection lost after rejection")
                return true
            }
        }
        assertEquals(16, ClassicProtection.apply(card, password, false))
        assertEquals(0, ClassicProtection.inspectAccess(card).restricted)
        for (i in before.indices) if (i % 4 != 3) assertArrayEquals(before[i], memory.blocks[i])
    }

    @Test fun protectsMixedFactoryAndNdefSectorsOnlyWithDedicatedDirectory() {
        val card = MemoryCard()
        for (sector in 1..15) {
            val block = sector * 4 + 3
            if (sector % 2 == 0) card.blocks[block] = hex("FFFFFFFFFFFFFF078069FFFFFFFFFFFF")
            else hex("FFFFFFFFFFFF").copyInto(card.blocks[block])
        }
        card.blocks[3] = hex("FFFFFFFFFFFFFF078069FFFFFFFFFFFF")
        "BEGIN:VCARD".toByteArray().copyInto(card.blocks[4])
        val before = card.blocks.map { it.copyOf() }
        card.blocks[2][1] = 0
        assertThrows(IllegalStateException::class.java) { ClassicProtection.apply(card, password, true) }
        assertEquals(0, card.writes)
        card.blocks[2] = before[2].copyOf()
        assertEquals(0, ClassicProtection.inspectAccess(card).restricted)
        assertEquals(16, ClassicProtection.apply(card, password, true))
        assertEquals(16, ClassicProtection.inspectAccess(card).restricted)
        assertEquals(0xc1, card.blocks[3][9].toInt() and 0xff)
        assertEquals(16, ClassicProtection.apply(card, password, false))
        for (i in before.indices) if (i % 4 != 3) assertArrayEquals(before[i], card.blocks[i])
    }

    @Test fun distinguishesBlankAndSharedDirectoriesWithoutWriting() {
        val card = MemoryCard()
        card.failAfter = 0
        assertEquals("NDEF", ClassicProtection.directoryStatus(card))
        card.blocks[2].fill(0)
        assertEquals("NDEF_AND_FREE", ClassicProtection.directoryStatus(card))
        card.blocks[1].fill(0)
        assertEquals("EMPTY", ClassicProtection.directoryStatus(card))
        card.blocks[2][1] = 0x12
        assertEquals("OTHER", ClassicProtection.directoryStatus(card))
        assertEquals(0, card.writes)
    }

    @Test fun emptyDirectoryRequiresMatchingExtendedNdefAndPreservesContact() {
        val card = MemoryCard()
        card.blocks[1].fill(0)
        card.blocks[2].fill(0)
        for (sector in 0..15) card.blocks[sector*4+3] = hex("FFFFFFFFFFFFFF078069FFFFFFFFFFFF")
        val contact = ByteArray(257) { it.toByte() }
        val tlv = hex("03FF0101") + contact + hex("FE")
        tlv.forEachIndexed { i, b -> card.blocks[4 + i/48*4 + i%48/16][i%16] = b }
        val before = card.blocks.map { it.copyOf() }
        for (invalid in listOf(null, contact.copyOf(255), ByteArray(257))) {
            assertThrows(IllegalStateException::class.java) { ClassicProtection.apply(card, password, true, invalid) }
        }
        assertEquals(0, card.writes)
        for (protect in listOf(true, false)) {
            assertEquals(16, ClassicProtection.apply(card, password, protect, contact))
            assertEquals(if (protect) 16 else 0, ClassicProtection.inspectAccess(card).restricted)
            for (i in before.indices) if (i % 4 != 3) assertArrayEquals(before[i], card.blocks[i])
        }
    }

    @Test fun protectsAllSectorsKeepsPublicReadAndRestoresRewritingWithPassword() {
        val card = MemoryCard()
        val before = card.blocks.map { it.copyOf() }
        assertEquals(16, ClassicProtection.apply(card, password, true))
        for (sector in 0..15) {
            val trailer = card.blocks[sector*4+3]
            assertArrayEquals(hex(if (sector == 0) "787788" else "0F078F"), trailer.copyOfRange(6,9))
            assertEquals(if (sector == 0) 0xc1 else 0x43, trailer[9].toInt() and 0xff)
            assertFalse(card.authenticate(sector, hex("FFFFFFFFFFFF"), true))
            assertTrue(card.authenticate(sector, before[sector*4+3].copyOfRange(0,6), false))
            for (offset in 0..2) assertArrayEquals(before[sector*4+offset], card.read(sector*4+offset))
            try { card.write(sector*4+1, ByteArray(16)); fail("public key must not rewrite") } catch (_: IllegalStateException) {}
        }
        assertEquals(16, ClassicProtection.apply(card, password, false))
        for (i in before.indices) assertArrayEquals(before[i], card.blocks[i])
    }

    @Test fun reprotectsAfterReplacingLinkWithArbitraryContactBytes() {
        val card = MemoryCard()
        for (value in listOf("https://oneinfo.online/c/test", "BEGIN:VCARD\r\nFN:বাংলা Contact\r\nEND:VCARD", "text", "")) {
            val data = value.toByteArray().copyOf(48)
            for (i in 0..2) card.blocks[4+i] = data.copyOfRange(i*16, i*16+16)
            for (protect in listOf(true, false)) {
                assertEquals(16, ClassicProtection.apply(card, password, protect))
                assertArrayEquals(data, card.blocks[4] + card.blocks[5] + card.blocks[6])
            }
        }
    }

    @Test fun validatesLateSectorKeysAndLayoutsBeforeWritingAnything() {
        val card = MemoryCard()
        card.blocks[15*4+3][10] = 0x12
        try { ClassicProtection.apply(card, password, true); fail() } catch (_: IllegalStateException) {}
        assertEquals(0, card.writes)
        val otherApp = MemoryCard(); otherApp.blocks[2][1] = 0x12
        try { ClassicProtection.apply(otherApp, password, true); fail() } catch (_: IllegalStateException) {}
        assertEquals(0, otherApp.writes)
        val locked = MemoryCard(); locked.blocks[7][6] = 0x00
        try { ClassicProtection.apply(locked, password, true); fail() } catch (error: ClassicProtection.SectorException) {
            assertEquals(1, error.sector)
            assertEquals("000788", error.accessBits)
            assertEquals(0x40, error.gpb)
        }
        assertEquals(0, locked.writes)
    }

    @Test fun refusesWrongPasswordsAndSupportsInterruptedOperationsWithTheSamePassword() {
        val card = MemoryCard()
        card.failAfter = 3
        try { ClassicProtection.apply(card, password, true); fail() } catch (e: ClassicProtection.WriteException) {
            assertEquals("PROTECTION_INTERRUPTED_RETRY_SAME_PASSWORD", e.message)
            assertEquals(4, e.sector)
            assertEquals("WRITE_TRAILER", e.stage)
            assertEquals("IOException", e.reason)
        }
        val previousWrites = card.writes
        try { ClassicProtection.apply(card, "123456ABCDEF", false); fail() } catch (_: IllegalStateException) {}
        assertEquals(previousWrites, card.writes)
        card.failAfter = Int.MAX_VALUE
        assertEquals(16, ClassicProtection.apply(card, password, true))
        assertEquals(16, ClassicProtection.apply(card, password, true))
        assertEquals(16, ClassicProtection.apply(card, password, false))
    }

    @Test fun protectsVcardOnKeyBWritableDataSectorsAndRestoresStandardOpenAccess() {
        val card = MemoryCard()
        for (sector in 1..15) hex("787788").copyInto(card.blocks[sector*4+3], 6)
        val dataBefore = card.blocks.map { it.copyOf() }
        assertEquals(16, ClassicProtection.apply(card, password, true))
        for (sector in 1..15) assertArrayEquals(hex("0F078F"), card.blocks[sector*4+3].copyOfRange(6,9))
        assertEquals(16, ClassicProtection.apply(card, password, false))
        for (sector in 1..15) assertArrayEquals(hex("7F0788"), card.blocks[sector*4+3].copyOfRange(6,9))
        for (block in dataBefore.indices) if (block % 4 != 3) assertArrayEquals(dataBefore[block], card.blocks[block])
        assertEquals(16, ClassicProtection.apply(card, password, true))
        val wrongKey = MemoryCard()
        for (sector in 1..15) hex("787788").copyInto(wrongKey.blocks[sector*4+3], 6)
        wrongKey.blocks[15*4+3][10] = 0x12
        try { ClassicProtection.apply(wrongKey, password, true); fail() } catch (error: ClassicProtection.SectorException) {
            assertEquals("WRONG_PASSWORD_OR_ISSUER_KEY", error.message)
            assertEquals(15, error.sector)
            assertEquals("787788", error.accessBits)
        }
        assertEquals(0, wrongKey.writes)
    }

    @Test fun rejectsOtherSizesAndPublicPasswordsWithoutWriting() {
        for (key in listOf("FFFFFFFFFFFF","000000000000","D3F7D3F7D3F7","A0A1A2A3A4A5","wrong")) {
            val card = MemoryCard()
            try { ClassicProtection.apply(card,key,true); fail() } catch (_: IllegalArgumentException) {}
            assertEquals(0,card.writes)
        }
        val card = MemoryCard(); card.size = 4096
        try { ClassicProtection.apply(card,password,true); fail() } catch (_: IllegalStateException) {}
        assertEquals(0,card.writes)
    }
}
