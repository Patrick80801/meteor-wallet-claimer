import { db, EndpointError } from 'sdk';
import { and, eq } from 'sdk/db';
import * as schema from '../schema.js';
import { fetchVaultStatus } from '../lib/nearClient.js';
import { MAX_TRACKED_ACCOUNTS, isValidNearAccountId, normalizeNearAccountId } from '../lib/nearMath.js';

export default async function (input, ctx) {
    const user = ctx?.initData?.user;
    if (!user?.id) throw new EndpointError('Missing Telegram user context', { code: 'UNAUTHORIZED' });

    const accountId = normalizeNearAccountId(input?.accountId);
    if (!isValidNearAccountId(accountId)) {
        throw new EndpointError('Enter a valid NEAR account ID (e.g. alice.near, bob.tg, or 64-char hex).', {
            code: 'INVALID_ACCOUNT_ID',
        });
    }

    const rawName = String(input?.name || accountId).trim();
    if (!rawName || rawName.length > 48) {
        throw new EndpointError('Label must be between 1 and 48 characters.', { code: 'INVALID_NAME' });
    }

    const existingList = await db
        .select()
        .from(schema.accounts)
        .where(eq(schema.accounts.userId, user.id))
        .all();
    if (existingList.some((a) => a.accountId === accountId)) {
        throw new EndpointError('This NEAR account is already added.', { code: 'DUPLICATE_ACCOUNT' });
    }
    if (existingList.length >= MAX_TRACKED_ACCOUNTS) {
        throw new EndpointError(`You can track up to ${MAX_TRACKED_ACCOUNTS} NEAR wallets per account.`, {
            code: 'ACCOUNT_LIMIT',
        });
    }

    const settings = await db
        .select()
        .from(schema.userSettings)
        .where(eq(schema.userSettings.userId, user.id))
        .get();

    const nowMs = Date.now();
    let status = null;
    try {
        status = await fetchVaultStatus(accountId, { rpcUrl: settings?.rpcUrl, nowMs });
    } catch {
        status = null;
    }

    const values = {
        userId: user.id,
        name: rawName,
        accountId,
        lastBalanceMoon: status?.initialized ? status.balanceMoon : null,
        lastHarvestedAtMs: status?.initialized ? status.lastHarvestedAtMs : null,
        lastVaultLevel: status?.initialized ? status.vaultLevel : null,
        lastRatePerHour: status?.initialized ? status.productionPerHourMoon : null,
        lastNextClaimAtMs: status?.initialized ? status.nextClaimAtMs : null,
        lastCheckedAtMs: nowMs,
    };

    const inserted = await db.insert(schema.accounts).values(values).returning().run();
    const row = Array.isArray(inserted)
        ? inserted[0]
        : await db
            .select()
            .from(schema.accounts)
            .where(and(eq(schema.accounts.userId, user.id), eq(schema.accounts.accountId, accountId)))
            .get();

    return { account: { ...row, status, synced: Boolean(status) }, status };
}
