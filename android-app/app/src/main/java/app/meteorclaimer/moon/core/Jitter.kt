package app.meteorclaimer.moon.core

import java.security.SecureRandom
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong

object Jitter {
    private val rng = SecureRandom()

    fun randomLongInclusive(min: Long, max: Long): Long {
        val lo = min(min, max)
        val hi = max(min, max)
        val span = hi - lo
        if (span <= 0L) return lo
        if (span < Int.MAX_VALUE.toLong()) {
            return lo + rng.nextInt(span.toInt() + 1).toLong()
        }
        val bits = (rng.nextLong() ushr 1) % (span + 1L)
        return lo + bits
    }

    /**
     * Bell-skewed randomized delay using two draws plus a 20% slow upper tail so
     * claim timings mimic human check-ins without repeating a fixed interval.
     */
    fun naturalRandomMs(minMs: Long, maxMs: Long): Long {
        val lo = max(0L, min(minMs, maxMs))
        val hi = max(lo, max(minMs, maxMs))
        val span = hi - lo
        if (span <= 0L) return lo

        val roll = rng.nextInt(100)
        if (roll < 20) {
            return randomLongInclusive(lo + (span * 45L) / 100L, hi)
        }
        val a = randomLongInclusive(0L, span)
        val b = randomLongInclusive(0L, (span * 75L) / 100L)
        return lo + min(span, (a + b) / 2L)
    }

    /**
     * Computes a randomized next-claim timestamp after `baseReadyAtMs`.
     * Scales max jitter down for short low-level vaults (<= 4h), and optionally defers claims
     * landing inside the user's configured local quiet sleep window until wake-up + human jitter.
     */
    fun nextClaimWithJitter(
        baseReadyAtMs: Long,
        minSec: Int = 95,
        maxSec: Int = 1680,
        capacityMs: Long? = null,
        quietHoursEnabled: Boolean = false,
        quietStartHour: Int = 1,
        quietEndHour: Int = 6,
        zoneId: ZoneId = ZoneId.systemDefault(),
    ): Long {
        val effectiveMin = max(30, minSec)
        var effectiveMax = max(effectiveMin + 30, maxSec)
        if (capacityMs != null && capacityMs > 0L) {
            val capBound = max(effectiveMin + 60, floor((capacityMs / 1000.0) * 0.12).toInt())
            effectiveMax = min(effectiveMax, capBound)
        }

        val candidate = baseReadyAtMs + naturalRandomMs(effectiveMin * 1000L, effectiveMax * 1000L)
        if (!quietHoursEnabled || quietStartHour == quietEndHour) {
            return candidate
        }

        val startH = ((quietStartHour % 24) + 24) % 24
        val endH = ((quietEndHour % 24) + 24) % 24
        val zdt = ZonedDateTime.ofInstant(Instant.ofEpochMilli(candidate), zoneId)
        val hour = zdt.hour

        val inQuietWindow = if (startH < endH) {
            hour in startH until endH
        } else {
            // Overnight wrap (e.g., 23:00 -> 06:00)
            hour >= startH || hour < endH
        }
        if (!inQuietWindow) return candidate

        var wakeBase = zdt.withHour(endH).withMinute(0).withSecond(0).withNano(0)
        if (startH > endH && hour >= startH) {
            wakeBase = wakeBase.plusDays(1)
        }
        val wakeMs = wakeBase.toInstant().toEpochMilli() + naturalRandomMs(3 * 60_000L, 24 * 60_000L)
        return max(candidate, wakeMs)
    }

    fun retryAtWithJitter(baseMinutes: Int, nowMs: Long = System.currentTimeMillis()): Long {
        val minMs = max(60_000L, (baseMinutes * 60_000.0 * 0.85).roundToLong())
        val maxMs = (baseMinutes * 60_000.0 * 1.45).roundToLong() + 45_000L
        return nowMs + naturalRandomMs(minMs, maxMs)
    }

    fun staggerGapMs(): Long = naturalRandomMs(35_000L, 125_000L)
}
