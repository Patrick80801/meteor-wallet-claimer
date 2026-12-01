import { db, EndpointError } from 'sdk';
import { and, eq } from 'sdk/db';
import * as schema from '../schema.js';
import { resolveWorkerConfig, unenrollWorkerAccount } from '../lib/workerClient.js';

export default async function (input, ctx) {
    const user = ctx?.initData?.user;
    if (!user?.id) throw new EndpointError('Missing Telegram user context', { code: 'UNAUTHORIZED' });

    const id = Number(input?.id);
    if (!Number.isInteger(id) || id <= 0) {
        throw new EndpointError('Invalid account ID.', { code: 'INVALID_ID' });
    }

    const account = await db
        .select()
        .from(schema.accounts)
        .where(and(eq(schema.accounts.id, id), eq(schema.accounts.userId, user.id)))
        .get();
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
        throw new EndpointError('Auto-claimer worker is not configured.', { code: 'NO_WORKER' });
    }

    try {
        await unenrollWorkerAccount(workerCfg.workerUrl, workerCfg.workerSecret, {
            ownerId: String(user.id),
            accountId: account.accountId,
            name: account.name,
        });
        return { removed: true };
    } catch (error) {
        throw new EndpointError(`Could not disable auto-claim on worker: ${error.message}`, {
            code: 'WORKER_ERROR',
            status: error.status || null,
        });
    }
}
