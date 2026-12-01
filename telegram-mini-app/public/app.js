/* ==========================================================================
   Harvest Moon · Telegram Mini App (Eclipse design)
   Data: Telegram.WebApp.Serverless.call(<endpoint>) — contracts unchanged.
   Rendering: cheap signatures → dirty parts → one flush per frame. Wallet
   cards are keyed nodes patched in place; live counters touch text only.
   ========================================================================== */

const METEOR_HARVEST_URL = 'https://wallet.meteorwallet.app/wallet/harvest_moon/harvest';
const DIAL_ARC_C = 678.584;  // 2π · 108
const DIAL_TICK_C = 779.115; // 2π · 124
const tg = window.Telegram?.WebApp || null;
const REDUCED_MOTION = (() => {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
})();
const RPC_LABELS = {
    'https://free.rpc.fastnear.com': 'FastNEAR',
    'https://rpc.mainnet.near.org': 'Official NEAR',
    'https://near.lava.build': 'Lava Network',
};
const SOURCE_LABELS = { rpc_sync: 'On-chain' };

const state = {
    accounts: [],
    claims: [],
    settings: { rpcUrl: '', workerUrl: '', hasWorkerSecret: false, maxWalletsPerUser: 3 },
    workerAccounts: [],
    workerConnected: false,
    clockOffsetMs: 0,
    loading: false,
    loadedOnce: false,
    preview: false,
    tab: 'wallets',
    modalResolve: null,
    secretVisible: false,
    menuAccountId: null,
    claimingIds: new Set(),
    knownClaimIds: null,
    scrollByTab: {},
};

/* ───────────── Helpers ───────────── */

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const nowMs = () => Date.now() + state.clockOffsetMs;
const ico = (id, cls = '') => `<svg class="ico${cls ? ` ${cls}` : ''}" aria-hidden="true"><use href="#${id}"/></svg>`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function escapeHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }
function setHTML(el, html) { if (el && el.__html !== html) { el.__html = html; el.innerHTML = html; } }
function setClass(el, cls, on) { if (el && el.classList.contains(cls) !== Boolean(on)) el.classList.toggle(cls, Boolean(on)); }
function setAttr(el, name, val) { if (el && el.getAttribute(name) !== val) el.setAttribute(name, val); }
function setStyle(el, prop, val) {
    if (!el) return;
    const cache = el.__st || (el.__st = {});
    if (cache[prop] !== val) { cache[prop] = val; el.style.setProperty(prop, val); }
}
function setSwitch(el, on) { if (!el) return; setClass(el, 'is-on', on); setAttr(el, 'aria-checked', String(Boolean(on))); }
function setSeg(seg, activeIndex) {
    if (!seg) return;
    const opts = seg.querySelectorAll('.seg-opt');
    setStyle(seg, '--n', String(opts.length));
    if (activeIndex >= 0) setStyle(seg, '--i', String(activeIndex));
    setClass(seg, 'no-pick', activeIndex < 0);
    opts.forEach((o, i) => { setClass(o, 'active', i === activeIndex); setAttr(o, 'aria-checked', String(i === activeIndex)); });
}
function hashHue(s) {
    let h = 2166136261;
    const str = String(s || '');
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0) % 360;
}
function planetHtml(name, seed, cls = '') {
    const initial = Array.from(String(name || seed || '?').trim())[0] || '?';
    return `<span class="planet ${cls}" style="--h:${hashHue(seed)}"><span class="planet-initial">${escapeHtml(initial.toUpperCase())}</span></span>`;
}

function formatAmount(n, digits = 2) {
    if (!Number.isFinite(n)) return '0';
    const f = 10 ** digits;
    return (Math.round(n * f) / f).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits });
}
function formatAmountFixed(n, digits = 6) {
    if (!Number.isFinite(n)) return `0.${'0'.repeat(digits)}`;
    const rounded = Number(n.toFixed(digits));
    const whole = Math.trunc(rounded);
    return `${whole.toLocaleString('en-US')}${Math.abs(rounded - whole).toFixed(digits).slice(1)}`;
}
function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return 'Ready';
    const s = Math.ceil(ms / 1000);
    if (s < 60) return `${s}s`;
    const totalMin = Math.floor(s / 60);
    if (totalMin < 60) return `${totalMin}m ${String(s % 60).padStart(2, '0')}s`;
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h < 24) return m ? `${h}h ${m}m` : `${h}h`;
    return `${Math.floor(h / 24)}d ${h % 24}h`;
}
function formatClock(ms) { return ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''; }
function dayKey(ms) { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; }
function dayLabel(ms, now) {
    const today = new Date(now); today.setHours(0, 0, 0, 0);
    const d = new Date(ms); d.setHours(0, 0, 0, 0);
    const diff = Math.round((today - d) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

/* ───────────── Telegram bridge ───────────── */

const haptic = {
    tap() { try { tg?.HapticFeedback?.impactOccurred?.('light'); } catch { /* outside Telegram */ } },
    press() { try { tg?.HapticFeedback?.impactOccurred?.('medium'); } catch { /* ignore */ } },
    select() { try { tg?.HapticFeedback?.selectionChanged?.(); } catch { /* ignore */ } },
    ok() { try { tg?.HapticFeedback?.notificationOccurred?.('success'); } catch { /* ignore */ } },
    err() { try { tg?.HapticFeedback?.notificationOccurred?.('error'); } catch { /* ignore */ } },
};

function callEndpoint(name, input = {}) {
    return new Promise((resolve, reject) => {
        const api = tg?.Serverless;
        if (!api || typeof api.call !== 'function') {
            reject(new Error('Telegram Serverless SDK is only available inside Telegram Mini Apps.'));
            return;
        }
        api.call(name, input, (err, data) => {
            if (err) {
                const error = new Error(err.message || err.type || 'Endpoint call failed');
                error.type = err.type;
                error.parameters = err.parameters;
                reject(error);
                return;
            }
            resolve(data);
        });
    });
}

function syncSafeAreas() {
    const root = document.documentElement.style;
    const safe = tg?.safeAreaInset || {};
    const content = tg?.contentSafeAreaInset || {};
    let top = Number(safe.top || 0) + Number(content.top || 0);
    const bottom = Number(safe.bottom || 0) + Number(content.bottom || 0);
    const left = Number(safe.left || 0) + Number(content.left || 0);
    const right = Number(safe.right || 0) + Number(content.right || 0);
    // Fallback clearance under Telegram's fullscreen controls if a client fails to report insets.
    if (tg?.isFullscreen && top < 40) top = 84;
    root.setProperty('--app-safe-top', `${top}px`);
    root.setProperty('--app-safe-bottom', `${bottom}px`);
    root.setProperty('--app-safe-left', `${left}px`);
    root.setProperty('--app-safe-right', `${right}px`);
    renderFullscreen();
}

function syncBackButton() {
    const bb = tg?.BackButton;
    if (!bb) return;
    try {
        if (anySheetOpen() || state.tab !== 'wallets') bb.show();
        else bb.hide();
    } catch { /* older client */ }
}

function onTelegramBack() {
    if (closeTopSheet()) return;
    if (state.tab !== 'wallets') switchTab('wallets');
}

/* ───────────── Vault math ───────────── */

function liveMetrics(account, t) {
    const s = account.status;
    if (!s || !s.initialized) return null;
    const elapsed = Math.max(0, t - s.lastHarvestedAtMs);
    const capped = s.capacityMs > 0 ? Math.min(elapsed, s.capacityMs) : elapsed;
    const remaining = Math.max(0, s.nextClaimAtMs - t);
    return {
        isReady: remaining === 0,
        remainingMs: remaining,
        fillPercent: s.capacityMs > 0 ? Math.min(100, (capped / s.capacityMs) * 100) : 100,
        estInVault: s.productionPerHourMoon * (capped / 3600000),
        maxInVault: s.capacityMs > 0 ? s.productionPerHourMoon * (s.capacityMs / 3600000) : 0,
    };
}

function hasWorkerEnabled() {
    return Boolean(state.settings.workerConfigured || state.settings.workerBuiltIn || state.settings.workerUrl);
}

function isEnrolledOnWorker(acc) {
    if (!hasWorkerEnabled() || !state.workerConnected) return false;
    const idLower = acc.accountId?.toLowerCase();
    return state.workerAccounts.some((w) => (w.accountId && w.accountId.toLowerCase() === idLower) || w.name === acc.name);
}

function slotInfo() {
    const limit = Math.max(1, Number(state.settings.maxWalletsPerUser) || 3);
    const used = state.workerConnected ? state.workerAccounts.length : 0;
    return { limit, used, free: Math.max(0, limit - used) };
}

function computeSummary(t) {
    const out = { count: state.accounts.length, bal: 0, rate: 0, inVault: 0, ready: 0, readyEnrolled: 0, soonest: null };
    for (const acc of state.accounts) {
        const m = liveMetrics(acc, t);
        if (!m) continue;
        out.bal += acc.status.balanceMoon || 0;
        out.rate += acc.status.productionPerHourMoon || 0;
        out.inVault += m.estInVault || 0;
        if (m.isReady) {
            out.ready += 1;
            if (isEnrolledOnWorker(acc)) out.readyEnrolled += 1;
        }
        if (!out.soonest || m.remainingMs < out.soonest.m.remainingMs) out.soonest = { acc, m };
    }
    return out;
}

/* ───────────── Render scheduler ───────────── */

const dirty = new Set();
let frameQueued = false;
let frameFallback = null;

function invalidate(...parts) {
    for (const p of parts) dirty.add(p);
    if (!frameQueued) {
        frameQueued = true;
        requestAnimationFrame(flush);
        // Never let a state change wait on a throttled rAF while the page is visible.
        if (!document.hidden) frameFallback = setTimeout(flush, 250);
    }
}

function flush() {
    if (!frameQueued) return;
    frameQueued = false;
    clearTimeout(frameFallback);
    const t = nowMs();
    if (dirty.delete('chrome')) renderChrome(t);
    if (state.tab === 'wallets' && dirty.delete('wallets')) renderWallets(t);
    if (state.tab === 'history' && dirty.delete('history')) renderHistory(t);
    if (state.tab === 'settings' && dirty.delete('settings')) renderSettings();
}

function renderPanelNow(tab) {
    const t = nowMs();
    if (tab === 'wallets' && dirty.delete('wallets')) renderWallets(t);
    if (tab === 'history' && dirty.delete('history')) renderHistory(t);
    if (tab === 'settings' && dirty.delete('settings')) renderSettings();
}

/* ───────────── Toast ───────────── */

let toastTimer = null;
function showToast(msg, isError = false) {
    const el = $('toast');
    $('toast-icon').innerHTML = ico(isError ? 'i-alert' : 'i-check');
    $('toast-text').textContent = msg;
    setClass(el, 'is-error', isError);
    el.setAttribute('aria-hidden', 'false');
    el.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.classList.remove('is-visible'); el.setAttribute('aria-hidden', 'true'); }, isError ? 3800 : 2800);
}

async function copyText(text, btnEl = null) {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
        }
        haptic.tap();
        showToast(`Copied ${text}`);
        if (btnEl) {
            btnEl.classList.add('copied');
            setTimeout(() => btnEl.classList.remove('copied'), 1400);
        }
    } catch {
        showToast('Could not copy the address', true);
    }
}

function openMeteorWallet() {
    haptic.tap();
    if (tg?.openLink) tg.openLink(METEOR_HARVEST_URL);
    else window.open(METEOR_HARVEST_URL, '_blank', 'noopener');
}

/* ───────────── Chrome ───────────── */

function renderChrome(t = nowMs()) {
    const s = computeSummary(t);
    setClass(document.body, 'has-ready-vaults', s.ready > 0);
    setClass($('nav-ready-dot'), 'hidden', s.ready === 0);
}

/* ───────────── Hero ───────────── */

const dialState = { p: null, sweepTimer: null };
const balanceState = { str: null };

function setDial(pct) {
    const p = clamp(pct, 0, 100) / 100;
    const dial = $('hero-dial');
    const prev = dialState.p;
    if ((prev === null || Math.abs(p - prev) > 0.02) && !REDUCED_MOTION) {
        dial.classList.add('is-sweeping');
        clearTimeout(dialState.sweepTimer);
        dialState.sweepTimer = setTimeout(() => dial.classList.remove('is-sweeping'), 1250);
    }
    // Below ~0.7° the motion is invisible and would only cost frames.
    if (prev === null || Math.abs(p - prev) >= 0.002 || (p >= 1) !== (prev >= 1)) {
        setStyle($('hero-orb-fill'), 'stroke-dashoffset', `${(DIAL_ARC_C * (1 - p)).toFixed(2)}px`);
        setStyle($('tick-mask-arc'), 'stroke-dashoffset', `${(DIAL_TICK_C * (1 - p)).toFixed(2)}px`);
        setStyle($('dial-rail'), 'transform', `rotate(${(p * 360).toFixed(2)}deg)`);
        setStyle($('dial-rail'), 'opacity', p > 0.004 ? '1' : '0');
        setStyle($('dial-corona'), 'opacity', (0.22 + 0.62 * p).toFixed(2));
        dialState.p = p;
    }
}

function setBalance(bal) {
    const decimals = bal >= 100 ? 2 : (bal > 0 ? 4 : 2);
    const rounded = Number(bal.toFixed(decimals));
    const whole = Math.trunc(rounded).toLocaleString('en-US');
    const frac = Math.abs(rounded - Math.trunc(rounded)).toFixed(decimals).slice(1);
    const str = whole + frac;
    if (str === balanceState.str) return;
    const el = $('kpi-balance');
    const firstPaint = balanceState.str === null;
    setText($('kpi-balance-int'), whole);
    setText($('kpi-balance-dec'), frac);
    const len = whole.length + frac.length * 0.5;
    setClass(el, 'is-long', len > 7.5 && len <= 9.5);
    setClass(el, 'is-xlong', len > 9.5);
    if (!firstPaint && !REDUCED_MOTION) {
        el.animate?.([{ opacity: 0, transform: 'translateY(38%)' }, { opacity: 1, transform: 'none' }], { duration: 520, easing: 'cubic-bezier(.22,1,.36,1)' });
    }
    balanceState.str = str;
}

function renderHero(t, s) {
    const has = s.count > 0;
    setClass($('hero'), 'hidden', !has);
    setClass($('empty-state'), 'hidden', has || !state.loadedOnce && !state.preview);
    setClass($('wallets-head'), 'hidden', !has);
    if (!has) return;

    setBalance(s.bal);
    setText($('kpi-invault'), `+${formatAmountFixed(s.inVault, 6)}`);
    setText($('hero-orb-eyebrow'), s.ready > 0 ? 'Ready to harvest' : 'Balance');
    setDial(s.ready > 0 ? 100 : (s.soonest ? s.soonest.m.fillPercent : 0));

    let html;
    let ready = false;
    if (s.ready > 0) {
        ready = true;
        html = `${ico('i-sparkle')}<span><strong>${s.ready}</strong> ${s.ready === 1 ? 'vault is' : 'vaults are'} full</span>`;
    } else if (s.soonest) {
        html = `${ico('i-clock')}<span>${escapeHtml(s.soonest.acc.name)} fills at <strong>${escapeHtml(formatClock(t + s.soonest.m.remainingMs))}</strong></span>`;
    } else {
        html = `${ico('i-sync')}<span>${state.loading ? 'Syncing vaults with NEAR…' : 'No live vault data yet'}</span>`;
    }
    setHTML($('hero-caption'), html);
    setClass($('hero-caption'), 'is-ready', ready);

    setText($('kpi-rate'), formatAmount(s.rate, s.rate > 0 && s.rate < 0.1 ? 3 : 2));
    const nextChip = $('hero-next-chip');
    setClass(nextChip, 'is-ready', Boolean(s.soonest?.m.isReady));
    setText($('hero-next-countdown'), s.soonest ? (s.soonest.m.isReady ? 'Ready' : formatDuration(s.soonest.m.remainingMs)) : '—');

    if (hasWorkerEnabled()) {
        const slots = slotInfo();
        setText($('kpi-slots'), `${slots.used}/${slots.limit}`);
        setHTML($('hero-slot-pips'), Array.from({ length: slots.limit }, (_, i) => `<i class="${i < slots.used ? 'on' : ''}"></i>`).join(''));
    } else {
        setText($('kpi-slots'), 'Off');
        setHTML($('hero-slot-pips'), '');
    }

    const cta = $('hero-harvest-btn');
    setClass(cta, 'hidden', s.ready === 0);
    if (s.ready > 0) {
        setText($('hero-harvest-label'), s.readyEnrolled > 0
            ? `Auto-claim ${plural(s.readyEnrolled, 'ready vault')}`
            : `Open Harvest Moon · ${s.ready} ready`);
    }
}

function tickHeroStream() {
    if (!state.accounts.length) return;
    const t = nowMs();
    let inVault = 0;
    for (const acc of state.accounts) {
        const m = liveMetrics(acc, t);
        if (m) inVault += m.estInVault || 0;
    }
    setText($('kpi-invault'), `+${formatAmountFixed(inVault, 6)}`);
}

function celebrate() {
    if (REDUCED_MOTION) return;
    const host = $('dial-burst');
    const dial = $('hero-dial');
    if (!host || !dial || !host.animate) return;
    const n = 22;
    for (let i = 0; i < n; i++) {
        const sp = document.createElement('span');
        sp.className = 'spark';
        host.appendChild(sp);
        const ang = (i / n) * Math.PI * 2 + Math.random() * 0.4;
        const dist = 110 + Math.random() * 60;
        const x = Math.cos(ang) * dist;
        const y = Math.sin(ang) * dist;
        const sc = 0.5 + Math.random() * 0.9;
        const a = sp.animate([
            { transform: 'translate(0,0) scale(0.3)', opacity: 0 },
            { transform: `translate(${x * 0.25}px,${y * 0.25}px) scale(${sc})`, opacity: 1, offset: 0.18 },
            { transform: `translate(${x}px,${y}px) scale(${sc * 0.4})`, opacity: 0 },
        ], { duration: 1000 + Math.random() * 500, easing: 'cubic-bezier(.16,1,.3,1)' });
        a.onfinish = () => sp.remove();
    }
    dial.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.045)' }, { transform: 'scale(1)' }], { duration: 760, easing: 'cubic-bezier(.34,1.4,.64,1)' });
}

/* ───────────── Wallet cards (keyed) ───────────── */

const cardCache = new Map(); // id -> { el, sig, refs, lastP }
let cardsAnimateIn = true;

function resetWalletCards() {
    cardCache.clear();
    $('wallets-list').innerHTML = '';
}

function cardSig(acc) {
    const s = acc.status;
    return [
        acc.name, acc.accountId, acc.error || '', isEnrolledOnWorker(acc), hasWorkerEnabled(), state.claimingIds.has(acc.id),
        s ? [s.initialized, s.vaultLevel, s.productionPerHourMoon, s.capacityMs, s.balanceMoon].join(',') : 'none',
    ].join('|');
}

function getBadge(acc, m) {
    if (state.claimingIds.has(acc.id)) return { cls: 'badge-gold', html: '<span class="live-dot"></span>Claiming' };
    if (acc.error) return { cls: 'badge-rose', html: `${ico('i-alert')}RPC error` };
    if (!m) return { cls: 'badge-muted', html: 'Inactive' };
    if (m.isReady) return { cls: 'badge-aurora', html: `${ico('i-sparkle')}Ready` };
    if (isEnrolledOnWorker(acc)) return { cls: 'badge-accent', html: `${ico('i-bolt')}24/7` };
    return { cls: 'badge-muted', html: 'Mining' };
}

function buildCardHtml(acc) {
    const id = escapeHtml(String(acc.id));
    const s = acc.status;
    const enrolled = isEnrolledOnWorker(acc);
    const worker = hasWorkerEnabled();
    const claiming = state.claimingIds.has(acc.id);
    const live = Boolean(s && s.initialized);
    const maxVault = live && s.capacityMs > 0 ? s.productionPerHourMoon * (s.capacityMs / 3600000) : 0;
    const capDigits = maxVault < 1 ? 3 : 2;

    const gauge = live
        ? `<div class="w-gauge">
                <div class="w-row">
                    <span class="w-amt"><strong class="tnum" data-ref="amt">+0</strong> / ${escapeHtml(formatAmount(maxVault, capDigits))} MOON</span>
                    <span class="w-cd tnum" data-ref="cd"></span>
                </div>
                <div class="w-track">
                    <div class="w-clip"><div class="w-fill" data-ref="fill"></div></div>
                    <div class="w-rail" data-ref="rail"><span class="w-head"></span></div>
                </div>
                <div class="w-foot">
                    <span>Lv ${escapeHtml(String(s.vaultLevel || 1))} · ${escapeHtml(formatAmount(s.productionPerHourMoon || 0, (s.productionPerHourMoon || 0) < 0.1 ? 4 : 3))} MOON/hr</span>
                    <span class="bal tnum">${escapeHtml(formatAmount(s.balanceMoon || 0, 2))} MOON</span>
                </div>
           </div>`
        : `<div class="w-alert ${acc.error ? 'is-err' : ''}">${ico(acc.error ? 'i-alert' : 'i-clock')}<span>${escapeHtml(acc.error || 'Harvest Moon isn’t initialized for this wallet yet.')}</span></div>`;

    let primary;
    if (worker && enrolled) {
        primary = `<button class="btn btn-sm btn-ghost flex-1" type="button" data-action="auto-claim" data-id="${id}" data-ref="primary" ${claiming ? 'disabled' : ''}>${ico('i-bolt')}<span data-ref="primaryLabel">${claiming ? 'Claiming…' : 'Check now'}</span></button>`;
    } else if (worker) {
        primary = `<button class="btn btn-sm btn-primary flex-1" type="button" data-action="open-enroll" data-id="${id}">${ico('i-shield-check')}<span>Enable 24/7</span></button>`;
    } else {
        primary = `<button class="btn btn-sm btn-primary flex-1" type="button" data-action="open-meteor">${ico('i-external')}<span>Open Harvest Moon</span></button>`;
    }
    const meteorBtn = worker
        ? `<button class="btn btn-sm btn-ghost" type="button" data-action="open-meteor" aria-label="Open in Meteor">${ico('i-external')}<span>Meteor</span></button>`
        : '';

    return `
        <article class="wallet" data-id="${id}">
            <div class="w-top">
                ${planetHtml(acc.name, acc.accountId, [enrolled ? 'is-armed' : '', claiming ? 'is-busy' : ''].join(' '))}
                <div class="w-id">
                    <h3 class="w-name">${escapeHtml(acc.name)}</h3>
                    <button class="w-acct" type="button" data-action="copy-id" data-near-id="${escapeHtml(acc.accountId)}" aria-label="Copy ${escapeHtml(acc.accountId)}">
                        <span>${escapeHtml(acc.accountId)}</span>${ico('i-copy')}
                    </button>
                </div>
                <span class="badge badge-muted" data-ref="badge"></span>
            </div>
            ${gauge}
            <div class="w-actions">
                ${primary}
                ${meteorBtn}
                <button class="more-btn" type="button" data-action="menu" data-id="${id}" aria-label="More options for ${escapeHtml(acc.name)}">${ico('i-more')}</button>
            </div>
        </article>`;
}

function createCard(acc) {
    const tpl = document.createElement('template');
    tpl.innerHTML = buildCardHtml(acc).trim();
    const el = tpl.content.firstElementChild;
    const refs = {};
    el.querySelectorAll('[data-ref]').forEach((n) => { refs[n.dataset.ref] = n; });
    return { el, refs, sig: cardSig(acc) };
}

function updateCardLive(entry, acc, t, { geometry = true } = {}) {
    const m = liveMetrics(acc, t);
    const r = entry.refs;
    const badge = getBadge(acc, m);
    const cls = `badge ${badge.cls}`;
    if (r.badge.className !== cls) r.badge.className = cls;
    setHTML(r.badge, badge.html);
    setClass(entry.el, 'is-ready', Boolean(m?.isReady));
    if (r.primary) {
        const claiming = state.claimingIds.has(acc.id);
        const hot = Boolean(m?.isReady) && !claiming;
        setClass(r.primary, 'btn-aurora', hot);
        setClass(r.primary, 'btn-ghost', !hot);
        setText(r.primaryLabel, claiming ? 'Claiming…' : (hot ? 'Claim now' : 'Check now'));
    }
    if (!m || !r.fill) return;
    const capDigits = m.maxInVault < 1 ? 3 : 2;
    setText(r.amt, `+${formatAmount(m.estInVault, capDigits)}`);
    setText(r.cd, m.isReady ? 'Ready' : formatDuration(m.remainingMs));
    if (geometry) {
        // Only move the bar for visible changes; per-second sub-pixel nudges would animate forever.
        const p = clamp(m.fillPercent, 0, 100);
        if (entry.lastP === undefined || Math.abs(p - entry.lastP) >= 0.4 || (p >= 100) !== (entry.lastP >= 100)) {
            entry.lastP = p;
            setStyle(r.fill, 'transform', `scaleX(${(p / 100).toFixed(4)})`);
            setStyle(r.rail, 'transform', `translateX(${(p - 100).toFixed(3)}%)`);
        }
    }
}

function renderWallets(t = nowMs()) {
    const summary = computeSummary(t);
    renderHero(t, summary);
    const list = state.accounts;
    setText($('wallets-count'), String(list.length));
    if (hasWorkerEnabled() && list.length) {
        const slots = slotInfo();
        setText($('wallets-subtitle'), state.workerConnected ? `${slots.used}/${slots.limit} on 24/7` : '24/7 service offline');
    } else {
        setText($('wallets-subtitle'), list.length ? 'Live on-chain telemetry' : '');
    }

    const container = $('wallets-list');
    container.querySelectorAll('.skeleton').forEach((n) => n.remove());
    const seen = new Set();
    const fresh = [];
    let cursor = container.firstElementChild;
    list.forEach((acc, i) => {
        let entry = cardCache.get(acc.id);
        const sig = cardSig(acc);
        if (!entry || entry.sig !== sig) {
            const built = createCard(acc);
            if (entry) {
                if (cursor === entry.el) cursor = built.el;
                entry.el.replaceWith(built.el);
            } else {
                fresh.push({ entry: built, acc, i });
            }
            entry = built;
            cardCache.set(acc.id, entry);
        }
        seen.add(acc.id);
        if (entry.el !== cursor) container.insertBefore(entry.el, cursor);
        else cursor = cursor.nextElementSibling;
        if (!fresh.some((f) => f.entry === entry)) updateCardLive(entry, acc, t);
    });
    for (const [id, entry] of cardCache) {
        if (!seen.has(id)) { entry.el.remove(); cardCache.delete(id); }
    }

    if (fresh.length) {
        const animateIn = cardsAnimateIn && !REDUCED_MOTION;
        for (const f of fresh) {
            updateCardLive(f.entry, f.acc, t, { geometry: false });
            if (animateIn) {
                f.entry.el.classList.add('is-entering', 'is-intro');
                f.entry.el.style.animationDelay = `${Math.min(f.i, 8) * 55}ms`;
                f.entry.el.addEventListener('animationend', () => {
                    f.entry.el.classList.remove('is-entering');
                    f.entry.el.style.animationDelay = '';
                }, { once: true });
            }
        }
        requestAnimationFrame(() => requestAnimationFrame(() => {
            const t2 = nowMs();
            for (const f of fresh) {
                updateCardLive(f.entry, f.acc, t2);
                setTimeout(() => f.entry.el.classList.remove('is-intro'), 1300);
            }
        }));
    }
    if (list.length) cardsAnimateIn = false;
}

function renderLoadingSkeleton() {
    const container = $('wallets-list');
    if (container.querySelector('.skeleton') || cardCache.size) return;
    container.insertAdjacentHTML('beforeend', [0, 1].map(() => `
        <div class="wallet skeleton" aria-hidden="true">
            <div class="w-top">${planetHtml('', '·')}<div class="w-id"><div class="skel" style="height:12px;width:46%"></div><div class="skel is-short" style="margin-top:9px"></div></div></div>
            <div class="w-gauge"><div class="skel"></div><div class="skel is-short"></div></div>
        </div>`).join(''));
}

function tickWalletCards(t) {
    for (const acc of state.accounts) {
        const entry = cardCache.get(acc.id);
        if (entry) updateCardLive(entry, acc, t);
    }
    renderHero(t, computeSummary(t));
}

function setupLongPress() {
    const list = $('wallets-list');
    let timer = null;
    let start = null;
    let card = null;
    let fired = false;
    const cancel = () => { clearTimeout(timer); timer = null; card?.classList.remove('is-pressed'); card = null; };
    list.addEventListener('pointerdown', (e) => {
        const c = e.target.closest('.wallet');
        if (!c || c.classList.contains('skeleton') || e.target.closest('button')) return;
        fired = false;
        card = c;
        start = { x: e.clientX, y: e.clientY };
        c.classList.add('is-pressed');
        timer = setTimeout(() => {
            const acc = state.accounts.find((a) => String(a.id) === c.dataset.id);
            cancel();
            if (acc) { fired = true; haptic.press(); openWalletMenu(acc); }
        }, 460);
    });
    list.addEventListener('pointermove', (e) => {
        if (timer && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel();
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => list.addEventListener(ev, cancel));
    list.addEventListener('contextmenu', (e) => e.preventDefault());
    list.addEventListener('click', (e) => { if (fired) { e.stopPropagation(); fired = false; } }, true);
}

/* ───────────── Activity ───────────── */

function claimsByDay(claims, days, t) {
    const out = [];
    const start = new Date(t); start.setHours(0, 0, 0, 0);
    for (let i = days - 1; i >= 0; i--) {
        const d = new Date(start); d.setDate(d.getDate() - i);
        out.push({ key: dayKey(d.getTime()), date: d, total: 0, count: 0 });
    }
    const index = new Map(out.map((d) => [d.key, d]));
    for (const c of claims) {
        const slot = index.get(dayKey(c.harvestedAtMs));
        if (!slot) continue;
        slot.total += Number.isFinite(c.claimedMoon) ? c.claimedMoon : 0;
        slot.count += 1;
    }
    return out;
}

function buildActivityChart(claims, t) {
    const W = 320;
    const H = 128;
    const base = 100;
    const days = claimsByDay(claims, 7, t);
    if (days.some((d) => d.count > 0)) {
        const max = Math.max(0.0001, ...days.map((d) => d.total));
        const col = W / 7;
        const bw = Math.min(26, col * 0.56);
        const bars = days.map((d, i) => {
            const isToday = i === 6;
            const hgt = d.total > 0 ? Math.max(6, (d.total / max) * 72) : 3;
            const x = i * col + (col - bw) / 2;
            const y = base - hgt;
            const val = d.total > 0
                ? `<text x="${(x + bw / 2).toFixed(1)}" y="${(y - 6).toFixed(1)}" font-size="9.5" font-weight="700" fill="${isToday ? '#fff' : 'rgba(235,240,252,.7)'}" text-anchor="middle">${escapeHtml(formatAmount(d.total, d.total < 1 ? 2 : 1))}</text>`
                : '';
            return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${hgt.toFixed(1)}" rx="${Math.min(7, bw / 2).toFixed(1)}" fill="${d.total > 0 ? 'url(#gBarMoon)' : 'rgba(255,255,255,.08)'}" opacity="${isToday || d.total === 0 ? 1 : 0.62}" />${val}
                <text x="${(x + bw / 2).toFixed(1)}" y="${H - 8}" font-size="10" font-weight="700" fill="${isToday ? '#b9c5ff' : 'rgba(220,227,243,.34)'}" text-anchor="middle">${isToday ? 'Today' : escapeHtml(d.date.toLocaleDateString([], { weekday: 'narrow' }))}</text>`;
        }).join('');
        return { caption: 'Harvested · last 7 days', svg: `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line x1="0" y1="${base}" x2="${W}" y2="${base}" stroke="rgba(255,255,255,.08)" />${bars}</svg>` };
    }
    const rate = state.accounts.reduce((acc, a) => acc + (a.status?.initialized ? (a.status.productionPerHourMoon || 0) : 0), 0);
    if (rate <= 0) {
        return {
            caption: 'Projected · next 24 hours',
            svg: `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
                <path d="M8 ${base - 6} C 110 ${base - 14}, 200 ${base - 40}, ${W - 8} ${base - 70}" fill="none" stroke="rgba(255,255,255,.16)" stroke-width="2" stroke-dasharray="4 5" vector-effect="non-scaling-stroke" />
                <line x1="0" y1="${base}" x2="${W}" y2="${base}" stroke="rgba(255,255,255,.08)" />
                <text x="${W / 2}" y="${base - 36}" font-size="11" font-weight="600" fill="rgba(220,227,243,.4)" text-anchor="middle">Projection appears after the first sync</text></svg>`,
        };
    }
    const pts = [0, 6, 12, 18, 24].map((hr) => ({ x: 14 + (hr / 24) * (W - 28), y: base - (hr / 24) * 70, hr, val: rate * hr }));
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    const fill = `${line} L${pts[4].x.toFixed(1)} ${base} L${pts[0].x.toFixed(1)} ${base} Z`;
    const dots = pts.map((p) => `
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.4" fill="#0b0d15" stroke="#b9c5ff" stroke-width="2" />
        ${p.hr ? `<text x="${p.x.toFixed(1)}" y="${(p.y - 9).toFixed(1)}" font-size="9.5" font-weight="700" fill="rgba(235,240,252,.75)" text-anchor="middle">+${escapeHtml(formatAmount(p.val, p.val < 2 ? 2 : 1))}</text>` : ''}
        <text x="${p.x.toFixed(1)}" y="${H - 8}" font-size="10" font-weight="700" fill="rgba(220,227,243,.34)" text-anchor="middle">${p.hr}h</text>`).join('');
    return { caption: 'Projected · next 24 hours', svg: `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path d="${fill}" fill="url(#gAreaMoon)" /><path d="${line}" fill="none" stroke="#b9c5ff" stroke-width="2.2" stroke-linecap="round" /><line x1="0" y1="${base}" x2="${W}" y2="${base}" stroke="rgba(255,255,255,.08)" />${dots}</svg>` };
}

function renderHistory(t = nowMs()) {
    const claims = state.claims.slice().sort((a, b) => b.harvestedAtMs - a.harvestedAtMs);
    const total = claims.reduce((sum, c) => sum + (Number.isFinite(c.claimedMoon) ? c.claimedMoon : 0), 0);
    const daily = state.accounts.reduce((sum, a) => sum + (a.status?.initialized ? (a.status.productionPerHourMoon || 0) * 24 : 0), 0);
    setText($('act-daily-yield'), formatAmount(daily, daily > 0 && daily < 2 ? 2 : 1));
    setText($('act-total-claimed'), `${formatAmount(total, 2)} MOON`);
    setText($('history-count-pill'), plural(claims.length, 'harvest'));
    const chart = buildActivityChart(claims, t);
    setText($('activity-chart-caption'), chart.caption);
    setHTML($('activity-chart-svg'), chart.svg);

    const list = $('history-list');
    if (!claims.length) {
        setHTML(list, '<div class="empty-list"><strong>No harvests yet</strong>They appear here automatically whenever a vault’s on-chain harvest time advances.</div>');
        return;
    }
    const groups = [];
    let current = null;
    for (const c of claims) {
        const key = dayKey(c.harvestedAtMs);
        if (!current || current.key !== key) {
            current = { key, label: dayLabel(c.harvestedAtMs, t), total: 0, rows: [] };
            groups.push(current);
        }
        current.total += Number.isFinite(c.claimedMoon) ? c.claimedMoon : 0;
        current.rows.push(c);
    }
    setHTML(list, groups.map((g) => `
        <section class="day-group">
            <div class="day-label"><span>${escapeHtml(g.label)}</span><span class="tnum">+${escapeHtml(formatAmount(g.total, 3))} MOON</span></div>
            <div class="day-rows">
                ${g.rows.map((c) => {
                    const gain = Number.isFinite(c.claimedMoon) ? `+${formatAmount(c.claimedMoon, 4)}` : '✓';
                    const bal = Number.isFinite(c.balanceMoon) ? `<span>Bal ${escapeHtml(formatAmount(c.balanceMoon, 2))}</span>` : '';
                    return `
                    <div class="claim-row">
                        ${planetHtml(c.accountName, c.accountId, 'is-sm')}
                        <div class="claim-main">
                            <div class="claim-name">${escapeHtml(c.accountName)}</div>
                            <div class="claim-meta"><span class="tnum">${escapeHtml(formatClock(c.harvestedAtMs))}</span><span class="how-chip">${escapeHtml(SOURCE_LABELS[c.source] || 'Verified')}</span><span class="mono" style="overflow:hidden;text-overflow:ellipsis">${escapeHtml(c.accountId)}</span></div>
                        </div>
                        <div class="claim-gain tnum">${escapeHtml(gain)}<small>MOON</small>${bal}</div>
                    </div>`;
                }).join('')}
            </div>
        </section>`).join(''));
}

/* ───────────── Settings ───────────── */

function renderFullscreen() {
    const btn = $('toggle-fullscreen-btn');
    const desc = $('fullscreen-desc');
    if (!btn || !desc) return;
    if (!tg || typeof tg.requestFullscreen !== 'function') {
        btn.disabled = true;
        setSwitch(btn, false);
        setText(desc, 'Needs Telegram 8.0+ on mobile or desktop');
        return;
    }
    btn.disabled = false;
    setSwitch(btn, Boolean(tg.isFullscreen));
    setText(desc, tg.isFullscreen ? 'On · safe areas respected' : 'Edge-to-edge, with safe-area protection');
}

function syncRpcSeg() {
    const val = $('set-rpc-url').value.trim();
    const chips = Array.from(document.querySelectorAll('.seg-chip[data-rpc]'));
    setSeg($('rpc-seg'), chips.findIndex((c) => c.dataset.rpc === val));
    setText($('rpc-active-label'), RPC_LABELS[val] || (val ? val.replace(/^https?:\/\//, '').slice(0, 34) : 'Default public endpoint'));
}

function renderSlotBars(used, limit) {
    setHTML($('settings-slot-bars'), Array.from({ length: limit }, (_, i) => `<i class="${i < used ? 'on' : ''}"></i>`).join(''));
    setStyle($('settings-slot-bars'), 'grid-template-columns', `repeat(${limit}, 1fr)`);
}

function renderSettings() {
    const input = $('set-rpc-url');
    if (document.activeElement !== input) input.value = state.settings.rpcUrl || '';
    const isBuiltIn = Boolean(state.settings.workerBuiltIn);
    setClass($('builtin-worker-card'), 'hidden', !isBuiltIn);
    setClass($('custom-worker-card'), 'hidden', isBuiltIn);
    const slots = slotInfo();
    if (isBuiltIn) {
        const pill = $('builtin-status-pill');
        pill.className = `badge ${state.workerConnected ? 'badge-aurora' : 'badge-rose'}`;
        setHTML(pill, state.workerConnected ? `${ico('i-check')}Online` : `${ico('i-alert')}Offline`);
        setHTML($('builtin-slots-text'), `${slots.used}<small>/ ${slots.limit} active</small>`);
        renderSlotBars(slots.used, slots.limit);
    } else {
        if (document.activeElement !== $('set-worker-url')) $('set-worker-url').value = state.settings.workerUrl || '';
        $('set-worker-secret').value = '';
        $('clear-worker-secret').checked = false;
        setClass($('secret-badge'), 'hidden', !state.settings.hasWorkerSecret);
        setClass($('clear-secret-row'), 'hidden', !state.settings.hasWorkerSecret);
        const pill = $('bridge-status-pill');
        if (!state.settings.workerUrl) { pill.className = 'badge badge-muted'; setHTML(pill, 'Optional'); }
        else if (state.workerConnected) { pill.className = 'badge badge-aurora'; setHTML(pill, `${ico('i-check')}Online`); }
        else { pill.className = 'badge badge-gold'; setHTML(pill, 'Configured'); }
    }
    syncRpcSeg();
    renderFullscreen();
}

/* ───────────── Tabs ───────────── */

const TAB_ORDER = ['wallets', 'history', 'settings'];

function switchTab(tab) {
    const btn = document.querySelector(`.dock-btn[data-tab="${tab}"]`);
    if (!btn) return;
    if (tab === state.tab) { window.scrollTo({ top: 0, behavior: REDUCED_MOTION ? 'auto' : 'smooth' }); return; }
    const from = state.tab;
    state.scrollByTab[from] = window.scrollY;
    state.tab = tab;
    document.body.dataset.tab = tab;
    $('dock-pill').style.transform = `translateX(${Number(btn.dataset.idx) * 100}%)`;
    document.querySelectorAll('.dock-btn').forEach((b) => { const on = b === btn; setClass(b, 'active', on); setAttr(b, 'aria-selected', String(on)); });
    renderPanelNow(tab);
    let incoming = null;
    document.querySelectorAll('.panel').forEach((p) => { const on = p.id === `panel-${tab}`; setClass(p, 'active', on); if (on) incoming = p; });
    window.scrollTo(0, state.scrollByTab[tab] || 0);
    setClass(document.body, 'is-scrolled', window.scrollY > 8);
    if (incoming && !REDUCED_MOTION) {
        const dir = TAB_ORDER.indexOf(tab) > TAB_ORDER.indexOf(from) ? 1 : -1;
        incoming.animate?.([{ opacity: 0, transform: `translateX(${dir * 22}px)` }, { opacity: 1, transform: 'none' }], { duration: 340, easing: 'cubic-bezier(.22,1,.36,1)' });
    }
    renderChrome();
    syncBackButton();
    tickSlow();
}

/* ───────────── Sheets ───────────── */

function anySheetOpen() { return Boolean(document.querySelector('.sheet-backdrop.is-open')); }

function openSheet(id) {
    const el = $(id);
    const sheet = el.querySelector('.sheet');
    sheet.style.transform = '';
    sheet.scrollTop = 0;
    el.classList.add('is-open');
    el.setAttribute('aria-hidden', 'false');
    document.body.classList.add('sheet-open');
    syncBackButton();
}

function closeSheet(id) {
    const el = $(id);
    if (document.activeElement && el.contains(document.activeElement)) document.activeElement.blur?.();
    el.querySelector('.sheet').style.transform = '';
    el.style.removeProperty('--scrim');
    el.classList.remove('is-open', 'is-dragging');
    el.setAttribute('aria-hidden', 'true');
    setClass(document.body, 'sheet-open', anySheetOpen());
    syncBackButton();
}

function closeTopSheet() {
    if ($('action-sheet').classList.contains('is-open')) { closeActionSheet(false); return true; }
    if ($('wallet-menu-sheet').classList.contains('is-open')) { closeWalletMenu(); return true; }
    if ($('enroll-sheet').classList.contains('is-open')) { closeEnrollSheet(); return true; }
    if ($('add-sheet').classList.contains('is-open')) { closeAddSheet(); return true; }
    return false;
}

function setupSheetDrag(backdropId, onDismiss) {
    const backdrop = $(backdropId);
    const sheet = backdrop.querySelector('.sheet');
    const grab = backdrop.querySelector('.sheet-grab');
    let dragging = false;
    let pid = null;
    let startY = 0;
    let dy = 0;
    let lastY = 0;
    let lastT = 0;
    let vel = 0;
    grab.addEventListener('pointerdown', (e) => {
        if (!backdrop.classList.contains('is-open') || e.target.closest('button, input, textarea, a')) return;
        dragging = true; pid = e.pointerId; startY = lastY = e.clientY; lastT = e.timeStamp; dy = 0; vel = 0;
        try { grab.setPointerCapture(pid); } catch { /* ignore */ }
        sheet.style.transition = 'none';
        backdrop.classList.add('is-dragging');
    });
    grab.addEventListener('pointermove', (e) => {
        if (!dragging || e.pointerId !== pid) return;
        const raw = e.clientY - startY;
        dy = raw >= 0 ? raw : -Math.sqrt(-raw) * 2.2;
        const dt = Math.max(1, e.timeStamp - lastT);
        vel = vel * 0.6 + ((e.clientY - lastY) / dt) * 0.4;
        lastY = e.clientY; lastT = e.timeStamp;
        sheet.style.transform = `translateY(${dy.toFixed(1)}px)`;
        backdrop.style.setProperty('--scrim', String(clamp(1 - dy / ((sheet.offsetHeight || 400) * 1.1), 0.15, 1).toFixed(3)));
    });
    const end = (e) => {
        if (!dragging || (e && e.pointerId !== pid)) return;
        dragging = false;
        sheet.style.transition = '';
        backdrop.classList.remove('is-dragging');
        if (dy > (sheet.offsetHeight || 400) * 0.26 || (vel > 0.5 && dy > 24)) { haptic.tap(); onDismiss(); }
        else { sheet.style.transform = ''; backdrop.style.removeProperty('--scrim'); }
    };
    grab.addEventListener('pointerup', end);
    grab.addEventListener('pointercancel', end);
}

function validateAccountPreview() {
    const raw = $('add-account-id').value.trim().toLowerCase();
    const el = $('add-id-status');
    if (!raw) { el.className = 'id-status'; el.textContent = ''; return; }
    const namedOk = /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(raw) && raw.length >= 2 && raw.length <= 64;
    const hexOk = /^[0-9a-f]{64}$/.test(raw);
    if ((namedOk && raw.includes('.')) || hexOk) { el.className = 'id-status ok'; el.innerHTML = `${ico('i-check')}Valid NEAR ID`; }
    else if (namedOk) { el.className = 'id-status'; el.textContent = 'Add .near or .tg'; }
    else { el.className = 'id-status warn'; el.innerHTML = `${ico('i-alert')}Check format`; }
}

function openAddSheet() { validateAccountPreview(); openSheet('add-sheet'); setTimeout(() => $('add-account-id').focus(), 320); haptic.tap(); }
function closeAddSheet() { closeSheet('add-sheet'); }

function openWalletMenu(acc) {
    state.menuAccountId = acc.id;
    setText($('menu-wallet-title'), acc.name);
    setText($('menu-wallet-id'), acc.accountId);
    setClass($('menu-unenroll'), 'hidden', !isEnrolledOnWorker(acc));
    openSheet('wallet-menu-sheet');
    haptic.tap();
}
function closeWalletMenu() { state.menuAccountId = null; closeSheet('wallet-menu-sheet'); }

function updateSecretDetectionBadge() {
    const raw = $('enroll-secret').value.trim();
    const el = $('secret-detect-pill');
    if (!raw) { el.className = 'id-status'; el.textContent = 'Masked automatically when you leave the app'; return; }
    if (/^(ed25519:|secp256k1:)?[1-9A-HJ-NP-Za-km-z]{40,120}$/.test(raw)) { el.className = 'id-status ok'; el.innerHTML = `${ico('i-check')}Valid private key`; return; }
    const words = raw.split(/\s+/).filter(Boolean);
    if (words.length === 12 || words.length === 24) { el.className = 'id-status ok'; el.innerHTML = `${ico('i-check')}${words.length}-word phrase`; return; }
    el.className = 'id-status warn';
    el.textContent = `${words.length} / ${words.length > 12 ? 24 : 12} words`;
}

function setSecretMask(visible) {
    state.secretVisible = Boolean(visible);
    $('enroll-secret').classList.toggle('secret-masked', !state.secretVisible);
    setText($('vis-label'), state.secretVisible ? 'Hide' : 'Show');
}

function clearEnrollMemory() {
    $('enroll-secret').value = '';
    setSecretMask(false);
    updateSecretDetectionBadge();
}

function openEnrollSheet(acc, { justAdded = false } = {}) {
    $('enroll-account-db-id').value = String(acc.id);
    setText($('enroll-sheet-title'), justAdded ? `Automate ${acc.name}?` : `Automate ${acc.name}`);
    const slots = slotInfo();
    const note = $('enroll-slots-note').querySelector('span');
    setText(note, slots.free > 0
        ? `Uses 1 of ${slots.limit} auto-claim slots · ${slots.free} free right now.`
        : `All ${slots.limit} auto-claim slots are in use. Disable 24/7 on another wallet first.`);
    $('enroll-submit-btn').disabled = slots.free === 0 && state.workerConnected;
    setText($('cancel-enroll-btn'), justAdded ? 'Later' : 'Cancel');
    clearEnrollMemory();
    openSheet('enroll-sheet');
    setTimeout(() => $('enroll-secret').focus(), 340);
    haptic.tap();
}
function closeEnrollSheet() { clearEnrollMemory(); closeSheet('enroll-sheet'); $('enroll-form').reset(); }

function openActionSheet({ title, description = '', inputValue = null, danger = false, confirmLabel = 'Confirm', icon = null }) {
    setText($('modal-title'), title);
    const desc = $('modal-desc');
    desc.textContent = description;
    setClass(desc, 'hidden', !description);
    const icoEl = $('modal-ico');
    if (icon) { icoEl.innerHTML = ico(icon); icoEl.className = `sheet-hero-ico${danger ? ' is-danger' : ''}`; }
    else icoEl.className = 'sheet-hero-ico hidden';
    $('modal-confirm').className = `btn ${danger ? 'btn-danger' : 'btn-primary'} flex-1`;
    setText($('modal-confirm-label'), confirmLabel);
    const input = $('modal-input');
    if (inputValue !== null) {
        input.value = inputValue;
        input.classList.remove('hidden');
        setTimeout(() => { input.focus(); input.select?.(); }, 320);
    } else input.classList.add('hidden');
    openSheet('action-sheet');
    return new Promise((res) => { state.modalResolve = res; });
}

function closeActionSheet(confirmed) {
    closeSheet('action-sheet');
    if (!state.modalResolve) return;
    const res = state.modalResolve;
    state.modalResolve = null;
    res(confirmed ? $('modal-input').value : null);
}

/* ───────────── Data ───────────── */

async function refreshWorkerAccounts() {
    if (!hasWorkerEnabled()) { state.workerConnected = false; state.workerAccounts = []; return; }
    try {
        const res = await callEndpoint('getWorkerAccounts', {});
        state.workerConnected = Boolean(res.connected);
        state.workerAccounts = res.accounts || [];
    } catch {
        state.workerConnected = false;
        state.workerAccounts = [];
    }
}

function setSyncSpinning(spinning) {
    document.querySelectorAll('.js-sync-btn').forEach((b) => setClass(b, 'spinning', spinning));
    if (!spinning && ptr.loading) settlePtr();
}

async function loadDashboard() {
    if (state.loading) return;
    state.loading = true;
    setSyncSpinning(true);
    if (!state.loadedOnce) renderLoadingSkeleton();
    try {
        const data = await callEndpoint('getDashboard', {});
        state.accounts = data.accounts || [];
        state.claims = data.claims || [];
        state.settings = data.settings || state.settings;
        if (data.serverNowMs) state.clockOffsetMs = data.serverNowMs - Date.now();
        await refreshWorkerAccounts();
        const ids = new Set(state.claims.map((c) => c.id));
        if (state.knownClaimIds && state.claims.some((c) => !state.knownClaimIds.has(c.id)) && state.tab === 'wallets' && !document.hidden) {
            requestAnimationFrame(() => { celebrate(); haptic.ok(); });
        }
        state.knownClaimIds = ids;
        state.loadedOnce = true;
    } catch (error) {
        showToast(error.message, true);
        haptic.err();
        state.loadedOnce = true;
    } finally {
        state.loading = false;
        setSyncSpinning(false);
        invalidate('chrome', 'wallets', 'history', 'settings');
    }
}

/* ───────────── Pull to refresh ───────────── */

const ptr = { el: null, svg: null, tracking: false, active: false, armed: false, loading: false, startX: 0, startY: 0, shownAt: 0 };
const PTR_TRIGGER = 70;
const PTR_MAX = 110;

function setupPullToRefresh() {
    ptr.el = $('ptr');
    ptr.svg = ptr.el.querySelector('svg');
    document.addEventListener('touchstart', (e) => {
        if (state.preview || ptr.loading || anySheetOpen() || window.scrollY > 2 || e.touches.length !== 1) return;
        ptr.tracking = true; ptr.active = false; ptr.armed = false;
        ptr.startX = e.touches[0].clientX; ptr.startY = e.touches[0].clientY;
    }, { passive: true });
    document.addEventListener('touchmove', (e) => {
        if (!ptr.tracking) return;
        const t = e.touches[0];
        const dy = t.clientY - ptr.startY;
        const dx = t.clientX - ptr.startX;
        if (!ptr.active) {
            if (dy < 8) { if (dy < -6 || Math.abs(dx) > 14) ptr.tracking = false; return; }
            if (Math.abs(dx) > dy || window.scrollY > 2) { ptr.tracking = false; return; }
            ptr.active = true;
            ptr.el.classList.remove('is-settling');
        }
        const pull = Math.min(PTR_MAX, PTR_MAX * (1 - Math.exp(-(dy - 8) / 150)));
        const armed = pull >= PTR_TRIGGER;
        if (armed !== ptr.armed) { ptr.armed = armed; setClass(ptr.el, 'is-armed', armed); if (armed) haptic.select(); }
        ptr.el.style.opacity = clamp((pull - 20) / 40, 0, 1).toFixed(3);
        ptr.el.style.transform = `translateY(${((pull - PTR_TRIGGER) * 0.6).toFixed(1)}px) scale(${(0.6 + 0.4 * Math.min(1, pull / PTR_TRIGGER)).toFixed(3)})`;
        ptr.svg.style.transform = `rotate(${(pull * 3.2).toFixed(1)}deg)`;
    }, { passive: true });
    const end = () => {
        if (!ptr.tracking) return;
        ptr.tracking = false;
        if (!ptr.active) return;
        ptr.active = false;
        ptr.el.classList.add('is-settling');
        if (ptr.armed) {
            ptr.loading = true;
            ptr.shownAt = performance.now();
            ptr.svg.style.transform = '';
            ptr.el.classList.add('is-loading');
            ptr.el.style.opacity = '1';
            ptr.el.style.transform = 'translateY(4px) scale(1)';
            haptic.tap();
            loadDashboard();
        } else hidePtr();
    };
    document.addEventListener('touchend', end, { passive: true });
    document.addEventListener('touchcancel', end, { passive: true });
}

function settlePtr() { setTimeout(hidePtr, Math.max(0, 650 - (performance.now() - ptr.shownAt))); }

function hidePtr() {
    ptr.loading = false;
    ptr.armed = false;
    ptr.el.classList.add('is-settling');
    ptr.el.classList.remove('is-loading', 'is-armed');
    ptr.el.style.opacity = '0';
    ptr.el.style.transform = 'translateY(-30px) scale(0.6)';
}

/* ───────────── Events ───────────── */

function bindSwitchRow(rowId, handler) {
    const row = $(rowId);
    row.addEventListener('click', (e) => { if (!e.target.closest('button:disabled')) handler(); });
    row.addEventListener('keydown', (e) => {
        if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handler(); }
    });
}

function setupEvents() {
    document.querySelectorAll('.dock-btn').forEach((b) => b.addEventListener('click', () => { haptic.select(); switchTab(b.dataset.tab); }));
    document.querySelectorAll('.js-sync-btn').forEach((b) => b.addEventListener('click', () => { haptic.tap(); loadDashboard(); }));
    $('security-pill-btn').addEventListener('click', () => {
        haptic.tap();
        switchTab('settings');
        setTimeout(() => $('security-card')?.scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'center' }), 90);
    });

    let scrolled = false;
    window.addEventListener('scroll', () => {
        const s = window.scrollY > 8;
        if (s !== scrolled) { scrolled = s; setClass(document.body, 'is-scrolled', s); }
    }, { passive: true });

    // Add wallet
    $('open-add-btn').addEventListener('click', openAddSheet);
    $('empty-add-btn').addEventListener('click', openAddSheet);
    $('cancel-add-btn').addEventListener('click', closeAddSheet);
    $('add-sheet').addEventListener('click', (e) => { if (e.target === $('add-sheet')) closeAddSheet(); });
    $('add-account-id').addEventListener('input', validateAccountPreview);
    document.querySelectorAll('.suffix-chip').forEach((c) => c.addEventListener('click', () => {
        const input = $('add-account-id');
        const cur = input.value.trim().replace(/\.(near|tg)$/i, '');
        if (cur) { input.value = `${cur}${c.dataset.suffix}`; validateAccountPreview(); }
        input.focus();
        haptic.select();
    }));
    $('clear-account-id-btn').addEventListener('click', () => { $('add-account-id').value = ''; validateAccountPreview(); $('add-account-id').focus(); });
    $('add-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const accountId = $('add-account-id').value.trim();
        const name = $('add-account-name').value.trim();
        const submitBtn = $('add-submit-btn');
        submitBtn.disabled = true;
        try {
            const res = await callEndpoint('addAccount', { accountId, name });
            $('add-form').reset();
            validateAccountPreview();
            closeAddSheet();
            showToast('Wallet tracked');
            haptic.ok();
            await loadDashboard();
            const added = state.accounts.find((a) => a.id === res?.account?.id);
            if (added && hasWorkerEnabled() && state.workerConnected && slotInfo().free > 0 && !isEnrolledOnWorker(added) && !anySheetOpen()) {
                setTimeout(() => openEnrollSheet(added, { justAdded: true }), 380);
            }
        } catch (error) {
            showToast(error.message, true);
            haptic.err();
        } finally {
            submitBtn.disabled = false;
        }
    });

    // Hero CTA
    $('hero-harvest-btn').addEventListener('click', async () => {
        const t = nowMs();
        const enrolledReady = state.accounts.filter((a) => liveMetrics(a, t)?.isReady && isEnrolledOnWorker(a));
        if (!enrolledReady.length) { openMeteorWallet(); return; }
        const btn = $('hero-harvest-btn');
        btn.disabled = true;
        enrolledReady.forEach((a) => state.claimingIds.add(a.id));
        invalidate('wallets');
        try {
            let count = 0;
            for (const acc of enrolledReady) { await callEndpoint('triggerClaim', { id: acc.id }); count += 1; }
            showToast(`Harvest triggered for ${plural(count, 'vault')}`);
            haptic.ok();
        } catch (error) {
            showToast(error.message, true);
            haptic.err();
        } finally {
            enrolledReady.forEach((a) => state.claimingIds.delete(a.id));
            btn.disabled = false;
            await loadDashboard();
        }
    });

    // Card actions
    $('wallets-list').addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const action = btn.dataset.action;
        if (action === 'copy-id') { await copyText(btn.dataset.nearId, btn); return; }
        if (action === 'open-meteor') { openMeteorWallet(); return; }
        const acc = state.accounts.find((a) => String(a.id) === btn.dataset.id);
        if (!acc) return;
        if (action === 'menu') openWalletMenu(acc);
        else if (action === 'open-enroll') openEnrollSheet(acc);
        else if (action === 'auto-claim') {
            if (state.claimingIds.has(acc.id)) return;
            state.claimingIds.add(acc.id);
            invalidate('wallets');
            haptic.press();
            try {
                const res = await callEndpoint('triggerClaim', { id: acc.id });
                showToast(res?.workerResponse?.message || `Claim triggered for ${acc.name}`);
                haptic.ok();
            } catch (error) {
                showToast(error.message, true);
                haptic.err();
            } finally {
                state.claimingIds.delete(acc.id);
                await loadDashboard();
            }
        }
    });
    setupLongPress();

    // Wallet menu
    const menuAccount = () => state.accounts.find((a) => a.id === state.menuAccountId);
    $('menu-close').addEventListener('click', closeWalletMenu);
    $('wallet-menu-sheet').addEventListener('click', (e) => { if (e.target === $('wallet-menu-sheet')) closeWalletMenu(); });
    $('menu-open-meteor').addEventListener('click', () => { closeWalletMenu(); openMeteorWallet(); });
    $('menu-copy-id').addEventListener('click', () => { const acc = menuAccount(); closeWalletMenu(); if (acc) copyText(acc.accountId); });
    $('menu-rename').addEventListener('click', async () => {
        const acc = menuAccount();
        closeWalletMenu();
        if (!acc) return;
        const next = await openActionSheet({ title: 'Rename wallet', description: acc.accountId, inputValue: acc.name, confirmLabel: 'Save', icon: 'i-pencil' });
        if (!next || !next.trim() || next.trim() === acc.name) return;
        try {
            await callEndpoint('updateAccount', { id: acc.id, name: next.trim() });
            showToast('Wallet renamed');
            await loadDashboard();
        } catch (error) { showToast(error.message, true); haptic.err(); }
    });
    $('menu-unenroll').addEventListener('click', async () => {
        const acc = menuAccount();
        closeWalletMenu();
        if (!acc) return;
        const ok = await openActionSheet({
            title: 'Disable 24/7 auto-claim?',
            description: `Wipes ${acc.name} (${acc.accountId}) and its encrypted session from the auto-claimer. Live tracking stays on.`,
            danger: true, icon: 'i-pause', confirmLabel: 'Disable & wipe',
        });
        if (ok === null) return;
        try {
            await callEndpoint('unenrollWorkerWallet', { id: acc.id });
            showToast('Auto-claim disabled · session wiped');
            haptic.ok();
            await loadDashboard();
        } catch (error) { showToast(error.message, true); haptic.err(); }
    });
    $('menu-remove').addEventListener('click', async () => {
        const acc = menuAccount();
        closeWalletMenu();
        if (!acc) return;
        const enrolled = isEnrolledOnWorker(acc);
        const ok = await openActionSheet({
            title: 'Remove wallet?',
            description: enrolled
                ? `Stops tracking ${acc.name} (${acc.accountId}) and permanently wipes its encrypted key and browser session from the auto-claimer.`
                : `Stops tracking ${acc.name} (${acc.accountId}).`,
            danger: true, icon: 'i-trash', confirmLabel: 'Remove',
        });
        if (ok === null) return;
        try {
            await callEndpoint('removeAccount', { id: acc.id });
            showToast(enrolled ? 'Wallet & worker session wiped' : 'Wallet removed');
            haptic.ok();
            await loadDashboard();
        } catch (error) { showToast(error.message, true); haptic.err(); }
    });

    // Action sheet
    $('modal-confirm').addEventListener('click', () => closeActionSheet(true));
    $('modal-cancel').addEventListener('click', () => closeActionSheet(false));
    $('action-sheet').addEventListener('click', (e) => { if (e.target === $('action-sheet')) closeActionSheet(false); });
    $('modal-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); closeActionSheet(true); } });

    // Enroll
    $('toggle-secret-vis').addEventListener('click', () => { setSecretMask(!state.secretVisible); haptic.tap(); });
    $('enroll-secret').addEventListener('input', updateSecretDetectionBadge);
    $('cancel-enroll-btn').addEventListener('click', closeEnrollSheet);
    $('enroll-sheet').addEventListener('click', (e) => { if (e.target === $('enroll-sheet')) closeEnrollSheet(); });
    $('enroll-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = Number($('enroll-account-db-id').value);
        const secret = $('enroll-secret').value.trim();
        clearEnrollMemory(); // wipe the secret from the DOM before the network call
        const submitBtn = $('enroll-submit-btn');
        submitBtn.disabled = true;
        try {
            await callEndpoint('enrollWorkerWallet', { id, secret });
            closeEnrollSheet();
            showToast('24/7 auto-claim enabled');
            haptic.ok();
            await loadDashboard();
        } catch (error) {
            showToast(error.message, true);
            haptic.err();
        } finally {
            submitBtn.disabled = false;
        }
    });

    // Settings
    bindSwitchRow('fullscreen-row', () => {
        if (!tg || typeof tg.requestFullscreen !== 'function') return;
        haptic.tap();
        if (tg.isFullscreen) tg.exitFullscreen?.();
        else tg.requestFullscreen?.();
    });
    document.querySelectorAll('.seg-chip[data-rpc]').forEach((chip) => chip.addEventListener('click', () => {
        $('set-rpc-url').value = chip.dataset.rpc;
        syncRpcSeg();
        haptic.select();
    }));
    $('set-rpc-url').addEventListener('input', syncRpcSeg);
    $('rpc-custom-toggle').addEventListener('click', () => {
        const wrap = $('rpc-wrap');
        const open = !wrap.classList.contains('is-open');
        setClass(wrap, 'is-open', open);
        $('rpc-custom-toggle').setAttribute('aria-expanded', String(open));
        if (open) setTimeout(() => $('set-rpc-url').focus(), 260);
    });
    $('settings-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            const res = await callEndpoint('saveSettings', {
                rpcUrl: $('set-rpc-url').value.trim(),
                workerUrl: $('set-worker-url').value.trim(),
                workerSecret: $('set-worker-secret').value,
                clearWorkerSecret: $('clear-worker-secret').checked,
            });
            state.settings = res.settings;
            await refreshWorkerAccounts();
            invalidate('settings', 'wallets', 'chrome');
            renderPanelNow('settings');
            showToast('Settings saved');
            haptic.ok();
        } catch (error) {
            showToast(error.message, true);
            haptic.err();
        }
    });
    $('builtin-ping-btn').addEventListener('click', async () => {
        const statusEl = $('builtin-worker-status');
        statusEl.className = 'feedback-line';
        statusEl.textContent = 'Verifying the signed bridge connection…';
        try {
            await callEndpoint('pingWorker', {});
            await refreshWorkerAccounts();
            invalidate('settings', 'wallets');
            renderPanelNow('settings');
            const slots = slotInfo();
            statusEl.className = 'feedback-line ok';
            statusEl.textContent = `Service online · HMAC verified · ${slots.used} of ${slots.limit} slots active`;
            showToast('Service verified online');
            haptic.ok();
        } catch (error) {
            statusEl.className = 'feedback-line err';
            statusEl.textContent = error.message;
            showToast(error.message, true);
            haptic.err();
        }
    });
    $('ping-worker-btn').addEventListener('click', async () => {
        const statusEl = $('worker-status');
        statusEl.className = 'feedback-line';
        statusEl.textContent = 'Testing the connection…';
        try {
            const res = await callEndpoint('pingWorker', {});
            statusEl.className = 'feedback-line ok';
            statusEl.textContent = `Connected · ${res.worker?.accounts ?? 0} account(s) loaded`;
            const pill = $('bridge-status-pill');
            pill.className = 'badge badge-aurora';
            setHTML(pill, `${ico('i-check')}Online`);
            showToast('Worker connected');
            haptic.ok();
        } catch (error) {
            statusEl.className = 'feedback-line err';
            statusEl.textContent = error.message;
            showToast(error.message, true);
            haptic.err();
        }
    });

    setupSheetDrag('add-sheet', closeAddSheet);
    setupSheetDrag('wallet-menu-sheet', closeWalletMenu);
    setupSheetDrag('enroll-sheet', closeEnrollSheet);
    setupSheetDrag('action-sheet', () => closeActionSheet(false));
    setupPullToRefresh();

    // Never leave a secret in the DOM when the user backgrounds or leaves the Mini App.
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) { clearEnrollMemory(); stopTickers(); }
        else { startTickers(); tickSlow(); }
    });
    window.addEventListener('pagehide', clearEnrollMemory);
}

/* ───────────── Tickers ───────────── */

let fastTimer = null;
let slowTimer = null;
function tickFast() { if (state.tab === 'wallets') tickHeroStream(); }
function tickSlow() {
    const t = nowMs();
    renderChrome(t);
    if (state.tab === 'wallets') tickWalletCards(t);
}
function startTickers() {
    if (!slowTimer) slowTimer = setInterval(tickSlow, 1000);
    if (!fastTimer) fastTimer = setInterval(tickFast, 150);
}
function stopTickers() { clearInterval(slowTimer); clearInterval(fastTimer); slowTimer = null; fastTimer = null; }

/* ───────────── Boot ───────────── */

function initTelegram() {
    if (!tg) { syncSafeAreas(); return; }
    try {
        tg.ready?.();
        tg.expand?.();
        tg.setHeaderColor?.('#05060b');
        tg.setBackgroundColor?.('#05060b');
        tg.setBottomBarColor?.('#05060b');
        tg.disableVerticalSwipes?.();
    } catch { /* older clients warn on unsupported methods */ }
    const firstName = tg.initDataUnsafe?.user?.first_name;
    if (firstName) setText($('hero-user'), `· ${firstName}`);
    syncSafeAreas();
    tg.onEvent?.('safeAreaChanged', syncSafeAreas);
    tg.onEvent?.('contentSafeAreaChanged', syncSafeAreas);
    tg.onEvent?.('fullscreenChanged', syncSafeAreas);
    tg.onEvent?.('viewportChanged', syncSafeAreas);
    window.addEventListener('resize', syncSafeAreas);
    try {
        tg.BackButton?.onClick?.(onTelegramBack);
        tg.SettingsButton?.onClick?.(() => switchTab('settings'));
        tg.SettingsButton?.show?.();
    } catch { /* older client */ }
}

function init() {
    document.body.dataset.tab = 'wallets';
    initTelegram();
    setupEvents();
    state.preview = !(tg?.Serverless && (tg?.initData || tg?.initDataUnsafe?.user?.id));
    if (state.preview) {
        $('preview-banner').classList.remove('hidden');
        state.loadedOnce = true;
        invalidate('chrome', 'wallets', 'history', 'settings');
    } else {
        loadDashboard();
    }
    renderSettings();
    syncBackButton();
    startTickers();
}

init();
