import { db, EndpointError } from 'sdk';
import { and, eq } from 'sdk/db';
import * as schema from '../schema.js';

export default async function (input, ctx) {
    const user = ctx?.initData?.user;
    if (!user?.id) throw new EndpointError('Missing Telegram user context', { code: 'UNAUTHORIZED' });

    const id = Number(input?.id);
    if (!Number.isInteger(id) || id <= 0) {
        throw new EndpointError('Invalid account ID.', { code: 'INVALID_ID' });
    }

    const name = String(input?.name || '').trim();
    if (!name || name.length > 48) {
        throw new EndpointError('Label must be between 1 and 48 characters.', { code: 'INVALID_NAME' });
    }

    const existing = await db
        .select()
        .from(schema.accounts)
        .where(and(eq(schema.accounts.id, id), eq(schema.accounts.userId, user.id)))
        .get();
    if (!existing) {
        throw new EndpointError('Account not found.', { code: 'NOT_FOUND' });
    }

    await db
        .update(schema.accounts)
        .set({ name })
        .where(and(eq(schema.accounts.id, id), eq(schema.accounts.userId, user.id)))
        .run();

    return { account: { ...existing, name } };
}
