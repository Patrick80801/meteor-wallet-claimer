import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_VAULT_LEVELS,
    utf8ToBase64,
    bytesToUtf8,
    isValidNearAccountId,
    normalizeNearAccountId,
    rawMoonToNumber,
    computeVaultStatus,
    formatMoon,
    formatDuration,
    escapeHtml,
    normalizeWorkerUrl,
    buildStatusMessage,
} from '../tgcloud/lib/nearMath.js';

test('utf8ToBase64 and bytesToUtf8 work without Node Buffer', () => {
    const sample = JSON.stringify({ account_id: 'alice.near', note: '☄️' });
    const b64 = utf8ToBase64(sample);
    assert.equal(b64, Buffer.from(sample, 'utf8').toString('base64'));
    const bytes = Array.from(new TextEncoder().encode(sample));
    assert.equal(bytesToUtf8(bytes), sample);
});

test('isValidNearAccountId validates mainnet named, tg, and implicit accounts', () => {
    assert.equal(isValidNearAccountId('alice.near'), true);
    assert.equal(isValidNearAccountId('  Alice.NEAR '), true);
    assert.equal(isValidNearAccountId('sub.user_1.tg'), true);
    assert.equal(isValidNearAccountId('a'.repeat(64)), true);
    assert.equal(isValidNearAccountId('not_valid'), false);
    assert.equal(isValidNearAccountId('bad space.near'), false);
    assert.equal(normalizeNearAccountId('  Alice.NEAR '), 'alice.near');
});

test('rawMoonToNumber and computeVaultStatus compute exact L1..L10 status', () => {
    assert.equal(rawMoonToNumber('200000'), 0.002);
    assert.equal(rawMoonToNumber('13911986828'), 139.11986828);

    assert.equal(computeVaultStatus(null, DEFAULT_VAULT_LEVELS, 1_700_000_000_000).initialized, false);

    const baseMs = 1_795_814_000_000;
    const info = {
        token_balance: '500000000',
        last_harvested_at: String(BigInt(baseMs) * 1_000_000n),
        production_per_hour: '100000000',
        vault_level: 1,
        lab_level: 2,
    };

    const half = computeVaultStatus(info, DEFAULT_VAULT_LEVELS, baseMs + 3600_000);
    assert.equal(half.fillPercent, 50);
    assert.equal(half.estimatedInStorageMoon, 1);
    assert.equal(half.isReady, false);

    const ready = computeVaultStatus(info, DEFAULT_VAULT_LEVELS, baseMs + 7200_001);
    assert.equal(ready.fillPercent, 100);
    assert.equal(ready.estimatedInStorageMoon, 2);
    assert.equal(ready.isReady, true);

    const expectedHours = [2, 3, 4, 6, 8, 12, 16, 20, 24, 48];
    expectedHours.forEach((hours, idx) => {
        const res = computeVaultStatus({ ...info, vault_level: idx + 1 }, DEFAULT_VAULT_LEVELS, baseMs);
        assert.equal(res.capacityMs, hours * 3600_000);
    });
});

test('formatting, URL normalization, and status message builder', () => {
    assert.equal(formatMoon(12.34567), '12.3457');
    assert.equal(formatDuration(0), 'READY');
    assert.equal(formatDuration(3665_000), '1h 01m 05s');
    assert.equal(escapeHtml('<script>&'), '&lt;script&gt;&amp;');
    assert.equal(normalizeWorkerUrl('https://worker.example.com///'), 'https://worker.example.com');
    assert.equal(normalizeWorkerUrl(''), '');
    assert.throws(() => normalizeWorkerUrl('ftp://invalid.com'));

    const msg = buildStatusMessage(
        [
            {
                name: 'Main <1>',
                accountId: 'alice.near',
                status: {
                    initialized: true,
                    balanceMoon: 10,
                    productionPerHourMoon: 1,
                    fillPercent: 100,
                    estimatedInStorageMoon: 2,
                    remainingMs: 0,
                    isReady: true,
                },
            },
        ],
        Date.UTC(2026, 10, 27, 12, 0, 0)
    );
    assert.match(msg, /1\/1 ready/);
    assert.match(msg, /Main &lt;1&gt;/);
    assert.match(msg, /READY TO HARVEST/);
});
