import { table, integer, text, real, index, uniqueIndex, sql } from 'sdk/db';

export const accounts = table(
    'accounts',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        userId: integer('user_id').notNull(),
        name: text('name').notNull(),
        accountId: text('account_id').notNull(),
        lastBalanceMoon: real('last_balance_moon'),
        lastHarvestedAtMs: integer('last_harvested_at_ms'),
        lastVaultLevel: integer('last_vault_level'),
        lastRatePerHour: real('last_rate_per_hour'),
        lastNextClaimAtMs: integer('last_next_claim_at_ms'),
        lastCheckedAtMs: integer('last_checked_at_ms'),
        createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
    },
    (t) => ({
        userNearUidx: uniqueIndex('uidx_accounts_user_near').on(t.userId, t.accountId),
        userIdx: index('idx_accounts_user').on(t.userId),
    })
);

export const claims = table(
    'claims',
    {
        id: integer('id').primaryKey({ autoIncrement: true }),
        userId: integer('user_id').notNull(),
        accountId: text('account_id').notNull(),
        accountName: text('account_name').notNull(),
        claimedMoon: real('claimed_moon'),
        balanceMoon: real('balance_moon'),
        harvestedAtMs: integer('harvested_at_ms').notNull(),
        source: text('source').notNull().default('rpc_sync'),
        recordedAt: integer('recorded_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
    },
    (t) => ({
        dedupeUidx: uniqueIndex('uidx_claims_dedupe').on(t.userId, t.accountId, t.harvestedAtMs),
        userIdx: index('idx_claims_user').on(t.userId),
    })
);

export const userSettings = table('user_settings', {
    userId: integer('user_id').primaryKey(),
    rpcUrl: text('rpc_url'),
    workerUrl: text('worker_url'),
    workerSecret: text('worker_secret'),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});
