import { db, EndpointError } from 'sdk';
import { and, eq } from 'sdk/db';
import * as schema from '../schema.js';
import { syncAccountRecord } from '../lib/nearClient.js';
import { requestWorkerClaim, resolveWorkerConfig } from '../lib/workerClient.js';

export default async function (input, ctx) {
    const user = ctx?.initData?.user;
    if (!user?.id) throw new EndpointError('Missing Telegram user context', { code: 'UNAUTHORIZED' });

    const id = input?.id ? Number(input.id) : null;
    const account = id
        ? await db.select().from(schema.accounts).where(and(eq(schema.accounts.id, id), eq(schema.accounts.userId, user.id))).get()
        : input?.accountId
            ? await db
                .select()
                .from(schema.accounts)
                .where(and(eq(schema.accounts.accountId, String(input.accountId).trim().toLowerCase()), eq(schema.accounts.userId, user.id)))
                .get()
            : null;

    if (!account) {
        throw new EndpointError('Account not found.', { code: 'NOT_FOUND' });
    }

    const settings = await db
        .select()
        .from(schema.userSettings)
        .where(eq(schema.userSettings.userId, user.id))
        .get();
    const workerCfg = resolveWorkerConfig(settings);

    if (!workerCfg.workerUrl) {
        throw new EndpointError(
            'No Playwright worker bridge configured. Configure Worker URL in Settings or tap Open Harvest Moon to claim manually.',
            { code: 'NO_WORKER' }
        );
    }

    let workerResponse;
    try {
        workerResponse = await requestWorkerClaim(workerCfg.workerUrl, workerCfg.workerSecret, {
            ownerId: String(user.id),
            accountId: account.accountId,
            name: account.name,
        });
    } catch (error) {
        throw new EndpointError(`Worker bridge request failed: ${error.message}`, {
            code: 'WORKER_ERROR',
            status: error.status || null,
        });
    }

    const synced = await syncAccountRecord(db, schema, account, settings?.rpcUrl, Date.now());
    return {
        triggered: true,
        workerResponse,
        account: synced,
    };
}
