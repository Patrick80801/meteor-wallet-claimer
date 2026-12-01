import { db, EndpointError } from 'sdk';
import { eq } from 'sdk/db';
import * as schema from '../schema.js';
import { pingWorker, resolveWorkerConfig } from '../lib/workerClient.js';

export default async function (_input, ctx) {
    const user = ctx?.initData?.user;
    if (!user?.id) throw new EndpointError('Missing Telegram user context', { code: 'UNAUTHORIZED' });

    const settings = await db
        .select()
        .from(schema.userSettings)
        .where(eq(schema.userSettings.userId, user.id))
        .get();
    const workerCfg = resolveWorkerConfig(settings);

    if (!workerCfg.workerUrl) {
        throw new EndpointError('Worker URL is not configured.', { code: 'NO_WORKER' });
    }

    try {
        const worker = await pingWorker(workerCfg.workerUrl, workerCfg.workerSecret, user.id);
        return { ok: true, worker, isBuiltIn: workerCfg.isBuiltIn };
    } catch (error) {
        throw new EndpointError(`Worker connection failed: ${error.message}`, { code: 'WORKER_UNREACHABLE' });
    }
}
