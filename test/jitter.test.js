import test from 'node:test';
import assert from 'node:assert/strict';
import {
    jitteredPollSeconds,
    naturalRandomMs,
    nextClaimWithJitter,
    retryAtWithJitter,
} from '../utils/jitter.js';

test('naturalRandomMs stays within bounds and produces varied draws', () => {
    const seen = new Set();
    for (let i = 0; i < 60; i++) {
        const val = naturalRandomMs(1500, 9500);
        assert.ok(val >= 1500 && val <= 9500, `out of range: ${val}`);
        seen.add(val);
    }
    assert.ok(seen.size > 25, 'expected non-predictable variance across draws');
    assert.equal(naturalRandomMs(500, 500), 500);
});

test('nextClaimWithJitter randomizes claim window and scales down for short vaults', () => {
    const base = 1_800_000_000_000;
    const settings = { jitterMinSeconds: 95, jitterMaxSeconds: 1680 };

    // 12-hour L6 vault: full [95s, 1680s] human window
    const offsets12h = new Set();
    for (let i = 0; i < 40; i++) {
        const scheduled = nextClaimWithJitter(base, settings, 12 * 3600_000);
        const deltaSec = (scheduled - base) / 1000;
        assert.ok(deltaSec >= 95 && deltaSec <= 1680, `unexpected 12h jitter: ${deltaSec}s`);
        offsets12h.add(Math.round(deltaSec));
    }
    assert.ok(offsets12h.size > 15);

    // 2-hour L1 vault: capped at 12% of 7200s = 864s (~14.4 min)
    for (let i = 0; i < 30; i++) {
        const scheduled = nextClaimWithJitter(base, settings, 2 * 3600_000);
        const deltaSec = (scheduled - base) / 1000;
        assert.ok(deltaSec >= 95 && deltaSec <= 864, `unexpected 2h jitter: ${deltaSec}s`);
    }
});

test('jitteredPollSeconds and retryAtWithJitter avoid fixed intervals', () => {
    const polls = new Set();
    for (let i = 0; i < 40; i++) {
        const p = jitteredPollSeconds(300);
        assert.ok(p >= 210 && p <= 390);
        polls.add(p);
    }
    assert.ok(polls.size > 10);

    const now = 1_800_000_000_000;
    const retries = new Set();
    for (let i = 0; i < 30; i++) {
        const r = retryAtWithJitter(10, now);
        assert.ok(r >= now + 510_000 && r <= now + 915_000);
        retries.add(r);
    }
    assert.ok(retries.size > 15);
});
