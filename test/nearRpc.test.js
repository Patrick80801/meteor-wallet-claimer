import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_VAULT_LEVELS,
    rawMoonToNumber,
    computeVaultStatus,
    judgeRpcClaim,
} from '../utils/nearRpc.js';

test('rawMoonToNumber converts 8-decimal MOON integers accurately', () => {
    assert.equal(rawMoonToNumber('200000'), 0.002);
    assert.equal(rawMoonToNumber('13911986828'), 139.11986828);
    assert.equal(rawMoonToNumber('100000000'), 1);
    assert.equal(rawMoonToNumber('0'), 0);
    assert.equal(rawMoonToNumber(null), 0);
    assert.equal(rawMoonToNumber('invalid'), 0);
});

test('computeVaultStatus handles uninitialized accounts', () => {
    const status = computeVaultStatus(null, DEFAULT_VAULT_LEVELS, 1_700_000_000_000);
    assert.equal(status.initialized, false);
    assert.equal(status.isReady, false);
});

test('computeVaultStatus computes partial fill and ready 100% fill for L1..L10', () => {
    const baseMs = 1_795_814_000_000;
    const baseNs = String(BigInt(baseMs) * 1_000_000n);
    const info = {
        token_balance: '500000000',
        last_harvested_at: baseNs,
        production_per_hour: '100000000', // 1 MOON/hr
        vault_level: 1, // 2h = 7,200,000 ms
        lab_level: 2,
    };

    // After 1 hour -> 50% full, 1h remaining
    const half = computeVaultStatus(info, DEFAULT_VAULT_LEVELS, baseMs + 3600 * 1000);
    assert.equal(half.initialized, true);
    assert.equal(half.balanceMoon, 5);
    assert.equal(half.productionPerHourMoon, 1);
    assert.equal(half.fillPercent, 50);
    assert.equal(half.estimatedInStorageMoon, 1);
    assert.equal(half.remainingMs, 3600 * 1000);
    assert.equal(half.isReady, false);

    // After 3 hours -> capped at 100% (2 MOON), 0ms remaining, ready!
    const full = computeVaultStatus(info, DEFAULT_VAULT_LEVELS, baseMs + 3 * 3600 * 1000);
    assert.equal(full.fillPercent, 100);
    assert.equal(full.estimatedInStorageMoon, 2);
    assert.equal(full.remainingMs, 0);
    assert.equal(full.isReady, true);

    // Verify all vault capacities L1..L10
    const expectedHours = [2, 3, 4, 6, 8, 12, 16, 20, 24, 48];
    for (let i = 0; i < expectedHours.length; i++) {
        const lvl = computeVaultStatus({ ...info, vault_level: i + 1 }, DEFAULT_VAULT_LEVELS, baseMs);
        assert.equal(lvl.capacityMs, expectedHours[i] * 3600 * 1000);
    }
});

test('judgeRpcClaim verifies timestamp advancement, balance increase, and unchanged state', () => {
    const before = { initialized: true, lastHarvestedAtMs: 1000, balanceMoon: 5 };
    const harvested = { initialized: true, lastHarvestedAtMs: 2000, balanceMoon: 5.5, nextClaimAtMs: 9200 };
    assert.deepEqual(judgeRpcClaim(before, harvested), {
        state: 'verified',
        how: 'rpc',
        claimed: 0.5,
        balance: 5.5,
        nextClaimAtMs: 9200,
    });

    const balOnly = { initialized: true, lastHarvestedAtMs: 1000, balanceMoon: 5.25, nextClaimAtMs: 8200 };
    assert.equal(judgeRpcClaim(before, balOnly).how, 'rpc_balance');
    assert.equal(judgeRpcClaim(before, balOnly).claimed, 0.25);

    const same = { initialized: true, lastHarvestedAtMs: 1000, balanceMoon: 5, nextClaimAtMs: 8200 };
    assert.equal(judgeRpcClaim(before, same).state, 'unchanged');

    assert.equal(judgeRpcClaim(null, same), null);
});
