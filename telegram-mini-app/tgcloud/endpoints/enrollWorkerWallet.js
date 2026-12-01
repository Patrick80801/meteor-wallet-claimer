import { db, EndpointError } from 'sdk';
import { and, eq } from 'sdk/db';
import * as schema from '../schema.js';
import { isValidSecretCredential } from '../lib/nearMath.js';
import { enrollWorkerAccount, resolveWorkerConfig } from '../lib/workerClient.js';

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

    const secret = String(input?.secret || '').trim();
    if (!isValidSecretCredential(secret)) {
        throw new EndpointError('Enter a valid NEAR private key (ed25519:...) or 12/24-word secret phrase.', {
            code: 'INVALID_SECRET',
        });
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

    // Forward secret directly to the Playwright worker; never store it in Telegram Serverless SQLite.
    try {
        const workerResponse = await enrollWorkerAccount(workerCfg.workerUrl, workerCfg.workerSecret, {
            ownerId: String(user.id),
            name: account.name,
            accountId: account.accountId,
            secret,
        });
        return { enrolled: true, workerResponse };
    } catch (error) {
        throw new EndpointError(`Worker enrollment failed: ${error.message}`, {
            code: 'WORKER_ERROR',
            status: error.status || null,
        });
    }
}
