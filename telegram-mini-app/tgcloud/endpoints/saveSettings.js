import { db, EndpointError } from 'sdk';
import { eq, sql } from 'sdk/db';
import * as schema from '../schema.js';
import { normalizeWorkerUrl } from '../lib/nearMath.js';
import { publicSettingsView, resolveWorkerConfig } from '../lib/workerClient.js';

export default async function (input, ctx) {
    const user = ctx?.initData?.user;
    if (!user?.id) throw new EndpointError('Missing Telegram user context', { code: 'UNAUTHORIZED' });

    const builtInActive = resolveWorkerConfig(null).isBuiltIn;

    let rpcUrl;
    let workerUrl = '';
    try {
        rpcUrl = normalizeWorkerUrl(input?.rpcUrl);
    } catch (error) {
        throw new EndpointError(`Custom NEAR RPC URL invalid: ${error.message}`, { code: 'INVALID_RPC_URL' });
    }
    if (!builtInActive) {
        try {
            workerUrl = normalizeWorkerUrl(input?.workerUrl);
        } catch (error) {
            throw new EndpointError(`Worker URL invalid: ${error.message}`, { code: 'INVALID_WORKER_URL' });
        }
    }

    const existing = await db
        .select()
        .from(schema.userSettings)
        .where(eq(schema.userSettings.userId, user.id))
        .get();

    let nextSecret = builtInActive ? '' : (existing?.workerSecret || '');
    if (!builtInActive) {
        if (input?.clearWorkerSecret === true) {
            nextSecret = '';
        } else if (typeof input?.workerSecret === 'string' && input.workerSecret.trim() !== '') {
            nextSecret = input.workerSecret.trim();
        }
    }

    const nextRow = {
        userId: user.id,
        rpcUrl: rpcUrl || null,
        workerUrl: workerUrl || null,
        workerSecret: nextSecret || null,
    };

    await db
        .insert(schema.userSettings)
        .values(nextRow)
        .onConflictDoUpdate({
            target: schema.userSettings.userId,
            set: {
                rpcUrl: nextRow.rpcUrl,
                workerUrl: nextRow.workerUrl,
                workerSecret: nextRow.workerSecret,
                updatedAt: sql`(unixepoch())`,
            },
        })
        .run();

    return {
        settings: publicSettingsView(nextRow),
    };
}
