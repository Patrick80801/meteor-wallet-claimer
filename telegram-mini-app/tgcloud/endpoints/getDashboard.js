import { db, EndpointError } from 'sdk';
import { asc, desc, eq } from 'sdk/db';
import * as schema from '../schema.js';
import { syncAccountRecord } from '../lib/nearClient.js';
import { publicSettingsView } from '../lib/workerClient.js';

export default async function (_input, ctx) {
    const user = ctx?.initData?.user;
    if (!user?.id) throw new EndpointError('Missing Telegram user context', { code: 'UNAUTHORIZED' });

    const nowMs = Date.now();
    const [rows, settings, initialClaims] = await Promise.all([
        db.select().from(schema.accounts).where(eq(schema.accounts.userId, user.id)).orderBy(asc(schema.accounts.id)).all(),
        db.select().from(schema.userSettings).where(eq(schema.userSettings.userId, user.id)).get(),
        db.select().from(schema.claims).where(eq(schema.claims.userId, user.id)).orderBy(desc(schema.claims.harvestedAtMs), desc(schema.claims.id)).limit(30).all(),
    ]);

    const settled = await Promise.allSettled(
        rows.map((row) => syncAccountRecord(db, schema, row, settings?.rpcUrl, nowMs))
    );

    const syncedAccounts = settled.map((res, idx) =>
        res.status === 'fulfilled'
            ? res.value
            : { ...rows[idx], status: null, error: res.reason?.message || 'RPC error', synced: false }
    );

    const anySynced = syncedAccounts.some((a) => a.synced);
    const claims = anySynced
        ? await db.select().from(schema.claims).where(eq(schema.claims.userId, user.id)).orderBy(desc(schema.claims.harvestedAtMs), desc(schema.claims.id)).limit(30).all()
        : initialClaims;

    return {
        user: { id: user.id, firstName: user.first_name || '', username: user.username || '' },
        serverNowMs: nowMs,
        accounts: syncedAccounts,
        claims,
        settings: publicSettingsView(settings),
    };
}
