// Cryptographically seeded, bell-skewed timing jitter so automated claims and UI interactions
// never land on predictable fixed offsets or metronome intervals.
import crypto from 'crypto';

export function randomIntInclusive(min, max) {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    if (hi <= lo) return lo;
    return crypto.randomInt(lo, hi + 1);
}

/**
 * Skewed bell-like random integer in [min, max]: blends two independent draws with an
 * occasional long-tail draw (~20% of cycles) to mimic natural human check-in habits.
 */
export function naturalRandomMs(minMs, maxMs) {
    const lo = Math.max(0, Math.round(Math.min(minMs, maxMs)));
    const hi = Math.max(lo, Math.round(Math.max(minMs, maxMs)));
    if (hi <= lo) return lo;

    const span = hi - lo;
    const roll = crypto.randomInt(0, 100);
    if (roll < 20) {
        // Occasional slower check-in in the upper half of the window
        return randomIntInclusive(lo + Math.floor(span * 0.45), hi);
    }
    // Bell-clustered draw skewed slightly toward the earlier-middle window
    const a = randomIntInclusive(0, span);
    const b = randomIntInclusive(0, Math.floor(span * 0.75));
    return lo + Math.min(span, Math.round((a + b) / 2));
}

export function humanPause(minMs = 1200, maxMs = 3600) {
    return new Promise((resolve) => setTimeout(resolve, naturalRandomMs(minMs, maxMs)));
}

/**
 * Computes a randomized next-claim timestamp after `baseReadyAtMs`.
 * Scales maximum jitter down gently for short low-level vaults (<= 4h) so small vaults
 * don't sit full too long, while 12h-24h vaults vary across a 2m-28m human window.
 */
export function nextClaimWithJitter(baseReadyAtMs, settings = {}, capacityMs = null) {
    const minSec = Math.max(30, Number(settings.jitterMinSeconds) || 95);
    let maxSec = Math.max(minSec + 30, Number(settings.jitterMaxSeconds) || 1680);

    if (Number.isFinite(capacityMs) && capacityMs > 0) {
        const capBoundSec = Math.max(minSec + 60, Math.floor((capacityMs / 1000) * 0.12));
        maxSec = Math.min(maxSec, capBoundSec);
    }

    const offsetMs = naturalRandomMs(minSec * 1000, maxSec * 1000);
    return Math.round(baseReadyAtMs + offsetMs);
}

/**
 * Adds randomized jitter around a retry delay (in minutes) so retries never fire on exact intervals.
 */
export function retryAtWithJitter(baseMinutes, nowMs = Date.now()) {
    const minMs = Math.max(60_000, Math.round(baseMinutes * 60_000 * 0.85));
    const maxMs = Math.round(baseMinutes * 60_000 * 1.45) + 45_000;
    return nowMs + naturalRandomMs(minMs, maxMs);
}

/**
 * Varies scheduler loop sleep by ±30% so background checks never run on a fixed 300.0s metronome.
 */
export function jitteredPollSeconds(baseSeconds = 300) {
    const base = Math.max(30, Number(baseSeconds) || 300);
    const lo = Math.max(25, Math.round(base * 0.7));
    const hi = Math.max(lo + 5, Math.round(base * 1.3));
    return randomIntInclusive(lo, hi);
}
