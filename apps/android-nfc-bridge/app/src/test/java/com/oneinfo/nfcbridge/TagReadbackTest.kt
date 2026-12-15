package com.oneinfo.nfcbridge

import java.time.Instant
import org.junit.Assert.*
import org.junit.Test

class TagReadbackTest {
    @Test fun secondTapOnlyVerifiesTheFormattedTag() {
        for (mode in listOf(MainActivity.TaskMode.WRITE, MainActivity.TaskMode.UTILITY_WRITE)) {
            val first = MainActivity.Task("session", mode, Instant.MAX)
            assertFalse(first.readbackOnly)
            assertTrue(first.acceptsTag("ABCD"))

            val verify = first.copy(verifyUid = "ABCD")
            assertTrue(verify.readbackOnly)
            assertFalse(verify.acceptsTag("1234"))
            assertFalse(verify.acceptsTag(""))
            assertTrue(verify.acceptsTag("ABCD"))
        }
    }
}
