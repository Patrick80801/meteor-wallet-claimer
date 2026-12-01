import { api, BotApiError, db } from 'sdk';
import { asc, eq } from 'sdk/db';
import * as schema from '../schema.js';
import { syncAccountRecord } from '../lib/nearClient.js';
import { METEOR_HARVEST_URL, buildStatusMessage } from '../lib/nearMath.js';

export default async function (callbackQuery) {
    const userId = callbackQuery?.from?.id;
    const chatId = callbackQuery?.message?.chat?.id;
    const messageId = callbackQuery?.message?.message_id;
    const data = callbackQuery?.data || '';

    if (!userId || !chatId) return;

    if (data === 'help_add') {
        await api.answerCallbackQuery({ callback_query_id: callbackQuery.id });
        await api.sendMessage({
            chat_id: chatId,
            text:
                '➕ <b>Adding Accounts</b>\n\n' +
                'Open the Mini App to add/manage accounts visually, or run:\n' +
                '<code>/add yourname.near Main</code>',
            parse_mode: 'HTML',
        });
        return;
    }

    if (data === 'refresh_status') {
        const [rows, settings] = await Promise.all([
            db.select().from(schema.accounts).where(eq(schema.accounts.userId, userId)).orderBy(asc(schema.accounts.id)).all(),
            db.select().from(schema.userSettings).where(eq(schema.userSettings.userId, userId)).get(),
        ]);

        const nowMs = Date.now();
        const settled = await Promise.allSettled(
            rows.map((row) => syncAccountRecord(db, schema, row, settings?.rpcUrl, nowMs))
        );
        const items = settled.map((res, idx) =>
            res.status === 'fulfilled'
                ? res.value
                : { ...rows[idx], status: null, error: res.reason?.message || 'RPC error' }
        );

        const text = buildStatusMessage(items, nowMs);
        const replyMarkup = {
            inline_keyboard: [
                [{ text: '🔄 Refresh', callback_data: 'refresh_status' }],
                [{ text: '🚀 Open Meteor Wallet', url: METEOR_HARVEST_URL }],
            ],
        };

        await api.answerCallbackQuery({ callback_query_id: callbackQuery.id, text: 'Synced from NEAR RPC' });

        if (messageId) {
            try {
                await api.editMessageText({
                    chat_id: chatId,
                    message_id: messageId,
                    text,
                    parse_mode: 'HTML',
                    reply_markup: replyMarkup,
                });
                return;
            } catch (error) {
                if (error instanceof BotApiError && error.code === 400 && /not modified/i.test(error.description || '')) {
                    return;
                }
            }
        }

        await api.sendMessage({
            chat_id: chatId,
            text,
            parse_mode: 'HTML',
            reply_markup: replyMarkup,
        });
    }
}
