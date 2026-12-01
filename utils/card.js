// Daily Telegram status card: one message per chat per UTC day, updated in place after each claim.

export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const amount = (n) => (Math.round(n * 10000) / 10000).toLocaleString('en-US', { maximumFractionDigits: 4 });
const clock = (ms) => new Date(ms).toISOString().slice(11, 16);
const dayLabel = (ms) =>
    new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

function gainText(items) {
    const amounts = items.map((c) => c.claimed).filter(Number.isFinite);
    if (!items.length) return 'no claims yet';
    const total = amounts.reduce((sum, value) => sum + value, 0);
    const unknown = items.length - amounts.length;
    const claims = `${items.length} claim${items.length === 1 ? '' : 's'}`;
    if (!amounts.length) return claims;
    return `${claims} · +${amount(total)} MOON${unknown ? ` (+${unknown} not measured)` : ''}`;
}

// accounts: [{ name, accountId?, addedBy }]   claims: [{ at, account, chatId, state, claimed, balance }]
export function buildCard({ chatId, accounts, claims, nextClaimOf, now = Date.now(), header }) {
    const day = dayOf(now);
    const mine = accounts.filter((a) => a.addedBy === chatId);
    const today = claims.filter((c) => c.chatId === chatId && dayOf(c.at) === day);
    const gained = today
        .map((c) => c.claimed)
        .filter(Number.isFinite)
        .reduce((sum, value) => sum + value, 0);

    const lines = mine.map((account) => {
        const items = today.filter((c) => c.account === account.name);
        const last = claims.filter((c) => c.account === account.name && Number.isFinite(c.balance)).at(-1);
        const next = nextClaimOf(account.name);
        const when = next && new Date(next).getTime() > now ? `next ${clock(new Date(next).getTime())}` : 'due now';
        const unchecked = items.filter((c) => c.state !== 'verified').length;
        const details = [
            account.accountId ? esc(account.accountId) : null,
            last ? `balance ${amount(last.balance)}` : null,
            when,
            unchecked ? `${unchecked} not double-checked` : null,
        ]
            .filter(Boolean)
            .join(' · ');
        return `<b>${esc(account.name)}</b> · ${gainText(items)}\n      ${details}`;
    });

    const top = header || `☄️ <b>Meteor Moon</b> · ${dayLabel(now)}`;
    const summary =
        `<b>${today.length}</b> claim${today.length === 1 ? '' : 's'} today` +
        (gained ? ` · <b>+${amount(gained)} MOON</b>` : '');
    return `${top}\n${summary}\n\n${lines.join('\n') || 'No accounts yet.'}\n\n<i>Updated ${clock(now)} UTC. Verified via NEAR RPC &amp; Harvest Moon UI.</i>`;
}
