import { db, EndpointError } from 'sdk';
import { eq } from 'sdk/db';
import * as schema from '../schema.js';
import { listWorkerAccounts, resolveWorkerConfig } from '../lib/workerClient.js';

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
        return { connected: false, accounts: [], limit: workerCfg.maxWalletsPerUser, isBuiltIn: workerCfg.isBuiltIn };
    }

    try {
        const res = await listWorkerAccounts(workerCfg.workerUrl, workerCfg.workerSecret, user.id);
        return {
            connected: true,
            accounts: res.accounts || [],
            limit: res.limit ?? workerCfg.maxWalletsPerUser,
            isBuiltIn: workerCfg.isBuiltIn,
        };
    } catch (error) {
        return {
            connected: false,
            error: error.message,
            accounts: [],
            limit: workerCfg.maxWalletsPerUser,
            isBuiltIn: workerCfg.isBuiltIn,
        };
    }
}
