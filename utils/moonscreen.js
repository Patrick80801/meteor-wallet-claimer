// Parses visible text on Meteor Wallet's Harvest Moon screen and judges claim outcomes.
import { secondsOf } from './activity.js';
import { judgeRpcClaim } from './nearRpc.js';

function parseAmount(str) {
    if (!str) return null;
    const value = Number(String(str).replace(/[\s,]/g, ''));
    return Number.isFinite(value) ? value : null;
}

export function parseMoonScreen(raw) {
    const text = String(raw || '').replace(/\u00a0/g, ' ');

    const balanceMatch = text.match(/My\s+\$?MOON\s+Balance\s*:\s*(\d[\d,]*(?:\s*\.\s*\d+)?)/i);
    const rateMatch = text.match(/(\d[\d,]*(?:\.\d+)?)\s*\$?MOON\s*\/\s*Hour/i);
    const fillMatch = text.match(/\b(\d{1,3}(?:\.\d+)?)\s*%/);
    const nextMatch = text.match(/Next\s+Harvest\s*:\s*((?:\d+\s*:\s*)?\d+\s*:\s*\d{2})/i);

    const balance = balanceMatch ? parseAmount(balanceMatch[1]) : null;
    const rate = rateMatch ? parseAmount(rateMatch[1]) : null;
    const rawPercent = fillMatch ? Number(fillMatch[1]) : null;
    const fillPercent = rawPercent !== null && rawPercent >= 0 && rawPercent <= 100 ? rawPercent : null;
    const nextHarvestSeconds = nextMatch ? secondsOf(nextMatch[1]) : null;

    const hasStandaloneHarvest = /(?:^|\r?\n)\s*Harvest\s*(?:\r?\n|$)/i.test(text);
    const ready = hasStandaloneHarvest && nextHarvestSeconds === null;

    const blockedByWaf = /Sorry,\s+you\s+have\s+been\s+blocked|Attention\s+Required!\s*\|\s*Cloudflare/i.test(text);
    const needsUnlock = /Enter Password/i.test(text) && /\bUnlock\b/i.test(text);
    const needsSetup =
        /Create a Password/i.test(text) ||
        /Create New Wallet/i.test(text) ||
        /Import Existing Wallet/i.test(text) ||
        /Import an existing wallet/i.test(text) ||
        /Find my account/i.test(text) ||
        /Select import method/i.test(text);

    let modalState = null;
    if (/Click to reveal prize/i.test(text)) modalState = 'ready_to_reveal';
    else if (/Click to continue/i.test(text)) modalState = 'opened';
    else if (/Share on X/i.test(text)) modalState = 'summary';

    const readable =
        balance !== null ||
        rate !== null ||
        fillPercent !== null ||
        nextHarvestSeconds !== null ||
        ready ||
        modalState !== null;

    const needsInit =
        !readable &&
        !blockedByWaf &&
        !needsUnlock &&
        !needsSetup &&
        /Initialize|Start\s+Harvesting|Start\s+Mining|Claim\s+Free\s+Tinker/i.test(text);

    return {
        balance,
        rate,
        fillPercent,
        nextHarvestSeconds,
        ready,
        blockedByWaf,
        needsUnlock,
        needsSetup,
        needsInit,
        modalState,
        readable,
    };
}

const round8 = (n) => Math.round(n * 1e8) / 1e8;

function believableMax(before, after) {
    if (before?.rate > 0) {
        const hours = after?.nextHarvestSeconds > 0 ? after.nextHarvestSeconds / 3600 + 0.5 : 48;
        return before.rate * hours * 1.5 + 0.01;
    }
    return before?.balance > 0 ? Infinity : 0;
}

export function judgeClaim(beforeScreen, afterScreen, beforeRpc, afterRpc, now = Date.now()) {
    const rpcVerdict = beforeRpc && afterRpc ? judgeRpcClaim(beforeRpc, afterRpc) : null;
    if (rpcVerdict?.state === 'verified') {
        return rpcVerdict;
    }

    const fallbackNextAt =
        afterRpc?.nextClaimAtMs ||
        (afterScreen?.nextHarvestSeconds != null ? now + afterScreen.nextHarvestSeconds * 1000 : null);

    if (beforeScreen?.balance != null && afterScreen?.balance != null) {
        const gained = round8(afterScreen.balance - beforeScreen.balance);
        if (gained > 0 && gained <= believableMax(beforeScreen, afterScreen)) {
            return {
                state: 'verified',
                how: 'screen_balance',
                claimed: gained,
                balance: afterScreen.balance,
                nextClaimAtMs: fallbackNextAt,
            };
        }
    }

    const timerRestarted =
        afterScreen?.nextHarvestSeconds != null &&
        (beforeScreen?.ready === true ||
            (beforeScreen?.nextHarvestSeconds != null &&
                afterScreen.nextHarvestSeconds >= beforeScreen.nextHarvestSeconds + 30));
    if (timerRestarted) {
        return {
            state: 'verified',
            how: 'screen_timer',
            claimed: null,
            balance: afterScreen.balance ?? afterRpc?.balanceMoon ?? null,
            nextClaimAtMs: fallbackNextAt,
        };
    }

    const fillDropped =
        beforeScreen?.fillPercent != null &&
        beforeScreen.fillPercent >= 90 &&
        afterScreen?.fillPercent != null &&
        afterScreen.fillPercent < 25;
    if (fillDropped) {
        return {
            state: 'verified',
            how: 'screen_fill',
            claimed: null,
            balance: afterScreen.balance ?? afterRpc?.balanceMoon ?? null,
            nextClaimAtMs: fallbackNextAt,
        };
    }

    if (rpcVerdict?.state === 'unchanged') {
        return {
            state: 'failed',
            reason: 'on-chain harvest state did not advance after claiming',
            balance: afterRpc.balanceMoon,
            nextClaimAtMs: afterRpc.nextClaimAtMs,
        };
    }

    if (!afterScreen || !afterScreen.readable) {
        return {
            state: 'unknown',
            reason: 'the Harvest Moon screen could not be read after claiming',
            balance: afterRpc?.balanceMoon ?? null,
        };
    }

    if (afterScreen.ready) {
        return {
            state: 'failed',
            reason: 'the Harvest button is still active after claiming',
            balance: afterScreen.balance,
        };
    }

    if (beforeScreen?.readable && afterScreen.nextHarvestSeconds != null) {
        return {
            state: 'failed',
            reason: 'nothing changed on the Harvest Moon screen after claiming',
            balance: afterScreen.balance,
        };
    }

    return {
        state: 'unknown',
        reason: 'not enough on the Harvest Moon screen to verify',
        balance: afterScreen.balance,
    };
}
