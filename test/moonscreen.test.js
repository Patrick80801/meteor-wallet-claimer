import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMoonScreen, judgeClaim } from '../utils/moonscreen.js';

const READY_SCREEN = [
    'Harvest Moon',
    'My $MOON Balance : 12.345678',
    '0.125 $MOON / Hour',
    '100%',
    'Harvest',
].join('\n');

const COOLDOWN_SCREEN = [
    'Harvest Moon',
    'My $MOON Balance : 12.595678',
    '0.125 $MOON / Hour',
    '1.25%',
    'Next Harvest : 119:04',
].join('\n');

test('parseMoonScreen reads ready Harvest Moon screen', () => {
    assert.deepEqual(parseMoonScreen(READY_SCREEN), {
        balance: 12.345678,
        rate: 0.125,
        fillPercent: 100,
        nextHarvestSeconds: null,
        ready: true,
        blockedByWaf: false,
        needsUnlock: false,
        needsSetup: false,
        needsInit: false,
        modalState: null,
        readable: true,
    });
});

test('parseMoonScreen reads m:ss and h:mm:ss cooldown formats', () => {
    const cd = parseMoonScreen(COOLDOWN_SCREEN);
    assert.equal(cd.balance, 12.595678);
    assert.equal(cd.rate, 0.125);
    assert.equal(cd.fillPercent, 1.25);
    assert.equal(cd.nextHarvestSeconds, 119 * 60 + 4);
    assert.equal(cd.ready, false);
    assert.equal(cd.readable, true);

    const hms = parseMoonScreen('Next Harvest : 1:59:04');
    assert.equal(hms.nextHarvestSeconds, 3600 + 59 * 60 + 4);
    assert.equal(hms.ready, false);
});

test('parseMoonScreen recognizes modal, unlock, setup, init, and unreadable states', () => {
    assert.equal(parseMoonScreen('Click to reveal prize').modalState, 'ready_to_reveal');
    assert.equal(parseMoonScreen('You won 0.5 MOON! Click to continue').modalState, 'opened');
    assert.equal(parseMoonScreen('Harvest Summary\nClose\nShare on X').modalState, 'summary');
    assert.equal(parseMoonScreen('Welcome alice.near\nEnter Password\nUnlock').needsUnlock, true);
    assert.equal(parseMoonScreen('Create a Password\nEnter Password\nConfirm Password').needsSetup, true);
    assert.equal(parseMoonScreen('Start Harvesting\nClaim Free Tinker').needsInit, true);
    assert.equal(parseMoonScreen('Attention Required! | Cloudflare\nSorry, you have been blocked').blockedByWaf, true);
    assert.equal(parseMoonScreen('Loading...').readable, false);
    assert.equal(parseMoonScreen('').readable, false);
});

test('judgeClaim prefers verified on-chain RPC verdict over screen fallback', () => {
    const beforeRpc = { initialized: true, lastHarvestedAtMs: 1000, balanceMoon: 10 };
    const afterRpc = { initialized: true, lastHarvestedAtMs: 8200000, balanceMoon: 10.25, nextClaimAtMs: 15400000 };
    const verdict = judgeClaim(parseMoonScreen(READY_SCREEN), parseMoonScreen('Loading...'), beforeRpc, afterRpc);
    assert.deepEqual(verdict, {
        state: 'verified',
        how: 'rpc',
        claimed: 0.25,
        balance: 10.25,
        nextClaimAtMs: 15400000,
    });
});

test('judgeClaim falls back to screen balance, timer restart, and fill drop', () => {
    const now = 1_700_000_000_000;
    const before = parseMoonScreen(READY_SCREEN);
    const after = parseMoonScreen(COOLDOWN_SCREEN);

    const byBalance = judgeClaim(before, after, null, null, now);
    assert.equal(byBalance.state, 'verified');
    assert.equal(byBalance.how, 'screen_balance');
    assert.equal(byBalance.claimed, 0.25);
    assert.equal(byBalance.nextClaimAtMs, now + (119 * 60 + 4) * 1000);

    const noBalanceBefore = parseMoonScreen('100%\nHarvest');
    const noBalanceAfter = parseMoonScreen('0%\nNext Harvest : 119:50');
    const byTimer = judgeClaim(noBalanceBefore, noBalanceAfter, null, null, now);
    assert.equal(byTimer.state, 'verified');
    assert.equal(byTimer.how, 'screen_timer');

    const fillOnlyBefore = parseMoonScreen('98.5%\nHarvest');
    const fillOnlyAfter = parseMoonScreen('1.0%');
    const byFill = judgeClaim(fillOnlyBefore, fillOnlyAfter, null, null, now);
    assert.equal(byFill.state, 'verified');
    assert.equal(byFill.how, 'screen_fill');
});

test('judgeClaim reports failed and unknown outcomes accurately', () => {
    const before = parseMoonScreen(READY_SCREEN);
    assert.equal(judgeClaim(before, before, null, null).state, 'failed');
    assert.equal(judgeClaim(parseMoonScreen(COOLDOWN_SCREEN), parseMoonScreen(COOLDOWN_SCREEN), null, null).state, 'failed');
    assert.equal(
        judgeClaim(
            before,
            parseMoonScreen('Loading...'),
            { initialized: true, lastHarvestedAtMs: 1000, balanceMoon: 10 },
            { initialized: true, lastHarvestedAtMs: 1000, balanceMoon: 10, nextClaimAtMs: 2000 }
        ).state,
        'failed'
    );
    assert.equal(judgeClaim(before, parseMoonScreen('Loading...'), null, null).state, 'unknown');
});
