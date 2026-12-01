import { api, db } from 'sdk';
import { and, asc, eq } from 'sdk/db';
import * as schema from '../schema.js';
import { fetchVaultStatus, syncAccountRecord } from '../lib/nearClient.js';
import { resolveWorkerConfig, unenrollWorkerAccount } from '../lib/workerClient.js';
import {
    MAX_TRACKED_ACCOUNTS,
    METEOR_HARVEST_URL,
    buildStatusMessage,
    escapeHtml,
    isValidNearAccountId,
    looksLikeExposedSecret,
    normalizeNearAccountId,
} from '../lib/nearMath.js';

const START_KEYBOARD = {
    inline_keyboard: [
        [{ text: '📊 Live Status', callback_data: 'refresh_status' }],
        [{ text: '🚀 Open Meteor Wallet', url: METEOR_HARVEST_URL }],
        [{ text: '➕ How to Add Wallets', callback_data: 'help_add' }],
    ],
};

async function sendStatus(chatId, userId) {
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

    await api.sendMessage({
        chat_id: chatId,
        text: buildStatusMessage(items, nowMs),
        parse_mode: 'HTML',
        reply_markup: {
            inline_keyboard: [
                [{ text: '🔄 Refresh', callback_data: 'refresh_status' }],
                [{ text: '🚀 Open Meteor Wallet', url: METEOR_HARVEST_URL }],
            ],
        },
    });
}

export default async function (message) {
    if (message?.chat?.type !== 'private' || !message?.from?.id) return;

    const chatId = message.chat.id;
    const userId = message.from.id;
    const text = String(message.text || '').trim();
    if (!text) return;

    // Immediately erase accidentally pasted private keys or recovery phrases from Telegram chat history.
    if (looksLikeExposedSecret(text)) {
        if (message.message_id && typeof api.deleteMessage === 'function') {
            await api.deleteMessage({ chat_id: chatId, message_id: message.message_id }).catch(() => {});
        }
        await api.sendMessage({
            chat_id: chatId,
            text:
                '🛡 <b>Security Alert — Message Deleted</b>\n\n' +
                'Never paste private keys or recovery phrases into Telegram chat.\n' +
                'Use the encrypted <b>Enable 24/7</b> sheet inside the Mini App instead.',
            parse_mode: 'HTML',
        });
        return;
    }

    const [cmdRaw, ...rest] = text.split(/\s+/);
    const cmd = cmdRaw.toLowerCase().split('@')[0];

    if (cmd === '/start' || cmd === '/help') {
        await api.sendMessage({
            chat_id: chatId,
            text:
                '☄️ <b>Meteor Wallet Harvest Moon Serverless Mini App</b>\n\n' +
                'Track your <code>$MOON</code> vaults live on NEAR mainnet, view claim history, and optionally link your self-hosted Playwright auto-claimer.\n\n' +
                '<b>Commands:</b>\n' +
                '• <code>/status</code> — Check live vault progress\n' +
                '• <code>/add yourname.near [Label]</code> — Track a NEAR account\n' +
                '• <code>/remove yourname.near</code> — Remove a tracked account',
            parse_mode: 'HTML',
            reply_markup: START_KEYBOARD,
        });
        return;
    }

    if (cmd === '/status') {
        await sendStatus(chatId, userId);
        return;
    }

    if (cmd === '/add') {
        const accountId = normalizeNearAccountId(rest[0]);
        if (!isValidNearAccountId(accountId)) {
            await api.sendMessage({
                chat_id: chatId,
                text: '⚠️ Usage: <code>/add yourname.near [Label]</code>',
                parse_mode: 'HTML',
            });
            return;
        }
        const label = rest.slice(1).join(' ').trim() || accountId;
        if (label.length > 48) {
            await api.sendMessage({ chat_id: chatId, text: '⚠️ Label must be at most 48 characters.' });
            return;
        }

        const existingList = await db
            .select()
            .from(schema.accounts)
            .where(eq(schema.accounts.userId, userId))
            .all();
        if (existingList.some((a) => a.accountId === accountId)) {
            await api.sendMessage({
                chat_id: chatId,
                text: `ℹ️ <code>${escapeHtml(accountId)}</code> is already in your list.`,
                parse_mode: 'HTML',
            });
            return;
        }
        if (existingList.length >= MAX_TRACKED_ACCOUNTS) {
            await api.sendMessage({
                chat_id: chatId,
                text: `⚠️ You can track up to ${MAX_TRACKED_ACCOUNTS} NEAR accounts.`,
            });
            return;
        }

        const settings = await db.select().from(schema.userSettings).where(eq(schema.userSettings.userId, userId)).get();
        const nowMs = Date.now();
        const status = await fetchVaultStatus(accountId, { rpcUrl: settings?.rpcUrl, nowMs }).catch(() => null);

        await db
            .insert(schema.accounts)
            .values({
                userId,
                name: label,
                accountId,
                lastBalanceMoon: status?.initialized ? status.balanceMoon : null,
                lastHarvestedAtMs: status?.initialized ? status.lastHarvestedAtMs : null,
                lastVaultLevel: status?.initialized ? status.vaultLevel : null,
                lastRatePerHour: status?.initialized ? status.productionPerHourMoon : null,
                lastNextClaimAtMs: status?.initialized ? status.nextClaimAtMs : null,
                lastCheckedAtMs: nowMs,
            })
            .run();

        await api.sendMessage({
            chat_id: chatId,
            text: `✅ Added <b>${escapeHtml(label)}</b> (<code>${escapeHtml(accountId)}</code>). Use /status or open the Mini App!`,
            parse_mode: 'HTML',
        });
        return;
    }

    if (cmd === '/remove') {
        const accountId = normalizeNearAccountId(rest[0]);
        if (!accountId) {
            await api.sendMessage({
                chat_id: chatId,
                text: '⚠️ Usage: <code>/remove yourname.near</code>',
                parse_mode: 'HTML',
            });
            return;
        }
        const existing = await db
            .select()
            .from(schema.accounts)
            .where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.accountId, accountId)))
            .get();
        if (!existing) {
            await api.sendMessage({
                chat_id: chatId,
                text: `❌ <code>${escapeHtml(accountId)}</code> was not found in your list.`,
                parse_mode: 'HTML',
            });
            return;
        }
        try {
            const settings = await db.select().from(schema.userSettings).where(eq(schema.userSettings.userId, userId)).get();
            const workerCfg = resolveWorkerConfig(settings);
            if (workerCfg.workerUrl) {
                await unenrollWorkerAccount(workerCfg.workerUrl, workerCfg.workerSecret, {
                    ownerId: String(userId),
                    accountId: existing.accountId,
                    name: existing.name,
                });
            }
        } catch {
            // Ignore if not enrolled on worker
        }
        await db
            .delete(schema.accounts)
            .where(and(eq(schema.accounts.id, existing.id), eq(schema.accounts.userId, userId)))
            .run();
        await api.sendMessage({
            chat_id: chatId,
            text: `🗑 Removed <code>${escapeHtml(accountId)}</code>.`,
            parse_mode: 'HTML',
        });
    }
}
