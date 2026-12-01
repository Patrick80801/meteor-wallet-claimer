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

    const existing = await db
        .select()
        .from(schema.accounts)
        .where(and(eq(schema.accounts.id, id), eq(schema.accounts.userId, user.id)))
        .get();
    if (!existing) {
        throw new EndpointError('Account not found.', { code: 'NOT_FOUND' });
    }

    // Best-effort cascade wipe of the wallet's encrypted key and Chromium session from the auto-claimer worker.
    let workerCleaned = false;
    try {
        const settings = await db
            .select()
            .from(schema.userSettings)
            .where(eq(schema.userSettings.userId, user.id))
            .get();
        const workerCfg = resolveWorkerConfig(settings);
        if (workerCfg.workerUrl) {
            await unenrollWorkerAccount(workerCfg.workerUrl, workerCfg.workerSecret, {
                ownerId: String(user.id),
                accountId: existing.accountId,
                name: existing.name,
            });
            workerCleaned = true;
        }
    } catch {
        // Ignore if not enrolled on worker or worker temporarily unreachable
    }

    await db
        .delete(schema.accounts)
        .where(and(eq(schema.accounts.id, id), eq(schema.accounts.userId, user.id)))
        .run();

    return { removed: true, id, workerCleaned };
}
