package app.meteorclaimer.moon

import app.meteorclaimer.moon.core.AccountInfoRaw
import app.meteorclaimer.moon.core.HotScreenParser
import app.meteorclaimer.moon.core.HotUserRaw
import app.meteorclaimer.moon.core.Jitter
import app.meteorclaimer.moon.core.MoonScreenParser
import app.meteorclaimer.moon.core.NearMoonMath
import app.meteorclaimer.moon.core.SecurityAudit
import app.meteorclaimer.moon.core.WalletAccount
import app.meteorclaimer.moon.engine.HotAutomationJs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime

class CoreLogicTest {
    @Test
    fun nearIdValidationAndMoonMath() {
        assertEquals("alice.near", NearMoonMath.normalizeNearAccountId("  ALICE.NEAR  "))
        assertTrue(NearMoonMath.isValidNearAccountId("demo-alice.tg"))
        assertTrue(NearMoonMath.isValidNearAccountId("demo-bob.near"))
        assertTrue(NearMoonMath.isValidNearAccountId("0123456789abcdef".repeat(4)))
        assertFalse(NearMoonMath.isValidNearAccountId("bad id.near"))
        assertFalse(NearMoonMath.isValidNearAccountId("alice.com"))

        assertEquals(68671.30194394, NearMoonMath.rawMoonToNumber("6867130194394"), 1e-8)

        val now = 1_800_000_000_000L
        val halfReady = NearMoonMath.computeVaultStatus(
            AccountInfoRaw(
                tokenBalanceRaw = "1000000000", // 10 MOON
                lastHarvestedAtNs = ((now - 3_600_000L) * 1_000_000L).toString(),
                productionPerHourRaw = "100000000", // 1 MOON/hr
                vaultLevel = 1, // 2h capacity
                labLevel = 1,
            ),
            nowMs = now,
        )
        assertTrue(halfReady.initialized)
        assertEquals(50.0, halfReady.fillPercent, 0.01)
        assertEquals(1.0, halfReady.estimatedInStorageMoon, 1e-6)
        assertFalse(halfReady.isReady)

        val fullReady = NearMoonMath.computeVaultStatus(
            AccountInfoRaw(
                tokenBalanceRaw = "1000000000",
                lastHarvestedAtNs = ((now - 8_000_000L) * 1_000_000L).toString(),
                productionPerHourRaw = "100000000",
                vaultLevel = 1,
                labLevel = 1,
            ),
            nowMs = now,
        )
        assertEquals(100.0, fullReady.fillPercent, 0.01)
        assertTrue(fullReady.isReady)
    }

    @Test
    fun secretValidationSsrfAndRedaction() {
        val sampleKey = "ed25519:3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy3J98t1WpEZ73CNmQviecrn"
        val bareKey = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy3J98t1WpEZ73CNmQviecrn"
        val sampleSeed = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu"
        assertTrue(NearMoonMath.isValidSecretCredential(sampleKey))
        assertTrue(NearMoonMath.isValidSecretCredential(bareKey))
        assertTrue(NearMoonMath.isValidSecretCredential(sampleSeed))
        assertFalse(NearMoonMath.isValidSecretCredential("not-a-key"))
        assertFalse(NearMoonMath.isValidSecretCredential("one two three"))

        assertEquals(sampleKey, NearMoonMath.normalizeSecretCredential(bareKey))
        assertEquals(sampleKey, NearMoonMath.normalizeSecretCredential("  $sampleKey  "))
        assertEquals(
            sampleSeed,
            NearMoonMath.normalizeSecretCredential("  alpha   beta\tgamma delta epsilon zeta eta theta iota kappa lambda   mu  "),
        )

        assertEquals("https://free.rpc.fastnear.com", NearMoonMath.validatePublicHttpsUrl("https://free.rpc.fastnear.com/"))
        assertEquals("", NearMoonMath.validatePublicHttpsUrl(""))
        assertNull(NearMoonMath.validatePublicHttpsUrl("http://free.rpc.fastnear.com"))
        assertNull(NearMoonMath.validatePublicHttpsUrl("https://127.0.0.1:8787"))
        assertNull(NearMoonMath.validatePublicHttpsUrl("https://169.254.169.254/latest"))
        assertNull(NearMoonMath.validatePublicHttpsUrl("https://192.168.1.1"))
        assertNull(NearMoonMath.validatePublicHttpsUrl("https://localhost"))

        assertEquals("Err: ed25519:[REDACTED]", NearMoonMath.redactSecrets("Err: $sampleKey"))
        assertEquals("Seed: [REDACTED_PHRASE]", NearMoonMath.redactSecrets("Seed: $sampleSeed"))
    }

    @Test
    fun organicJitterBoundsAndQuietSleepWindow() {
        val seen = mutableSetOf<Long>()
        repeat(50) {
            val d = Jitter.naturalRandomMs(1000L, 9000L)
            assertTrue(d in 1000L..9000L)
            seen.add(d)
        }
        assertTrue(seen.size > 20)

        // Short 2h L1 vault scales cap down to 12% of 7200s = 864s
        val base = ZonedDateTime.of(2026, 11, 30, 12, 0, 0, 0, ZoneId.of("UTC")).toInstant().toEpochMilli()
        repeat(30) {
            val s = Jitter.nextClaimWithJitter(
                baseReadyAtMs = base,
                minSec = 95,
                maxSec = 1680,
                capacityMs = 2 * 3_600_000L,
                quietHoursEnabled = false,
                zoneId = ZoneId.of("UTC"),
            )
            val deltaSec = (s - base) / 1000L
            assertTrue("deltaSec=$deltaSec", deltaSec in 95L..864L)
        }

        // Overnight quiet window 01:00-06:00 shifts 02:15 UTC vault fill until 06:03-06:24 UTC
        val nightReady = ZonedDateTime.of(2026, 11, 30, 2, 15, 0, 0, ZoneId.of("UTC")).toInstant().toEpochMilli()
        repeat(20) {
            val shifted = Jitter.nextClaimWithJitter(
                baseReadyAtMs = nightReady,
                minSec = 95,
                maxSec = 1680,
                capacityMs = 12 * 3_600_000L,
                quietHoursEnabled = true,
                quietStartHour = 1,
                quietEndHour = 6,
                zoneId = ZoneId.of("UTC"),
            )
            val shiftedZdt = ZonedDateTime.ofInstant(Instant.ofEpochMilli(shifted), ZoneId.of("UTC"))
            assertEquals(6, shiftedZdt.hour)
            assertTrue(shiftedZdt.minute in 3..24)
        }
    }

    @Test
    fun moonScreenParserAndClaimJudgment() {
        val ready = MoonScreenParser.parseMoonScreen(
            """
            Harvest Moon
            My ${'$'}MOON Balance : 388.066006
            0.216 ${'$'}MOON / Hour
            100.00%
            Harvest
            """.trimIndent(),
        )
        assertTrue(ready.ready)
        assertEquals(388.066006, ready.balance!!, 1e-6)
        assertEquals(100.0, ready.fillPercent!!, 0.01)

        val cooling = MoonScreenParser.parseMoonScreen("My \$MOON Balance : 390.658\n0.34%\nNext Harvest : 11:58:10")
        assertFalse(cooling.ready)
        assertEquals(11 * 3600 + 58 * 60 + 10, cooling.nextHarvestSeconds)

        assertTrue(MoonScreenParser.parseMoonScreen("Attention Required! | Cloudflare\nSorry, you have been blocked").blockedByWaf)
        assertTrue(MoonScreenParser.parseMoonScreen("Welcome\nEnter Password\nUnlock").needsUnlock)
        assertEquals("ready_to_reveal", MoonScreenParser.parseMoonScreen("Click to reveal prize").modalState)

        val verdict = MoonScreenParser.judgeClaim(ready, cooling, null, null)
        assertEquals("verified", verdict.state)
        assertEquals("screen_balance", verdict.how)
        assertNotNull(verdict.claimed)
        assertEquals(2.591994, verdict.claimed!!, 1e-4)
    }

    @Test
    fun meteorUrlOriginPinningTest() {
        assertTrue(SecurityAudit.isAllowedMeteorUrl("https://wallet.meteorwallet.app/wallet/harvest_moon/harvest"))
        assertTrue(SecurityAudit.isAllowedMeteorUrl("https://wallet.meteorwallet.app/add_wallet/import_wallet"))
        assertTrue(SecurityAudit.isAllowedMeteorUrl("https://sub.meteorwallet.app:443/path"))
        assertFalse(SecurityAudit.isAllowedMeteorUrl("http://wallet.meteorwallet.app/wallet"))
        assertFalse(SecurityAudit.isAllowedMeteorUrl("https://wallet.meteorwallet.app.evil.com/wallet"))
        assertFalse(SecurityAudit.isAllowedMeteorUrl("https://user@wallet.meteorwallet.app/wallet"))
        assertFalse(SecurityAudit.isAllowedMeteorUrl("https://wallet.meteorwallet.app:8443/wallet"))
        assertFalse(SecurityAudit.isAllowedMeteorUrl("javascript:alert(1)"))
        assertFalse(SecurityAudit.isAllowedMeteorUrl("file:///data/local/tmp/x.html"))
        assertFalse(SecurityAudit.isAllowedMeteorUrl(""))
        assertFalse(SecurityAudit.isAllowedMeteorUrl(null))
        assertEquals("65:40…02:4c", SecurityAudit.formatShortFingerprint(SecurityAudit.EXPECTED_CERT_SHA256))

        // HOT Wallet origin pinning
        assertTrue(SecurityAudit.isAllowedHotUrl("https://tgapp.herewallet.app/hot"))
        assertTrue(SecurityAudit.isAllowedHotUrl("https://tgapp.herewallet.app/auth/import/key"))
        assertTrue(SecurityAudit.isAllowedHotUrl("https://my.herewallet.app/"))
        assertTrue(SecurityAudit.isAllowedHotUrl("https://sse-bridge.hot-labs.org/events"))
        assertFalse(SecurityAudit.isAllowedHotUrl("http://tgapp.herewallet.app/hot"))
        assertFalse(SecurityAudit.isAllowedHotUrl("https://tgapp.herewallet.app.evil.com/hot"))
        assertFalse(SecurityAudit.isAllowedHotUrl("https://t.me/hotonnear"))
        assertTrue(SecurityAudit.isAllowedVaultUrl(WalletAccount.PROTOCOL_HOT, "https://tgapp.herewallet.app/hot"))
        assertFalse(SecurityAudit.isAllowedVaultUrl(WalletAccount.PROTOCOL_HOT, "https://wallet.meteorwallet.app/wallet"))
        assertFalse(SecurityAudit.isAllowedVaultUrl(WalletAccount.PROTOCOL_MOON, "https://tgapp.herewallet.app/hot"))
    }

    @Test
    fun hotContractMathAndHexSecretValidation() {
        val now = 1_800_000_000_000L
        // Exact game.hot.tg levels for demo-alice.tg: firespace=5 (25000), boost=14 (2.0x), storage=25 (24h)
        val halfHot = NearMoonMath.computeHotVaultStatus(
            HotUserRaw(
                balanceRaw = 1_812_973_183L,
                lastClaimNs = (now - 12 * 3_600_000L) * 1_000_000L,
                firespace = 5,
                boost = 14,
                storage = 25,
            ),
            nowMs = now,
        )
        assertTrue(halfHot.initialized)
        assertEquals(1812.973183, halfHot.balanceMoon, 1e-6)
        assertEquals(0.05, halfHot.productionPerHourMoon, 1e-6)
        assertEquals(86_400_000L, halfHot.capacityMs)
        assertEquals(50.0, halfHot.fillPercent, 0.01)
        assertEquals(0.6, halfHot.estimatedInStorageMoon, 1e-4)
        assertEquals(6, halfHot.vaultLevel)
        assertEquals(6, halfHot.labLevel)
        assertFalse(halfHot.isReady)

        val fullHot = NearMoonMath.computeHotVaultStatus(
            HotUserRaw(
                balanceRaw = 500_000L,
                lastClaimNs = (now - 8_000_000L) * 1_000_000L,
                firespace = 0,
                boost = 10,
                storage = 20, // 2h
            ),
            nowMs = now,
        )
        assertEquals(0.5, fullHot.balanceMoon, 1e-6)
        assertEquals(0.005, fullHot.productionPerHourMoon, 1e-6)
        assertEquals(100.0, fullHot.fillPercent, 0.01)
        assertTrue(fullHot.isReady)

        val hexKey = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"
        assertTrue(NearMoonMath.isValidSecretCredential(hexKey))
        assertTrue(NearMoonMath.isValidSecretCredential("0x$hexKey"))
        assertEquals("0x$hexKey", NearMoonMath.normalizeSecretCredential(hexKey, WalletAccount.PROTOCOL_HOT))
        assertEquals("Key: 0x[REDACTED]", NearMoonMath.redactSecrets("Key: 0x$hexKey"))
    }

    @Test
    fun hotScreenParserAndClaimJudgment() {
        val full = "Home\nIn storage:\n0.1234\nHOT Balance: 12.345678\nStorage\nFilled\n0.0617 HOT/hour\nCheck NEWS\nClaim HOT"
        val after = "Home\nIn storage:\n0.000012\nHOT Balance:\n12\n.469078\nStorage\n2h 0m to fill\n0.0617 HOT/hour\nClaim HOT"

        val beforeScreen = HotScreenParser.parseHotScreen(full)
        assertTrue(beforeScreen.readable)
        assertTrue(beforeScreen.filled)
        assertTrue(beforeScreen.hasCheckNews)
        assertTrue(beforeScreen.hasClaimHot)
        assertEquals(0.1234, beforeScreen.inStorage!!, 1e-6)
        assertEquals(12.345678, beforeScreen.balance!!, 1e-6)
        assertEquals(0.0617, beforeScreen.rate!!, 1e-6)

        val afterScreen = HotScreenParser.parseHotScreen(after)
        assertEquals(12.469078, afterScreen.balance!!, 1e-6)
        assertEquals(120, afterScreen.minutesToFill)
        assertFalse(afterScreen.filled)

        assertEquals(45, HotScreenParser.parseHotScreen("45m to fill").minutesToFill)
        assertEquals(180, HotScreenParser.parseHotScreen("3h to fill").minutesToFill)
        assertEquals(307, HotScreenParser.parseHotScreen("5h 7m to fill").minutesToFill)

        val verified = HotScreenParser.judgeClaim(beforeScreen, afterScreen, null, null)
        assertEquals("verified", verified.state)
        assertEquals("balance", verified.how)
        assertEquals(0.1234, verified.claimed!!, 1e-6)

        val queued = HotScreenParser.judgeClaim(beforeScreen, HotScreenParser.parseHotScreen("$full\nClaiming in queue, wait please..."), null, null)
        assertEquals("pending", queued.state)

        val failed = HotScreenParser.judgeClaim(beforeScreen, beforeScreen, null, null)
        assertEquals("failed", failed.state)

        val unknown = HotScreenParser.judgeClaim(beforeScreen, HotScreenParser.parseHotScreen("Loading..."), null, null)
        assertEquals("unknown", unknown.state)
    }

    @Test
    fun hotAutomationScriptHardeningGuards() {
        val script = HotAutomationJs.buildStepScript(
            secret = null,
            accountId = null,
            allowImport = false,
            expectInitialized = true,
            expectReady = true,
        )
        assertTrue(script.contains("window.postMessage({ navigate: '/hot' }, window.location.origin)"))
        assertTrue(script.contains("window.__hotTriedNonMpc"))
        assertTrue(script.contains("window.__hotTriedMpc"))
        assertTrue(script.contains("wallet_booting"))
        assertTrue(script.contains("var expectInitialized = true;"))
        assertTrue(script.contains("var expectReady = true;"))
        assertTrue(script.contains("Click\\s+anywhere\\s+to\\s+continue"))
        assertTrue(script.contains("isInsideFirstClaimModal"))
        assertTrue(script.contains("findTermsCheckbox"))
        assertTrue(script.contains("terms_accepted"))
        assertTrue(script.contains("Accept\\s*&\\s*Continue"))

        val liveScreen = HotScreenParser.parseHotScreen(
            "Explore villages\nIn storage\n0.010000\nHOT balance\n0.278\nWooden Storage\nFilled · 0.005 HOT/hour\nClaim HOT\nClaim to keep mining",
        )
        assertTrue(liveScreen.readable)
        assertTrue(liveScreen.filled)
        assertTrue(liveScreen.hasClaimHot)
        assertEquals(0.01, liveScreen.inStorage!!, 1e-6)
        assertEquals(0.278, liveScreen.balance!!, 1e-6)
        assertEquals(0.005, liveScreen.rate!!, 1e-6)

        val clickScript = HotAutomationJs.buildClickClaimScript()
        assertTrue(clickScript.contains("isInsideFirstClaimModal"))
        assertTrue(clickScript.contains("Continue\\s+with\\s+HOT"))
        assertTrue(clickScript.contains("Claim\\s+HOT"))
    }
}
