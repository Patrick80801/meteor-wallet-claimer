'use strict';

/* ==========================================================================
   Eclipse UI · talks to native through window.AndroidBridge (JSON in / out)
   Native → JS hooks: __setAndroidInsets, __onNativeStateUpdated,
                      __showNativeToast, __closeAnyOpenSheet
   Rendering model: native pushes full state; we diff cheap signatures,
   mark parts dirty, and flush once per animation frame. Wallet cards are
   keyed DOM nodes patched in place, never rebuilt on every push.
   ========================================================================== */

/* ───────────── Constants ───────────── */

const DIAL_ARC_C = 678.584;  // 2π · 108
const DIAL_TICK_C = 779.115; // 2π · 124
const SCORE_C = 207.345;     // 2π · 33
const JITTER_AXIS_SEC = 2700; // 45 min chart axis
const REDUCED_MOTION = (() => {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
})();
const PREF_KEY = 'eclipse.ui.v2';

const PROTO_META = {
    moon: {
        name: 'Harvest Moon',
        short: 'Moon',
        symbol: 'MOON',
        provider: 'Meteor',
        icon: 'i-moon',
        verb: 'Harvest',
        emptyCta: 'Add Harvest Moon wallet',
        step1: 'Official Meteor',
        step2: 'Sign in once',
        step3: 'Save password',
        placeholder: 'name.near or name.tg',
    },
    hot: {
        name: 'HOT Wallet',
        short: 'HOT',
        symbol: 'HOT',
        provider: 'HERE',
        icon: 'i-flame',
        verb: 'Claim',
        emptyCta: 'Add HOT wallet',
        step1: 'Official HOT',
        step2: 'QR or seed key',
        step3: 'Auto-saved',
        placeholder: 'name.tg or name.near',
    },
};

const RPC_LABELS = {
    'https://free.rpc.fastnear.com': 'FastNEAR',
    'https://rpc.mainnet.near.org': 'Official NEAR',
    'https://near.drpc.org': 'dRPC',
};

const HOW_LABELS = {
    rpc_sync: { label: 'Synced', chain: true },
    rpc_timestamp: { label: 'On-chain', chain: true },
    rpc_balance: { label: 'On-chain', chain: true },
    screen_balance: { label: 'In-app', chain: false },
    screen_timer: { label: 'In-app', chain: false },
    screen_fill: { label: 'In-app', chain: false },
    balance: { label: 'In-app', chain: false },
    timer: { label: 'In-app', chain: false },
    webview: { label: 'In-app', chain: false },
    unchanged: { label: 'Unverified', chain: false },
};

/* ───────────── State ───────────── */

const state = {
    protocol: 'moon',
    gateOpen: true,
    hasEnteredUniverse: false,
    tab: 'wallets',
    wallets: [],
    claims: [],
    logs: [],
    settings: {
        rpcUrl: 'https://free.rpc.fastnear.com',
        watcherEnabled: true,
        jitterMinSec: 95,
        jitterMaxSec: 1680,
        quietHoursEnabled: false,
        quietStartHour: 1,
        quietEndHour: 6,
        screenShieldEnabled: true,
        biometricLockEnabled: true,
    },
    systemHealth: {
        watcherRunning: false,
        batteryUnrestricted: false,
        notificationsGranted: false,
        exactAlarmsAllowed: true,
        multiProfileSupported: true,
    },
    security: {
        keystoreLevel: 'Hardware Keystore',
        apkSignatureValid: true,
        certSha256Short: '',
        debuggerAttached: false,
        rootDetected: false,
        deviceSecure: false,
        userCasBlocked: true,
        shreddedVaultCount: 0,
    },
    update: {
        enabled: false,
        currentVersion: '',
        status: 'idle',
        progress: 0,
        error: '',
        lastCheckedAtMs: 0,
        dismissedVersion: '',
        justUpdatedFrom: '',
        canInstall: false,
        available: null,
    },
    updateNoticeShown: false,
    uiCovered: false, // native lock screen or sign-in browser is over the page
    clockOffsetMs: 0,
    syncing: false,
    walletFilter: 'all',
    logFilter: 'all',
    enrollMode: 'session',
    menuWalletId: null,
    modalResolve: null,
    secretVisible: false,
    loaded: false,
    knownClaimIds: new Set(),
    sigs: {},
    scrollByTab: {},
};

/* ───────────── Small helpers ───────────── */

const $ = (id) => document.getElementById(id);
const native = () => window.AndroidBridge || null;
const protoOf = (x) => (x && x.protocol === 'hot' ? 'hot' : 'moon');
const metaOf = (p) => PROTO_META[p] || PROTO_META.moon;
const activeMeta = () => metaOf(state.protocol);
const walletsOf = (p) => state.wallets.filter((w) => protoOf(w) === p);
const activeWallets = () => walletsOf(state.protocol);
const activeClaims = () => state.claims.filter((c) => protoOf(c) === state.protocol);
const nowMs = () => Date.now() + state.clockOffsetMs;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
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

function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
}
function setHTML(el, html) {
    if (el && el.__html !== html) {
        el.__html = html;
        el.innerHTML = html;
    }
}
function setClass(el, cls, on) {
    if (el && el.classList.contains(cls) !== Boolean(on)) el.classList.toggle(cls, Boolean(on));
}
function setStyle(el, prop, val) {
    if (!el) return;
    const cache = el.__st || (el.__st = {});
    if (cache[prop] !== val) {
        cache[prop] = val;
        el.style.setProperty(prop, val);
    }
}
function setAttr(el, name, val) {
    if (el && el.getAttribute(name) !== val) el.setAttribute(name, val);
}
function setSwitch(el, on) {
    if (!el) return;
    setClass(el, 'is-on', on);
    setAttr(el, 'aria-checked', String(Boolean(on)));
}
function setSeg(seg, activeIndex) {
    if (!seg) return;
    const opts = seg.querySelectorAll('.seg-opt');
    setStyle(seg, '--n', String(opts.length));
    if (activeIndex >= 0) setStyle(seg, '--i', String(activeIndex));
    setClass(seg, 'no-pick', activeIndex < 0);
    opts.forEach((o, i) => {
        setClass(o, 'active', i === activeIndex);
        setAttr(o, 'aria-checked', String(i === activeIndex));
    });
}

function hashHue(s) {
    let h = 2166136261;
    const str = String(s || '');
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % 360;
}
function planetHtml(name, seed, cls = '') {
    const initial = Array.from(String(name || seed || '?').trim())[0] || '?';
    return `<span class="planet ${cls}" style="--h:${hashHue(seed)}"><span class="planet-initial">${escapeHtml(initial.toUpperCase())}</span></span>`;
}

/* ───────────── Formatting ───────────── */

function formatAmount(n, digits = 2) {
    if (!Number.isFinite(n)) return '0';
    const f = 10 ** digits;
    return (Math.round(n * f) / f).toLocaleString('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: digits,
    });
}

function formatAmountFixed(n, digits = 6) {
    if (!Number.isFinite(n)) return `0.${'0'.repeat(digits)}`;
    const rounded = Number(n.toFixed(digits));
    const whole = Math.trunc(rounded);
    const frac = Math.abs(rounded - whole).toFixed(digits).slice(1);
    return `${whole.toLocaleString('en-US')}${frac}`;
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
    const d = Math.floor(h / 24);
    return `${d}d ${h % 24}h`;
}

function formatClock(ms) {
    if (!ms) return '';
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function dayKey(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayLabel(ms, now) {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    const diff = Math.round((today - d) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

/* ───────────── Vault math ───────────── */

function liveMetrics(w, t) {
    if (!w.initialized) return null;
    const elapsed = Math.max(0, t - w.lastHarvestedAtMs);
    const capped = w.lastCapacityMs > 0 ? Math.min(elapsed, w.lastCapacityMs) : elapsed;
    const remaining = Math.max(0, w.lastNextClaimAtMs - t);
    const pct = w.lastCapacityMs > 0 ? Math.min(100, (capped / w.lastCapacityMs) * 100) : 100;
    const inVault = w.lastRatePerHour * (capped / 3600000);
    const maxVault = w.lastCapacityMs > 0 ? w.lastRatePerHour * (w.lastCapacityMs / 3600000) : inVault;
    return {
        isReady: remaining === 0,
        remainingMs: remaining,
        fillPercent: pct,
        estInVault: inVault,
        maxInVault: maxVault,
    };
}

function computeSummary(t, proto = state.protocol) {
    const list = walletsOf(proto);
    const out = { list, count: list.length, bal: 0, rate: 0, inVault: 0, ready: 0, auto: 0, readyAuto: 0, soonest: null };
    for (const w of list) {
        if (w.autoClaimEnabled) out.auto += 1;
        const m = liveMetrics(w, t);
        if (!m) continue;
        out.bal += w.lastBalanceMoon || 0;
        out.rate += w.lastRatePerHour || 0;
        out.inVault += m.estInVault || 0;
        if (m.isReady) {
            out.ready += 1;
            if (w.autoClaimEnabled) out.readyAuto += 1;
        }
        if (!out.soonest || m.remainingMs < out.soonest.m.remainingMs) out.soonest = { w, m };
    }
    return out;
}

function nextScheduled(t) {
    let best = null;
    for (const w of state.wallets) {
        if (!w.autoClaimEnabled) continue;
        const at = w.scheduledClaimAtMs > 0 ? w.scheduledClaimAtMs : (w.initialized ? w.lastNextClaimAtMs : 0);
        if (!at) continue;
        if (!best || at < best.at) best = { w, at };
    }
    return best;
}

/* ───────────── Native hooks ───────────── */

window.__setAndroidInsets = (topDp, bottomDp) => {
    document.documentElement.style.setProperty('--app-safe-top', `${Math.max(18, Math.round(topDp))}px`);
    document.documentElement.style.setProperty('--app-safe-bottom', `${Math.max(12, Math.round(bottomDp))}px`);
    // First insets arrive from onPageFinished, right as the native splash fades: start the intro now.
    playGateIntro();
};

// Android's font size as a factor (1 = normal). The WebView already scales all text by it; styles.css
// uses this to cap the text that has no room to grow.
window.__setTextZoom = (zoom) => {
    if (zoom > 0) document.documentElement.style.setProperty('--text-zoom', String(zoom));
};

window.__onNativeStateUpdated = (data) => {
    if (!data) return;
    applyState(data);
    setSyncSpin(false);
};

window.__showNativeToast = (msg, isError = false) => {
    if (msg) showToast(String(msg), Boolean(isError));
};

window.__openUpdateSheet = () => {
    refreshFromNative();
    openUpdateSheet();
};

// Native's lock screen or sign-in browser now covers the page (or stopped covering it). Nothing
// here can be seen meanwhile, so the tickers stop and CSS animations pause. This doesn't go
// through the visibilitychange path, which also clears a half-typed enroll secret.
window.__setUiCovered = (covered) => {
    const next = Boolean(covered);
    if (next === state.uiCovered) return;
    state.uiCovered = next;
    setClass(document.body, 'is-covered', next);
    if (next) {
        stopTickers();
    } else if (!document.hidden) {
        startTickers();
        tickSlow();
    }
};

window.__closeAnyOpenSheet = () => {
    if ($('update-sheet')?.classList.contains('is-open')) {
        closeUpdateSheet();
        return true;
    }
    if ($('action-sheet')?.classList.contains('is-open')) {
        closeActionSheet(false);
        return true;
    }
    if ($('wallet-menu-sheet')?.classList.contains('is-open')) {
        closeWalletMenu();
        return true;
    }
    if ($('enroll-sheet')?.classList.contains('is-open')) {
        closeEnrollSheet();
        return true;
    }
    if ($('add-sheet')?.classList.contains('is-open')) {
        closeAddSheet();
        return true;
    }
    if (state.gateOpen && state.hasEnteredUniverse) {
        enterUniverse(state.protocol);
        return true;
    }
    if (!state.gateOpen && state.tab !== 'wallets') {
        switchTab('wallets');
        return true;
    }
    return false;
};

/* ───────────── Preferences ───────────── */

function loadPrefs() {
    try {
        const p = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
        if (p.protocol === 'hot' || p.protocol === 'moon') state.protocol = p.protocol;
    } catch { /* storage unavailable */ }
}
function savePrefs() {
    try { localStorage.setItem(PREF_KEY, JSON.stringify({ protocol: state.protocol })); } catch { /* ignore */ }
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
        // Some embedders / OEM power modes throttle rAF while the page is visible:
        // never let a state change wait on it for more than a quarter second.
        if (!document.hidden) frameFallback = setTimeout(flush, 250);
    }
}

function flush() {
    if (!frameQueued) return; // the other path already flushed this batch
    frameQueued = false;
    clearTimeout(frameFallback);
    const t = nowMs();
    if (dirty.delete('chrome')) renderChrome(t);
    // The update sheet can sit over the gate (opened from a notification), so it never waits for a panel.
    if (dirty.delete('update')) renderUpdate();
    if (state.gateOpen) {
        // App is covered by the gate: render only what is visible, panels catch up on enter.
        if (dirty.delete('gate')) renderGate(t);
        return;
    }
    if (state.tab === 'wallets' && dirty.delete('wallets')) renderWallets(t);
    if (state.tab === 'engine' && dirty.delete('engine')) renderEngine(t);
    if (state.tab === 'history' && dirty.delete('history')) renderHistory(t);
    if (state.tab === 'security' && dirty.delete('security')) renderSecurity();
}

function renderPanelNow(tab) {
    const t = nowMs();
    if (tab === 'wallets' && dirty.delete('wallets')) renderWallets(t);
    if (tab === 'engine' && dirty.delete('engine')) renderEngine(t);
    if (tab === 'history' && dirty.delete('history')) renderHistory(t);
    if (tab === 'security' && dirty.delete('security')) renderSecurity();
}

/* ───────────── State intake ───────────── */

function applyState(data) {
    state.wallets = Array.isArray(data.wallets) ? data.wallets : [];
    state.claims = Array.isArray(data.claims) ? data.claims : [];
    state.logs = Array.isArray(data.logs) ? data.logs : [];
    state.settings = data.settings || state.settings;
    state.systemHealth = data.systemHealth || state.systemHealth;
    state.security = data.security || state.security;
    state.update = data.update || state.update;
    if (Number.isFinite(data.nowMs)) state.clockOffsetMs = data.nowMs - Date.now();
    noteJustUpdated();

    const ids = new Set(state.claims.map((c) => c.id));
    if (state.loaded) {
        const fresh = state.claims.filter((c) => !state.knownClaimIds.has(c.id));
        if (fresh.length) onNewClaims(fresh);
    }
    state.knownClaimIds = ids;
    state.loaded = true;

    const next = {
        wallets: JSON.stringify(state.wallets),
        claims: `${state.claims.length}:${state.claims[0]?.id || ''}:${state.claims[state.claims.length - 1]?.id || ''}`,
        logs: `${state.logs.length}:${state.logs[0]?.atMs || 0}:${state.logs[0]?.message || ''}`,
        settings: JSON.stringify(state.settings),
        health: JSON.stringify(state.systemHealth),
        security: JSON.stringify(state.security),
        update: JSON.stringify(state.update),
    };
    const prev = state.sigs;
    const changed = (k) => prev[k] !== next[k];
    if (changed('wallets')) invalidate('chrome', 'gate', 'wallets', 'engine', 'history');
    if (changed('claims')) invalidate('history', 'gate');
    if (changed('logs')) invalidate('engine');
    if (changed('settings')) invalidate('chrome', 'gate', 'wallets', 'engine', 'security');
    if (changed('health')) invalidate('engine', 'security');
    if (changed('security')) invalidate('security');
    if (changed('update')) invalidate('update');
    state.sigs = next;
}

function refreshFromNative() {
    const br = native();
    if (!br) {
        invalidate('chrome', 'gate', 'wallets', 'engine', 'history', 'security', 'update');
        return;
    }
    try {
        applyState(JSON.parse(br.getState()));
    } catch { /* keep last good state */ }
}

function onNewClaims(fresh) {
    const mine = fresh.filter((c) => protoOf(c) === state.protocol);
    if (!mine.length) return;
    if (!document.hidden && !state.gateOpen && state.tab === 'wallets') {
        celebrate();
        haptic('medium');
    }
}

/* ───────────── Toast & haptics ───────────── */

let toastTimer = null;
function showToast(msg, isError = false) {
    const el = $('toast');
    if (!el) return;
    $('toast-icon').innerHTML = ico(isError ? 'i-alert' : 'i-check');
    $('toast-text').textContent = msg;
    setClass(el, 'is-error', isError);
    el.setAttribute('aria-hidden', 'false');
    if (el.classList.contains('is-visible') && !REDUCED_MOTION) {
        el.animate?.([{ transform: 'translate(-50%, 0) scale(0.96)' }, { transform: 'translate(-50%, 0) scale(1)' }], { duration: 260, easing: 'cubic-bezier(.34,1.4,.64,1)' });
    }
    el.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        el.classList.remove('is-visible');
        el.setAttribute('aria-hidden', 'true');
    }, isError ? 3600 : 2600);
}

function haptic(style = 'light') {
    try { native()?.haptic?.(style); } catch { /* optional */ }
}

function parseBridge(raw) {
    if (!raw) return { ok: true };
    try { return JSON.parse(raw); } catch { return { ok: false, error: 'Bridge error' }; }
}

function handleBridgeResult(raw, okToast) {
    const parsed = parseBridge(raw);
    if (!parsed.ok) {
        showToast(parsed.error || 'Action failed', true);
        return false;
    }
    if (okToast) showToast(okToast);
    refreshFromNative();
    return true;
}

/* ───────────── Sync spinner & pull-to-refresh ───────────── */

let syncFallbackTimer = null;
function setSyncSpin(spinning) {
    state.syncing = spinning;
    document.querySelectorAll('.js-sync-btn').forEach((b) => setClass(b, 'spinning', spinning));
    if (!spinning && ptr.loading) settlePtr();
}

function triggerSync() {
    haptic('light');
    setSyncSpin(true);
    try { native()?.syncAllNow?.(); } catch { /* ignore */ }
    clearTimeout(syncFallbackTimer);
    syncFallbackTimer = setTimeout(() => setSyncSpin(false), 6000);
}

const ptr = { el: null, svg: null, tracking: false, active: false, armed: false, loading: false, startX: 0, startY: 0, pull: 0, shownAt: 0 };
const PTR_TRIGGER = 70;
const PTR_MAX = 110;

function anySheetOpen() {
    return Boolean(document.querySelector('.sheet-backdrop.is-open'));
}

function setupPullToRefresh() {
    ptr.el = $('ptr');
    ptr.svg = ptr.el.querySelector('svg');

    document.addEventListener('touchstart', (e) => {
        if (ptr.loading || state.gateOpen || anySheetOpen() || window.scrollY > 2 || e.touches.length !== 1) return;
        ptr.tracking = true;
        ptr.active = false;
        ptr.armed = false;
        ptr.startX = e.touches[0].clientX;
        ptr.startY = e.touches[0].clientY;
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
        if (!ptr.tracking) return;
        const t = e.touches[0];
        const dy = t.clientY - ptr.startY;
        const dx = t.clientX - ptr.startX;
        if (!ptr.active) {
            if (dy < 8) {
                if (dy < -6 || Math.abs(dx) > 14) ptr.tracking = false;
                return;
            }
            if (Math.abs(dx) > dy || window.scrollY > 2) {
                ptr.tracking = false;
                return;
            }
            ptr.active = true;
            ptr.el.classList.remove('is-settling');
        }
        const pull = Math.min(PTR_MAX, PTR_MAX * (1 - Math.exp(-(dy - 8) / 150)));
        ptr.pull = pull;
        const armed = pull >= PTR_TRIGGER;
        if (armed !== ptr.armed) {
            ptr.armed = armed;
            setClass(ptr.el, 'is-armed', armed);
            if (armed) haptic('light');
        }
        const k = Math.min(1, pull / PTR_TRIGGER);
        // Rest point sits just under the header; fade in as it arrives so it never covers the switch.
        ptr.el.style.opacity = String(clamp((pull - 20) / 40, 0, 1).toFixed(3));
        ptr.el.style.transform = `translateY(${((pull - PTR_TRIGGER) * 0.6).toFixed(1)}px) scale(${(0.6 + 0.4 * k).toFixed(3)})`;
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
            triggerSync();
        } else {
            hidePtr();
        }
    };
    document.addEventListener('touchend', end, { passive: true });
    document.addEventListener('touchcancel', end, { passive: true });
}

function settlePtr() {
    const wait = Math.max(0, 650 - (performance.now() - ptr.shownAt));
    setTimeout(hidePtr, wait);
}

function hidePtr() {
    ptr.loading = false;
    ptr.armed = false;
    ptr.el.classList.add('is-settling');
    ptr.el.classList.remove('is-loading', 'is-armed');
    ptr.el.style.opacity = '0';
    ptr.el.style.transform = 'translateY(-30px) scale(0.6)';
}

/* ───────────── Chrome (header, dock, ambient) ───────────── */

function renderChrome(t = nowMs()) {
    const s = computeSummary(t);
    setClass(document.body, 'has-ready-vaults', s.ready > 0);
    setClass($('nav-ready-dot'), 'hidden', s.ready === 0);
    setClass($('watcher-dot'), 'paused', !state.settings.watcherEnabled);
    document.querySelectorAll('.uni-opt').forEach((b) => {
        setAttr(b, 'aria-selected', String(b.dataset.uni === state.protocol));
    });
}

/* ───────────── Universe gate ───────────── */

function renderGate(t = nowMs()) {
    let armedTotal = 0;
    for (const proto of ['moon', 'hot']) {
        const s = computeSummary(t, proto);
        armedTotal += s.auto;
        const meta = metaOf(proto);
        setText($(`gate-${proto}-bal`), formatAmount(s.bal, s.bal >= 100 ? 2 : 3));
        let line;
        if (!s.count) {
            line = 'No wallets yet · tap to add one';
        } else {
            const parts = [plural(s.count, 'wallet')];
            if (s.auto) parts.push(`${s.auto} armed`);
            if (!s.ready) {
                if (s.soonest) parts.push(`next ${formatDuration(s.soonest.m.remainingMs)}`);
                else parts.push('syncing');
            }
            line = parts.join(' · ');
        }
        setText($(`gate-${proto}-meta`), line);
        const chip = $(`gate-${proto}-ready`);
        setClass(chip, 'hidden', s.ready === 0);
        setText(chip, s.ready > 1 ? `${s.ready} ready` : 'Ready');
        $(`pick-${proto}-btn`).setAttribute('aria-label', `${meta.name}: ${line}`);
    }
    const on = state.settings.watcherEnabled;
    setClass($('gate-watcher-dot'), 'paused', !on);
    setText($('gate-engine-status'), on ? (armedTotal ? `Autopilot · ${armedTotal} armed` : 'Autopilot on') : 'Autopilot paused');
}

let gateCoverTimer = null;
let introTimer = null;

function playGateIntro() {
    const gate = $('universe-gate');
    if (!gate || !gate.classList.contains('is-intro') || gate.classList.contains('is-playing')) return;
    gate.classList.add('is-playing');
    clearTimeout(introTimer);
    introTimer = setTimeout(() => gate.classList.remove('is-intro', 'is-playing'), 1200);
}

function openUniverseGate() {
    const gate = $('universe-gate');
    state.gateOpen = true;
    renderGate();
    gate.classList.remove('is-gone', 'is-playing');
    gate.querySelectorAll('.orbit-card').forEach((c) => c.classList.remove('is-picked'));
    void gate.offsetWidth; // commit display before transitioning in
    gate.classList.add('is-open', 'is-intro');
    gate.setAttribute('aria-hidden', 'false');
    document.body.classList.add('gate-open');
    syncInert();
    if (!topSheet()) focusHeading($('gate-heading'));
    playGateIntro();
    clearTimeout(gateCoverTimer);
    gateCoverTimer = setTimeout(() => {
        if (state.gateOpen) document.body.classList.add('gate-covered');
    }, 560);
    haptic('light');
}

function enterUniverse(proto, { instant = false } = {}) {
    const gate = $('universe-gate');
    const picked = proto === 'hot' ? 'hot' : 'moon';
    const changed = picked !== state.protocol || !state.hasEnteredUniverse;
    state.gateOpen = false;
    state.hasEnteredUniverse = true;
    clearTimeout(gateCoverTimer);
    if (!instant) $(`pick-${picked}-btn`)?.classList.add('is-picked');
    document.body.classList.remove('gate-covered', 'gate-open');
    setUniverse(picked, { animate: false, force: changed });
    renderChrome();
    renderPanelNow(state.tab);
    gate.classList.remove('is-open', 'is-intro');
    const gateHadFocus = gate.contains(document.activeElement);
    syncInert();
    // The universe pill is what opens the gate, so focus goes back there (before aria-hidden,
    // which Chrome refuses to apply over a focused element).
    if (gateHadFocus) tryFocus($('universe-pill-btn'));
    gate.setAttribute('aria-hidden', 'true');
    if (instant) {
        gate.classList.add('is-gone');
        return;
    }
    gateCoverTimer = setTimeout(() => {
        if (!state.gateOpen) gate.classList.add('is-gone');
    }, 520);
    if (!REDUCED_MOTION) {
        $('app').animate?.(
            [{ opacity: 0, transform: 'scale(0.965) translateY(10px)' }, { opacity: 1, transform: 'none' }],
            { duration: 520, easing: 'cubic-bezier(.22,1,.36,1)' },
        );
        document.querySelector('.dock')?.animate?.(
            [{ opacity: 0, transform: 'translateX(-50%) translateY(26px)' }, { opacity: 1, transform: 'translateX(-50%) translateY(0)' }],
            { duration: 560, delay: 80, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'backwards' },
        );
    }
    haptic('medium');
}

/* ───────────── Universe switching ───────────── */

function syncProtocolChrome() {
    const meta = activeMeta();
    setText($('hero-empty-add-label'), meta.emptyCta);
    setText($('empty-sym'), meta.symbol);
    setText($('empty-copy'), `Add a NEAR account to watch its vault fill in real time. Turn on 24/7 and Eclipse ${meta.verb === 'Harvest' ? 'harvests' : 'claims'} the moment it’s full.`);
    $('add-account-id').placeholder = meta.placeholder;
    setHTML($('add-uni-tag'), `${ico(meta.icon)}<span>${meta.name}</span>`);
    setText($('activity-eyebrow'), `${meta.name} · ${meta.symbol}`);
    setText($('act-daily-sym'), meta.symbol);
    setText($('hero-symbol'), meta.symbol);
}

function setUniverse(proto, { animate = true, force = false } = {}) {
    const next = proto === 'hot' ? 'hot' : 'moon';
    if (next === state.protocol && !force) return;
    state.protocol = next;
    state.walletFilter = 'all';
    document.body.dataset.protocol = next;
    savePrefs();
    resetWalletCards();
    balanceState.str = null;
    dialState.p = null;
    syncProtocolChrome();
    invalidate('chrome', 'wallets', 'history', 'gate');
    renderChrome();
    renderPanelNow(state.tab);
    if (animate && !REDUCED_MOTION) {
        document.querySelector('.panel.active')?.animate?.(
            [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }],
            { duration: 380, easing: 'cubic-bezier(.22,1,.36,1)' },
        );
    }
}

/* ───────────── Tabs ───────────── */

const TAB_ORDER = ['wallets', 'engine', 'history', 'security'];

function switchTab(tab) {
    const btn = document.querySelector(`.dock-btn[data-tab="${tab}"]`);
    if (!btn || tab === state.tab) {
        if (btn && tab === state.tab) window.scrollTo({ top: 0, behavior: REDUCED_MOTION ? 'auto' : 'smooth' });
        return;
    }
    const from = state.tab;
    state.scrollByTab[from] = window.scrollY;
    state.tab = tab;
    document.body.dataset.tab = tab;

    $('dock-pill').style.transform = `translateX(${Number(btn.dataset.idx) * 100}%)`;
    document.querySelectorAll('.dock-btn').forEach((b) => {
        const on = b === btn;
        setClass(b, 'active', on);
        b.setAttribute('aria-selected', String(on));
    });

    renderPanelNow(tab);
    let incoming = null;
    document.querySelectorAll('.panel').forEach((p) => {
        const on = p.id === `panel-${tab}`;
        setClass(p, 'active', on);
        if (on) incoming = p;
    });
    window.scrollTo(0, state.scrollByTab[tab] || 0);
    setClass(document.body, 'is-scrolled', window.scrollY > 8);

    if (incoming && !REDUCED_MOTION) {
        const dir = TAB_ORDER.indexOf(tab) > TAB_ORDER.indexOf(from) ? 1 : -1;
        incoming.animate?.(
            [{ opacity: 0, transform: `translateX(${dir * 22}px)` }, { opacity: 1, transform: 'none' }],
            { duration: 340, easing: 'cubic-bezier(.22,1,.36,1)' },
        );
    }
    renderChrome();
    tickSlow();
}

/* ───────────── Hero dial ───────────── */

const dialState = { p: null, sweepTimer: null };
const balanceState = { str: null };

function setDial(pct) {
    const p = clamp(pct, 0, 100) / 100;
    const dial = $('hero-dial');
    const prev = dialState.p;
    const big = prev === null || Math.abs(p - prev) > 0.02;
    if (big && !REDUCED_MOTION) {
        dial.classList.add('is-sweeping');
        clearTimeout(dialState.sweepTimer);
        dialState.sweepTimer = setTimeout(() => dial.classList.remove('is-sweeping'), 1250);
    }
    // ~0.7° of dial: below that the motion is invisible and would only cost frames.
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
        el.animate?.(
            [{ opacity: 0, transform: 'translateY(38%)' }, { opacity: 1, transform: 'none' }],
            { duration: 520, easing: 'cubic-bezier(.22,1,.36,1)' },
        );
    }
    balanceState.str = str;
}

function renderHero(t, s) {
    const meta = activeMeta();
    const has = s.count > 0;
    setClass($('hero'), 'hidden', !has);
    setClass($('empty-state'), 'hidden', has);
    setClass($('wallets-head'), 'hidden', !has);
    if (!has) return;

    setBalance(s.bal);
    setText($('kpi-invault'), `+${formatAmountFixed(s.inVault, 6)}`);
    setText($('hero-orb-eyebrow'), s.ready > 0 ? (state.protocol === 'hot' ? 'Ready to claim' : 'Ready to harvest') : 'Balance');

    setDial(s.ready > 0 ? 100 : (s.soonest ? Math.max(0, s.soonest.m.fillPercent) : 0));

    const cap = $('hero-caption');
    let html;
    let ready = false;
    if (s.ready > 0) {
        ready = true;
        const manualOnly = s.readyAuto === 0;
        html = `${ico('i-sparkle')}<span><strong>${s.ready}</strong> ${s.ready === 1 ? 'vault is' : 'vaults are'} full${manualOnly ? ' · enable 24/7 to auto-claim' : ''}</span>`;
    } else if (s.soonest) {
        const at = t + s.soonest.m.remainingMs;
        html = `${ico('i-clock')}<span>${escapeHtml(s.soonest.w.name)} fills at <strong>${escapeHtml(formatClock(at))}</strong></span>`;
    } else {
        html = `${ico('i-sync')}<span>Syncing vaults with NEAR…</span>`;
    }
    if (!state.settings.watcherEnabled && s.auto > 0) {
        html = `${ico('i-pause')}<span>Autopilot paused · claims are manual</span>`;
        ready = false;
    }
    setHTML(cap, html);
    setClass(cap, 'is-ready', ready);

    setText($('kpi-rate'), formatAmount(s.rate, s.rate > 0 && s.rate < 0.1 ? 3 : 2));
    const nextChip = $('hero-next-chip');
    if (s.soonest) {
        setClass(nextChip, 'is-ready', s.soonest.m.isReady);
        setText($('hero-next-countdown'), s.soonest.m.isReady ? 'Ready' : formatDuration(s.soonest.m.remainingMs));
    } else {
        setClass(nextChip, 'is-ready', false);
        setText($('hero-next-countdown'), 'Syncing');
    }
    setText($('kpi-auto'), `${s.auto}/${s.count}`);

    const cta = $('hero-harvest-btn');
    setClass(cta, 'hidden', s.readyAuto === 0);
    if (s.readyAuto > 0) {
        setText($('hero-harvest-label'), s.readyAuto === 1 ? `${meta.verb} ready vault` : `${meta.verb} ${s.readyAuto} ready vaults`);
    }
}

function tickHeroStream() {
    const list = activeWallets();
    if (!list.length) return;
    const t = nowMs();
    let inVault = 0;
    for (const w of list) {
        const m = liveMetrics(w, t);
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
        const s = document.createElement('span');
        s.className = 'spark';
        host.appendChild(s);
        const ang = (i / n) * Math.PI * 2 + Math.random() * 0.4;
        const dist = 110 + Math.random() * 60;
        const x = Math.cos(ang) * dist;
        const y = Math.sin(ang) * dist;
        const sc = 0.5 + Math.random() * 0.9;
        const a = s.animate(
            [
                { transform: 'translate(0,0) scale(0.3)', opacity: 0 },
                { transform: `translate(${x * 0.25}px,${y * 0.25}px) scale(${sc})`, opacity: 1, offset: 0.18 },
                { transform: `translate(${x}px,${y}px) scale(${sc * 0.4})`, opacity: 0 },
            ],
            { duration: 1000 + Math.random() * 500, easing: 'cubic-bezier(.16,1,.3,1)' },
        );
        a.onfinish = () => s.remove();
    }
    dial.animate(
        [{ transform: 'scale(1)' }, { transform: 'scale(1.045)' }, { transform: 'scale(1)' }],
        { duration: 760, easing: 'cubic-bezier(.34,1.4,.64,1)' },
    );
}

/* ───────────── Wallet cards (keyed, patched in place) ───────────── */

const cardCache = new Map(); // id -> { el, sig, refs }
let cardsAnimateIn = true;

function resetWalletCards() {
    cardCache.clear();
    $('wallets-list').innerHTML = '';
    cardsAnimateIn = true;
}

function cardSig(w) {
    return [
        w.name, w.accountId, w.protocol, w.autoClaimEnabled, w.authMode, w.keyShredded, w.claiming,
        w.initialized, w.lastOutcome, w.lastVaultLevel, w.lastRatePerHour, w.lastCapacityMs,
    ].join('|');
}

function getWalletBadge(w, m) {
    if (w.claiming) return { cls: 'badge-gold', html: '<span class="live-dot"></span>Checking' };
    if (m?.isReady) return { cls: 'badge-aurora', html: `${ico('i-sparkle')}Ready` };
    if (w.autoClaimEnabled) {
        if (w.authMode === 'session' || w.keyShredded) return { cls: 'badge-accent', html: `${ico('i-bolt')}24/7` };
        return { cls: 'badge-gold', html: '<span class="live-dot"></span>Sealing' };
    }
    return { cls: 'badge-muted', html: 'Manual' };
}

function getWalletAlert(w) {
    if (w.claiming) {
        const importing = w.authMode === 'key' && !w.keyShredded;
        return { cls: 'is-warn', text: importing ? 'Sealing & shredding key…' : 'Checking vault on-device…' };
    }
    const out = (w.lastOutcome || '').trim();
    if (!out) return null;
    if (/error|timed out|failed|blocked|belongs to|rejected|not signed|locked|could not/i.test(out)) {
        return { cls: 'is-err', text: out.slice(0, 110) };
    }
    if (/retry|retrying|sealing|importing|queued|needs/i.test(out)) {
        return { cls: 'is-warn', text: out.slice(0, 110) };
    }
    return null;
}

function buildCardHtml(w) {
    const id = escapeHtml(w.id);
    const meta = metaOf(protoOf(w));
    const sym = meta.symbol;
    const alert = getWalletAlert(w);
    const levelBits = [];
    if (w.lastVaultLevel > 0) levelBits.push(`Lv ${w.lastVaultLevel}`);
    if (w.initialized) levelBits.push(`${formatAmount(w.lastRatePerHour || 0, (w.lastRatePerHour || 0) < 0.1 ? 4 : 3)} ${sym}/hr`);
    const maxVault = w.lastCapacityMs > 0 ? (w.lastRatePerHour || 0) * (w.lastCapacityMs / 3600000) : 0;
    const capDigits = maxVault < 1 ? 3 : 2;

    const gauge = w.initialized
        ? `<div class="w-gauge">
                <div class="w-row">
                    <span class="w-amt"><strong class="tnum" data-ref="amt">+0</strong> / ${escapeHtml(formatAmount(maxVault, capDigits))} ${sym}</span>
                    <span class="w-cd tnum" data-ref="cd"></span>
                </div>
                <div class="w-track">
                    <div class="w-clip"><div class="w-fill" data-ref="fill"></div></div>
                    <div class="w-rail" data-ref="rail"><span class="w-head"></span></div>
                </div>
                <div class="w-foot">
                    <span>${escapeHtml(levelBits.join(' · '))}</span>
                    <span class="w-sched" data-ref="sched"></span>
                </div>
           </div>`
        : `<div class="w-gauge" aria-label="Syncing vault"><div class="skel"></div><div class="skel is-short"></div></div>`;

    const alertHtml = alert
        ? `<div class="w-alert ${alert.cls}">${ico(alert.cls === 'is-err' ? 'i-alert' : 'i-clock')}<span>${escapeHtml(alert.text)}</span></div>`
        : '';

    const primary = w.autoClaimEnabled
        ? `<button class="btn btn-sm btn-ghost flex-1" type="button" data-action="claim-now" data-id="${id}" data-ref="primary" ${w.claiming ? 'disabled' : ''}>
               ${ico('i-bolt')}<span data-ref="primaryLabel">${w.claiming ? 'Checking…' : 'Check now'}</span>
           </button>`
        : `<button class="btn btn-sm btn-primary flex-1" type="button" data-action="open-enroll" data-id="${id}">
               ${ico('i-shield-check')}<span>Enable 24/7</span>
           </button>`;

    const planetCls = [w.autoClaimEnabled ? 'is-armed' : '', w.claiming ? 'is-busy' : ''].join(' ');

    return `
        <article class="wallet" data-wallet-card="${id}" data-id="${id}">
            <div class="w-top">
                ${planetHtml(w.name, w.accountId || w.id, planetCls)}
                <div class="w-id">
                    <h3 class="w-name">${escapeHtml(w.name)}</h3>
                    <button class="w-acct" type="button" data-action="copy-id" data-near-id="${escapeHtml(w.accountId)}" aria-label="Copy ${escapeHtml(w.accountId)}">
                        <span>${escapeHtml(w.accountId)}</span>${ico('i-copy')}
                    </button>
                </div>
                <span class="badge badge-muted" data-ref="badge"></span>
            </div>
            ${gauge}
            ${alertHtml}
            <div class="w-actions">
                ${primary}
                <button class="btn btn-sm btn-ghost" type="button" data-action="open-browser" data-id="${id}">${ico('i-browser')}<span>Vault</span></button>
                <button class="more-btn" type="button" data-action="menu" data-id="${id}" aria-label="More options for ${escapeHtml(w.name)}">${ico('i-more')}</button>
            </div>
        </article>`;
}

function createCard(w) {
    const tpl = document.createElement('template');
    tpl.innerHTML = buildCardHtml(w).trim();
    const el = tpl.content.firstElementChild;
    const refs = {};
    el.querySelectorAll('[data-ref]').forEach((n) => { refs[n.dataset.ref] = n; });
    return { el, refs, sig: cardSig(w) };
}

function updateCardLive(entry, w, t, { geometry = true } = {}) {
    const m = liveMetrics(w, t);
    const r = entry.refs;
    const badge = getWalletBadge(w, m);
    if (r.badge) {
        const cls = `badge ${badge.cls}`;
        if (r.badge.className !== cls) r.badge.className = cls;
        setHTML(r.badge, badge.html);
    }
    setClass(entry.el, 'is-ready', Boolean(m?.isReady));
    if (r.primary) {
        const hot = Boolean(m?.isReady) && !w.claiming;
        setClass(r.primary, 'btn-aurora', hot);
        setClass(r.primary, 'btn-ghost', !hot);
        setText(r.primaryLabel, w.claiming ? 'Checking…' : (hot ? `${metaOf(protoOf(w)).verb} now` : 'Check now'));
    }
    if (!m) return;

    const sym = metaOf(protoOf(w)).symbol;
    const capDigits = m.maxInVault < 1 ? 3 : 2;
    setText(r.amt, `+${formatAmount(m.estInVault, capDigits)}`);
    setText(r.cd, m.isReady ? 'Ready' : formatDuration(m.remainingMs));

    if (r.sched) {
        let html = '';
        let on = false;
        if (!w.autoClaimEnabled) html = 'Manual claims';
        else if (!state.settings.watcherEnabled) html = `${ico('i-pause')}Autopilot paused`;
        else if (w.claiming) { html = `${ico('i-sync')}Checking now`; on = true; }
        else if (w.scheduledClaimAtMs > t) { html = `${ico('i-clock')}Auto ${escapeHtml(formatClock(w.scheduledClaimAtMs))}`; on = true; }
        else if (m.isReady) { html = `${ico('i-bolt')}Auto-claim queued`; on = true; }
        else { html = `${ico('i-bolt')}Armed`; on = true; }
        setHTML(r.sched, html);
        setClass(r.sched, 'is-on', on);
    }

    if (geometry && r.fill) {
        // Move the bar only when the change is visible (~0.4% of the track) or the vault just
        // filled. Sub-pixel per-second nudges would keep the compositor animating forever.
        const p = clamp(m.fillPercent, 0, 100);
        const last = entry.lastP;
        if (last === undefined || Math.abs(p - last) >= 0.4 || (p >= 100) !== (last >= 100)) {
            entry.lastP = p;
            setStyle(r.fill, 'transform', `scaleX(${(p / 100).toFixed(4)})`);
            setStyle(r.rail, 'transform', `translateX(${(p - 100).toFixed(3)}%)`);
        }
    }
    void sym;
}

function renderWalletFilters(list, t) {
    const bar = $('wallets-filter-bar');
    setText($('wallets-count'), String(list.length));
    if (list.length < 2) {
        setClass(bar, 'hidden', true);
        state.walletFilter = 'all';
        return;
    }
    setClass(bar, 'hidden', false);
    const ready = list.filter((w) => liveMetrics(w, t)?.isReady).length;
    const auto = list.filter((w) => w.autoClaimEnabled).length;
    const counts = { all: list.length, ready, auto };
    const labels = { all: 'All', ready: 'Ready', auto: '24/7' };
    bar.querySelectorAll('.wallet-filter-chip').forEach((c) => {
        const f = c.dataset.filter;
        setClass(c, 'active', f === state.walletFilter);
        setHTML(c, `${labels[f]}<span class="n">${counts[f]}</span>`);
    });
}

function renderWallets(t = nowMs()) {
    syncProtocolChrome();
    const list = activeWallets();
    const summary = computeSummary(t);
    renderHero(t, summary);
    renderWalletFilters(list, t);

    const container = $('wallets-list');
    const filtered = list.filter((w) => {
        if (state.walletFilter === 'auto') return w.autoClaimEnabled;
        if (state.walletFilter === 'ready') return Boolean(liveMetrics(w, t)?.isReady);
        return true;
    });

    let emptyEl = container.querySelector('.empty-filter');
    if (list.length && !filtered.length) {
        if (!emptyEl) {
            emptyEl = document.createElement('div');
            emptyEl.className = 'empty-filter';
            container.appendChild(emptyEl);
        }
        emptyEl.textContent = state.walletFilter === 'ready' ? 'Nothing ready yet — vaults are still filling.' : 'No wallets match this filter.';
    } else if (emptyEl) {
        emptyEl.remove();
    }

    const seen = new Set();
    const fresh = [];
    let cursor = container.firstElementChild;
    filtered.forEach((w, i) => {
        let entry = cardCache.get(w.id);
        const sig = cardSig(w);
        if (!entry || entry.sig !== sig) {
            const built = createCard(w);
            if (entry) {
                // Keep the insertion cursor valid when swapping the node it points at.
                if (cursor === entry.el) cursor = built.el;
                entry.el.replaceWith(built.el);
            } else {
                fresh.push({ entry: built, w, i });
            }
            entry = built;
            cardCache.set(w.id, entry);
        }
        seen.add(w.id);
        if (entry.el !== cursor) container.insertBefore(entry.el, cursor);
        else cursor = cursor.nextElementSibling;
        if (!fresh.some((f) => f.entry === entry)) updateCardLive(entry, w, t);
    });
    for (const [id, entry] of cardCache) {
        if (!seen.has(id)) {
            entry.el.remove();
            cardCache.delete(id);
        }
    }

    if (fresh.length) {
        const animateIn = cardsAnimateIn && !REDUCED_MOTION;
        for (const f of fresh) {
            updateCardLive(f.entry, f.w, t, { geometry: false });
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
            const now2 = nowMs();
            for (const f of fresh) {
                updateCardLive(f.entry, f.w, now2);
                setTimeout(() => f.entry.el.classList.remove('is-intro'), 1300);
            }
        }));
    }
    cardsAnimateIn = false;
}

function tickWalletCards(t) {
    for (const w of activeWallets()) {
        const entry = cardCache.get(w.id);
        if (entry) updateCardLive(entry, w, t);
    }
    renderHero(t, computeSummary(t));
}

/* Long-press a card → options */
function setupLongPress() {
    const list = $('wallets-list');
    let timer = null;
    let start = null;
    let card = null;
    let fired = false;
    const cancel = () => {
        clearTimeout(timer);
        timer = null;
        if (card) card.classList.remove('is-pressed');
        card = null;
    };
    list.addEventListener('pointerdown', (e) => {
        const c = e.target.closest('.wallet');
        if (!c || e.target.closest('button')) return;
        fired = false;
        card = c;
        start = { x: e.clientX, y: e.clientY };
        c.classList.add('is-pressed');
        timer = setTimeout(() => {
            const w = state.wallets.find((x) => x.id === c.dataset.id);
            cancel();
            if (w) {
                fired = true;
                haptic('medium');
                openWalletMenu(w);
            }
        }, 460);
    });
    list.addEventListener('pointermove', (e) => {
        if (timer && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel();
    });
    list.addEventListener('pointerup', cancel);
    list.addEventListener('pointercancel', cancel);
    list.addEventListener('pointerleave', cancel);
    list.addEventListener('contextmenu', (e) => e.preventDefault());
    list.addEventListener('click', (e) => {
        if (fired) {
            e.stopPropagation();
            fired = false;
        }
    }, true);
}

/* ───────────── Autopilot panel ───────────── */

const jitterCache = new Map();

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/* Mirrors Jitter.naturalRandomMs in Kotlin so the chart shows the real distribution. */
function jitterDistribution(minSec, maxSec) {
    const key = `${minSec}:${maxSec}`;
    if (jitterCache.has(key)) return jitterCache.get(key);
    const lo = Math.max(30, minSec);
    const hi = Math.max(lo + 30, maxSec);
    const span = hi - lo;
    const rnd = mulberry32(0xec11 + minSec * 31 + maxSec);
    const N = 14000;
    const BINS = 72;
    const bins = new Array(BINS).fill(0);
    const samples = new Float64Array(N);
    for (let i = 0; i < N; i++) {
        let v;
        if (rnd() * 100 < 20) {
            v = lo + span * 0.45 + rnd() * span * 0.55;
        } else {
            const a = rnd() * span;
            const b = rnd() * span * 0.75;
            v = lo + Math.min(span, (a + b) / 2);
        }
        samples[i] = v;
        const bi = Math.min(BINS - 1, Math.floor((v / JITTER_AXIS_SEC) * BINS));
        bins[bi] += 1;
    }
    const k = [1, 3, 6, 9, 6, 3, 1];
    const half = (k.length - 1) / 2;
    const smooth = bins.map((_, i) => {
        let acc = 0;
        let wsum = 0;
        for (let j = -half; j <= half; j++) {
            const v = bins[i + j];
            if (v === undefined) continue;
            acc += v * k[j + half];
            wsum += k[j + half];
        }
        return acc / wsum;
    });
    const sorted = Array.from(samples).sort((a, b) => a - b);
    const out = { lo, hi, bins: smooth, median: sorted[Math.floor(N / 2)] };
    jitterCache.set(key, out);
    return out;
}

function jitterChartSvg(d) {
    const W = 320;
    const H = 92;
    const base = 78;
    const max = Math.max(...d.bins) || 1;
    const step = W / (d.bins.length - 1);
    const pts = d.bins.map((v, i) => [i * step, base - (v / max) * 62]);
    let line = `M0 ${base}`;
    pts.forEach(([x, y]) => { line += ` L${x.toFixed(1)} ${y.toFixed(1)}`; });
    const area = `${line} L${W} ${base} Z`;
    const xOf = (sec) => clamp((sec / JITTER_AXIS_SEC) * W, 0, W);
    const mx = xOf(d.median);
    const my = (() => {
        const idx = Math.round(mx / step);
        return pts[clamp(idx, 0, pts.length - 1)][1];
    })();
    const ticks = [0, 15, 30, 45].map((m) => {
        const x = xOf(m * 60);
        const anchor = m === 0 ? 'start' : m === 45 ? 'end' : 'middle';
        return `<text x="${x.toFixed(1)}" y="${H}" font-size="11" fill="rgba(220,227,243,.54)" text-anchor="${anchor}" font-weight="600">${m}m</text>`;
    }).join('');
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <line x1="0" y1="${base}" x2="${W}" y2="${base}" stroke="rgba(255,255,255,.08)" />
        <rect x="${xOf(d.lo).toFixed(1)}" y="8" width="${Math.max(1, xOf(d.hi) - xOf(d.lo)).toFixed(1)}" height="${base - 8}" fill="rgba(94,233,176,.045)" />
        <path d="${area}" fill="url(#gAreaAurora)" />
        <path d="${line}" fill="none" stroke="#5ee9b0" stroke-width="1.8" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
        <line x1="${mx.toFixed(1)}" y1="${my.toFixed(1)}" x2="${mx.toFixed(1)}" y2="${base}" stroke="rgba(203,251,229,.5)" stroke-dasharray="2 3" vector-effect="non-scaling-stroke" />
        <circle cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="3.6" fill="#ffffff" stroke="#5ee9b0" stroke-width="2" vector-effect="non-scaling-stroke" />
        ${ticks}
    </svg>`;
}

const fmtMin = (sec) => {
    const m = sec / 60;
    return m < 10 ? `${(Math.round(m * 10) / 10).toString()}m` : `${Math.round(m)}m`;
};

function renderEngine(t = nowMs()) {
    const s = state.settings;
    const h = state.systemHealth;
    const armed = state.wallets.filter((w) => w.autoClaimEnabled).length;

    setSwitch($('engine-toggle-watcher-btn'), s.watcherEnabled);
    setClass($('engine-orbit'), 'is-live', s.watcherEnabled);
    setText($('watcher-sub-label'), s.watcherEnabled
        ? (armed ? `Watching ${plural(armed, 'armed wallet')} · MOON + HOT` : 'On · arm a wallet to start claiming')
        : 'Paused · claims are manual');

    renderEngineNext(t);

    const checks = [
        ['perm-battery-row', h.batteryUnrestricted],
        ['perm-notif-row', h.notificationsGranted],
        ['perm-alarm-row', h.exactAlarmsAllowed],
    ];
    let ok = 0;
    for (const [id, on] of checks) {
        setClass($(id), 'is-ok', Boolean(on));
        $(id).querySelector('.check-ico').innerHTML = ico(on ? 'i-check' : ($(id).dataset.icon || 'i-alert'));
        if (on) ok += 1;
    }
    const rc = $('readiness-count');
    setText(rc, ok === 3 ? 'All set' : `${ok}/3 ready`);
    setClass(rc, 'is-aurora', ok === 3);
    setClass(rc, 'is-gold', ok < 3);

    // Human delay
    const presets = Array.from(document.querySelectorAll('.jitter-chip'));
    const idx = presets.findIndex((c) => Number(c.dataset.min) === s.jitterMinSec && Number(c.dataset.max) === s.jitterMaxSec);
    setSeg($('jitter-seg'), idx);
    const d = jitterDistribution(s.jitterMinSec, s.jitterMaxSec);
    setText($('jitter-vis-range'), `${fmtMin(d.lo)}–${fmtMin(d.hi)}`);
    setText($('jitter-min-label'), fmtMin(d.lo));
    setText($('jitter-max-label'), fmtMin(d.hi));
    setText($('jitter-peak-label'), `~${fmtMin(d.median)}`);
    setHTML($('jitter-chart'), jitterChartSvg(d));

    // Sleep hours
    const pad = (hr) => `${String(hr ?? 0).padStart(2, '0')}:00`;
    setText($('quiet-hours-title'), s.quietHoursEnabled
        ? `Pausing ${pad(s.quietStartHour)}–${pad(s.quietEndHour)} · claims resume after`
        : `Off · would pause ${pad(s.quietStartHour)}–${pad(s.quietEndHour)}`);
    setSwitch($('quiet-toggle-btn'), s.quietHoursEnabled);
    setClass($('day-track'), 'is-off', !s.quietHoursEnabled);
    renderDayTrack(s.quietStartHour, s.quietEndHour);
    const qp = Array.from(document.querySelectorAll('.quiet-preset-chip'));
    setSeg($('quiet-hours-presets'), qp.findIndex((c) => Number(c.dataset.start) === s.quietStartHour && Number(c.dataset.end) === s.quietEndHour));
    setClass($('quiet-hours-presets'), 'hidden', !s.quietHoursEnabled);

    renderLogs();
}

function renderEngineNext(t) {
    const s = state.settings;
    const box = $('engine-next');
    const best = nextScheduled(t);
    if (!s.watcherEnabled) {
        setText($('engine-next-time'), 'Paused');
        setText($('engine-next-in'), '');
        setHTML($('engine-next-who'), 'Turn on 24/7 to resume automatic claims');
    } else if (!best) {
        setText($('engine-next-time'), '—');
        setText($('engine-next-in'), '');
        setHTML($('engine-next-who'), 'No armed wallets yet · enable 24/7 on a wallet');
    } else {
        const due = best.at <= t;
        setText($('engine-next-time'), due ? 'Due now' : formatClock(best.at));
        setText($('engine-next-in'), due ? '' : `in ${formatDuration(best.at - t)}`);
        const meta = metaOf(protoOf(best.w));
        setHTML($('engine-next-who'), `${ico(meta.icon)}<span>${escapeHtml(best.w.name)} · ${meta.symbol}</span>`);
    }
    void box;
}

function renderDayTrack(start, end) {
    const a = $('day-window');
    const b = $('day-window-b');
    const pct = (hr) => `${((hr / 24) * 100).toFixed(3)}%`;
    if (start === end) {
        setClass(a, 'hidden', true);
        setClass(b, 'hidden', true);
    } else if (start < end) {
        setClass(a, 'hidden', false);
        setClass(b, 'hidden', true);
        setStyle(a, 'left', pct(start));
        setStyle(a, 'width', pct(end - start));
    } else {
        setClass(a, 'hidden', false);
        setClass(b, 'hidden', false);
        setStyle(a, 'left', pct(start));
        setStyle(a, 'width', pct(24 - start));
        setStyle(b, 'left', '0%');
        setStyle(b, 'width', pct(end));
    }
    const d = new Date(nowMs());
    setStyle($('day-now'), 'left', `${(((d.getHours() + d.getMinutes() / 60) / 24) * 100).toFixed(2)}%`);
}

function renderLogs() {
    const all = state.logs;
    const issues = all.filter((l) => l.level === 'warn' || l.level === 'error');
    setText($('log-count-pill'), `${plural(all.length, 'event')}${issues.length ? ` · ${issues.length} issue${issues.length === 1 ? '' : 's'}` : ''}`);
    document.querySelectorAll('.log-filter').forEach((c) => setClass(c, 'active', c.dataset.log === state.logFilter));
    const list = state.logFilter === 'issues' ? issues : all;
    const box = $('engine-log-box');
    if (!list.length) {
        setHTML(box, `<div class="log-line"><i></i><span class="log-time">--:--</span><span class="log-msg">${state.logFilter === 'issues' ? 'No warnings or errors' : 'Engine idle'}</span></div>`);
        return;
    }
    setHTML(box, list.slice(0, 80).map((l) => `
        <div class="log-line ${escapeHtml(l.level)}">
            <i></i>
            <span class="log-time">${escapeHtml(formatClock(l.atMs))}</span>
            <span class="log-msg"><span class="log-src">${escapeHtml(l.source)}</span>${escapeHtml(l.message)}</span>
        </div>`).join(''));
}

/* ───────────── Activity panel ───────────── */

function claimsByDay(claims, days, t) {
    const out = [];
    const start = new Date(t);
    start.setHours(0, 0, 0, 0);
    for (let i = days - 1; i >= 0; i--) {
        const d = new Date(start);
        d.setDate(d.getDate() - i);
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

function buildActivityChart(claims, wallets, isHot, t) {
    const W = 320;
    const H = 128;
    const base = 100;
    const days = claimsByDay(claims, 7, t);
    const weekCount = days.reduce((a, d) => a + d.count, 0);
    const barFill = isHot ? 'url(#gBarHot)' : 'url(#gBarMoon)';
    const strong = isHot ? '#ffb768' : '#b9c5ff';

    if (weekCount > 0) {
        const max = Math.max(0.0001, ...days.map((d) => d.total));
        const col = W / 7;
        const bw = Math.min(26, col * 0.56);
        const bars = days.map((d, i) => {
            const isToday = i === 6;
            const hgt = d.total > 0 ? Math.max(6, (d.total / max) * 72) : 3;
            const x = i * col + (col - bw) / 2;
            const y = base - hgt;
            const label = d.date.toLocaleDateString([], { weekday: 'narrow' });
            const val = d.total > 0
                ? `<text x="${(x + bw / 2).toFixed(1)}" y="${(y - 6).toFixed(1)}" font-size="9.5" font-weight="700" fill="${isToday ? '#ffffff' : 'rgba(235,240,252,.7)'}" text-anchor="middle">${escapeHtml(formatAmount(d.total, d.total < 1 ? 2 : 1))}</text>`
                : '';
            return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${hgt.toFixed(1)}" rx="${Math.min(7, bw / 2).toFixed(1)}" fill="${d.total > 0 ? barFill : 'rgba(255,255,255,.08)'}" opacity="${isToday || d.total === 0 ? 1 : 0.62}" />
                ${val}
                <text x="${(x + bw / 2).toFixed(1)}" y="${H - 8}" font-size="10" font-weight="700" fill="${isToday ? strong : 'rgba(220,227,243,.34)'}" text-anchor="middle">${isToday ? 'Today' : escapeHtml(label)}</text>`;
        }).join('');
        return {
            title: 'Claimed · last 7 days',
            svg: `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line x1="0" y1="${base}" x2="${W}" y2="${base}" stroke="rgba(255,255,255,.08)" />${bars}</svg>`,
        };
    }

    const rate = wallets.reduce((acc, x) => acc + (x.initialized ? (x.lastRatePerHour || 0) : 0), 0);
    if (rate <= 0) {
        return {
            title: 'Est. 24h yield',
            svg: `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
                <path d="M8 ${base - 6} C 110 ${base - 14}, 200 ${base - 40}, ${W - 8} ${base - 70}" fill="none" stroke="rgba(255,255,255,.16)" stroke-width="2" stroke-dasharray="4 5" vector-effect="non-scaling-stroke" />
                <line x1="0" y1="${base}" x2="${W}" y2="${base}" stroke="rgba(255,255,255,.08)" />
                <text x="${W / 2}" y="${base - 36}" font-size="11" font-weight="600" fill="rgba(220,227,243,.4)" text-anchor="middle">Projection appears after the first sync</text>
            </svg>`,
        };
    }

    const area = isHot ? 'url(#gAreaHot)' : 'url(#gAreaMoon)';
    const pts = [0, 6, 12, 18, 24].map((hr) => ({ x: 14 + (hr / 24) * (W - 28), y: base - (hr / 24) * 70, hr, val: rate * hr }));
    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    const fillPath = `${line} L${pts[4].x.toFixed(1)} ${base} L${pts[0].x.toFixed(1)} ${base} Z`;
    const dots = pts.map((p) => `
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.4" fill="#0b0d15" stroke="${strong}" stroke-width="2" />
        ${p.hr ? `<text x="${p.x.toFixed(1)}" y="${(p.y - 9).toFixed(1)}" font-size="9.5" font-weight="700" fill="rgba(235,240,252,.75)" text-anchor="middle">+${escapeHtml(formatAmount(p.val, p.val < 2 ? 2 : 1))}</text>` : ''}
        <text x="${p.x.toFixed(1)}" y="${H - 8}" font-size="10" font-weight="700" fill="rgba(220,227,243,.34)" text-anchor="middle">${p.hr}h</text>`).join('');
    return {
        title: 'Est. 24h yield',
        svg: `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path d="${fillPath}" fill="${area}" /><path d="${line}" fill="none" stroke="${strong}" stroke-width="2.2" stroke-linecap="round" /><line x1="0" y1="${base}" x2="${W}" y2="${base}" stroke="rgba(255,255,255,.08)" />${dots}</svg>`,
    };
}

function renderHistory(t = nowMs()) {
    const isHot = state.protocol === 'hot';
    const meta = activeMeta();
    const sym = meta.symbol;
    const wallets = activeWallets();
    const claims = activeClaims().slice().sort((a, b) => b.harvestedAtMs - a.harvestedAtMs);

    const totalClaimed = claims.reduce((sum, c) => sum + (Number.isFinite(c.claimedMoon) ? c.claimedMoon : 0), 0);
    const estDaily = wallets.reduce((sum, w) => sum + (w.initialized ? (w.lastRatePerHour || 0) * 24 : 0), 0);

    setText($('activity-head-title'), 'Activity');
    setText($('act-daily-yield'), formatAmount(estDaily, estDaily > 0 && estDaily < 2 ? 2 : 1));
    setText($('act-total-claimed'), `${formatAmount(totalClaimed, 2)} ${sym}`);
    setText($('act-claim-count'), plural(claims.length, 'claim'));

    const chart = buildActivityChart(claims, wallets, isHot, t);
    setText($('activity-chart-caption'), chart.title === 'Est. 24h yield' ? 'Projected · next 24 hours' : chart.title);
    setHTML($('activity-chart-svg'), chart.svg);

    const list = $('history-list');
    if (!claims.length) {
        setHTML(list, `<div class="empty-list"><strong>No harvests yet</strong>Verified ${sym} claims land here automatically — on-chain checked.</div>`);
        return;
    }

    const LIMIT = 120;
    const groups = [];
    let current = null;
    for (const c of claims.slice(0, LIMIT)) {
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
            <div class="day-label"><span>${escapeHtml(g.label)}</span><span class="tnum">+${escapeHtml(formatAmount(g.total, 2))} ${sym}</span></div>
            <div class="day-rows">
                ${g.rows.map((c) => {
                    const how = HOW_LABELS[c.how] || { label: 'Verified', chain: false };
                    const gain = Number.isFinite(c.claimedMoon) ? `+${formatAmount(c.claimedMoon, 3)}` : '✓';
                    return `
                    <div class="claim-row">
                        ${planetHtml(c.walletName, c.accountId || c.walletId, 'is-sm')}
                        <div class="claim-main">
                            <div class="claim-name">${escapeHtml(c.walletName)}</div>
                            <div class="claim-meta"><span class="tnum">${escapeHtml(formatClock(c.harvestedAtMs))}</span><span class="how-chip ${how.chain ? 'is-chain' : ''}">${escapeHtml(how.label)}</span></div>
                        </div>
                        <div class="claim-gain tnum">${escapeHtml(gain)}<small>${sym}</small></div>
                    </div>`;
                }).join('')}
            </div>
        </section>`).join('') + (claims.length > LIMIT ? `<p class="list-foot">Showing latest ${LIMIT} of ${claims.length} claims</p>` : ''));
}

/* ───────────── Security panel ───────────── */

function renderSecurity() {
    const sec = state.security || {};
    const integrityOk = sec.apkSignatureValid !== false && !sec.debuggerAttached;
    const pill = $('sec-status-pill');
    const dial = $('sec-shield-dial');
    const shieldOn = state.settings.screenShieldEnabled !== false;
    const devSecure = sec.deviceSecure === true;
    const bioOn = devSecure && state.settings.biometricLockEnabled !== false;

    const layers = [
        { on: Boolean(sec.keystoreLevel), label: 'Hardware keystore' },
        { on: integrityOk, label: 'App integrity' },
        { on: Boolean(state.systemHealth.multiProfileSupported), label: 'Isolated vaults' },
        { on: sec.userCasBlocked !== false, label: 'No proxy CAs' },
        { on: shieldOn, label: 'Screen shield' },
        { on: bioOn, label: 'Biometric lock' },
    ];
    const active = layers.filter((l) => l.on).length;
    // The badge must agree with the ring: integrity/root first, then how many layers are on.
    if (!integrityOk) {
        pill.className = 'badge badge-rose';
        setHTML(pill, `${ico('i-alert')}Alert`);
    } else if (sec.rootDetected) {
        pill.className = 'badge badge-gold';
        setHTML(pill, `${ico('i-alert')}Root flag`);
    } else if (active < 5) {
        pill.className = 'badge badge-gold';
        setHTML(pill, `${ico('i-shield')}Partial`);
    } else {
        pill.className = 'badge badge-aurora';
        setHTML(pill, `${ico('i-shield-check')}Protected`);
    }
    setText($('sec-keystore-title'), sec.keystoreLevel || 'Hardware Keystore');
    const shredded = sec.shreddedVaultCount || 0;
    setText($('sec-posture-label'), `${active} of 6 layers active${shredded ? ` · ${shredded} key${shredded === 1 ? '' : 's'} shredded` : ' · local only'}`);
    setStyle($('sec-score-ring'), 'stroke-dashoffset', `${(SCORE_C * (1 - active / 6)).toFixed(2)}px`);
    setClass(dial, 'is-alert', !integrityOk);
    setClass(dial, 'is-warn', integrityOk && (sec.rootDetected || active < 5));
    setHTML($('sec-layer-grid'), layers.map((l) => `<li class="layer ${l.on ? 'is-on' : ''}">${ico(l.on ? 'i-check' : 'i-x')}<span>${l.label}</span></li>`).join(''));
    setClass($('sec-root-row'), 'hidden', !sec.rootDetected);

    setSwitch($('sec-screen-shield-btn'), shieldOn);
    const bioBtn = $('sec-bio-lock-btn');
    setSwitch(bioBtn, bioOn);
    bioBtn.disabled = !devSecure;
    setText($('sec-bio-lock-sub'), devSecure ? 'Fingerprint or PIN to open vaults' : 'Requires an Android screen lock');
    setClass($('sec-set-lock-row'), 'hidden', devSecure);
    $('sec-lock-now-btn').disabled = !devSecure;

    const rpc = (state.settings.rpcUrl || 'https://free.rpc.fastnear.com').trim();
    const input = $('set-rpc-url');
    if (document.activeElement !== input) input.value = rpc;
    setText($('rpc-active-label'), RPC_LABELS[rpc] || rpc.replace(/^https?:\/\//, '').slice(0, 34));
    const chips = Array.from(document.querySelectorAll('.rpc-chip'));
    setSeg($('rpc-seg'), chips.findIndex((c) => c.dataset.rpc === rpc));

    setText($('sec-cert'), sec.certSha256Short ? `· cert ${sec.certSha256Short}` : '');
}

/* ───────────── In-app updates ─────────────
   Native finds, downloads, verifies and installs releases (AppUpdater.kt). This side only shows
   state.update and calls bridge methods that take no URLs or files, so the page can never choose
   what gets installed. Release notes are untrusted text: rendered with DOM nodes, never innerHTML. */

const UPDATE_BUSY = new Set(['needs_permission', 'downloading', 'verifying', 'waiting', 'installing', 'confirming']);
// Release-note sections written for people installing by hand; the in-app updater does those steps.
const NOTES_SKIP_RE = /^(install(ing)?|verify( the download)?|checksums?|downloads?)\b/i;

const isUpdateBusy = (u = state.update) => UPDATE_BUSY.has(u?.status);

function formatBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCheckedAgo(ms, t = Date.now()) {
    if (!ms) return 'not checked yet';
    const min = Math.floor(Math.max(0, t - ms) / 60000);
    if (min < 1) return 'checked just now';
    if (min < 60) return `checked ${min} min ago`;
    const h = Math.floor(min / 60);
    if (h < 24) return `checked ${h} h ago`;
    return `checked ${new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
}

function formatReleaseDate(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const opts = d.getFullYear() === new Date().getFullYear()
        ? { month: 'short', day: 'numeric' }
        : { year: 'numeric', month: 'short', day: 'numeric' };
    return d.toLocaleDateString([], opts);
}

/** **bold**, __bold__ and `code` as elements; links keep only their text. */
function appendInline(parent, text) {
    const plain = String(text).replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
    const re = /\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`/g;
    let last = 0;
    let m;
    while ((m = re.exec(plain))) {
        if (m.index > last) parent.appendChild(document.createTextNode(plain.slice(last, m.index)));
        const node = document.createElement(m[3] !== undefined ? 'code' : 'strong');
        node.textContent = m[1] ?? m[2] ?? m[3];
        parent.appendChild(node);
        last = re.lastIndex;
    }
    if (last < plain.length) parent.appendChild(document.createTextNode(plain.slice(last)));
}

/** A small Markdown subset (headings, bullets, paragraphs) → DOM. Tables and rules are dropped. */
function renderReleaseNotes(el, md) {
    const frag = document.createDocumentFragment();
    let list = null;
    let para = null;
    let skipping = false;
    let pendingHead = null;
    let blocks = 0;
    const startBlock = (tag) => {
        if (pendingHead) {
            const h = document.createElement('h4');
            h.textContent = pendingHead;
            frag.appendChild(h);
            pendingHead = null;
        }
        blocks += 1;
        return frag.appendChild(document.createElement(tag));
    };
    for (const raw of String(md || '').replace(/\r\n?/g, '\n').split('\n')) {
        const line = raw.trim();
        const head = /^#{1,6}\s+(.+)$/.exec(line);
        if (head) {
            list = null;
            para = null;
            const title = head[1].replace(/[*_`#]/g, '').trim();
            skipping = NOTES_SKIP_RE.test(title);
            pendingHead = skipping ? null : title; // shown only if content follows
            continue;
        }
        if (skipping) continue;
        if (!line || /^(\||-{3,}|\*{3,}|_{3,}|```)/.test(line)) {
            list = null;
            para = null;
            continue;
        }
        const bullet = /^(?:[-*+]|\d{1,2}[.)])\s+(.+)$/.exec(line);
        if (bullet) {
            if (!list) list = startBlock('ul');
            appendInline(list.appendChild(document.createElement('li')), bullet[1]);
            para = null;
            continue;
        }
        list = null;
        if (para) para.appendChild(document.createTextNode(' '));
        else para = startBlock('p');
        appendInline(para, line);
    }
    el.textContent = '';
    if (blocks) {
        el.appendChild(frag);
    } else {
        const p = document.createElement('p');
        p.textContent = 'Fixes and improvements.';
        el.appendChild(p);
    }
}

function updateCopy(u) {
    const v = u.available?.version || '';
    const pct = Math.round(clamp(Number(u.progress) || 0, 0, 1) * 100);
    switch (u.status) {
        case 'needs_permission':
            return { banner: 'Allow Eclipse to update', sub: 'Turn on “Allow from this source”, then come back', tag: 'Permission needed', go: 'Waiting for permission…', warn: true };
        case 'downloading':
            return { banner: `Downloading Eclipse ${v}`, sub: `${pct}% · verified before install`, tag: 'Updating', go: `Downloading ${pct}%` };
        case 'verifying':
            return { banner: `Verifying Eclipse ${v}`, sub: 'Checking the checksum and signing key', tag: 'Updating', go: 'Verifying…' };
        case 'waiting':
            return { banner: `Eclipse ${v} is ready to install`, sub: 'Waiting for a running claim to finish', tag: 'Updating', go: 'Finishing a claim…' };
        case 'installing':
            return { banner: `Installing Eclipse ${v}`, sub: 'Eclipse closes for a moment while Android installs it', tag: 'Installing', go: 'Installing…' };
        case 'confirming':
            return { banner: 'Confirm the update', sub: 'Android is asking you to approve it', tag: 'Almost done', go: 'Continue' };
        case 'error':
            return { banner: 'The update didn’t finish', sub: u.error || 'Tap to try again', tag: 'Update stopped', go: 'Try again', warn: true };
        default: {
            const size = formatBytes(u.available?.sizeBytes);
            return { banner: `Eclipse ${v} is available`, sub: `See what’s new${size ? ` · ${size}` : ''}`, tag: 'New version', go: 'Update now' };
        }
    }
}

function renderUpdate() {
    const u = state.update || {};
    const busy = isUpdateBusy(u);
    const avail = u.enabled ? u.available : null;
    const copy = updateCopy(u);
    const pct = clamp(Number(u.progress) || 0, 0, 1);

    // Banner: a new version (until "Later"), an update in flight, or one that stopped.
    const banner = $('update-banner');
    const show = Boolean(u.enabled && (busy || u.status === 'error' || (avail && avail.version !== u.dismissedVersion)));
    setClass(banner, 'hidden', !show);
    if (show) {
        setText($('update-banner-title'), copy.banner);
        setText($('update-banner-sub'), copy.sub);
        setClass(banner, 'is-busy', busy && u.status !== 'confirming' && u.status !== 'needs_permission');
        setClass(banner, 'is-warn', Boolean(copy.warn));
        const fill = u.status === 'downloading' ? pct : (busy ? 1 : 0);
        setStyle($('update-banner-fill'), 'transform', `scaleX(${fill.toFixed(3)})`);
    }

    renderUpdateCard(u);
    renderUpdateSheet(u, copy, pct);
}

function renderUpdateCard(u = state.update || {}) {
    const busy = isUpdateBusy(u);
    const avail = u.enabled ? u.available : null;
    const version = u.currentVersion || '—';
    let pillCls = 'badge badge-aurora';
    let pillHtml = `${ico('i-check')}Up to date`;
    let sub = `Version ${version} · ${formatCheckedAgo(u.lastCheckedAtMs)}`;
    if (!u.enabled) {
        pillCls = 'badge badge-muted';
        pillHtml = 'Off';
        sub = `Version ${version} · updates are off in this build`;
    } else if (u.status === 'checking') {
        pillCls = 'badge badge-muted';
        pillHtml = `${ico('i-sync', 'is-spinning')}Checking`;
    } else if (busy) {
        pillCls = 'badge badge-accent';
        pillHtml = `${ico('i-download')}Updating`;
    } else if (u.status === 'error') {
        pillCls = 'badge badge-gold';
        pillHtml = `${ico('i-alert')}Stopped`;
    } else if (avail) {
        pillHtml = `${ico('i-sparkle')}${escapeHtml(avail.version)} ready`;
    } else if (!u.lastCheckedAtMs) {
        pillCls = 'badge badge-muted';
        pillHtml = 'Not checked';
    }
    const pill = $('upd-pill');
    if (pill.className !== pillCls) pill.className = pillCls;
    setHTML(pill, pillHtml);
    setText($('upd-sub'), sub);
    setClass($('upd-tile'), 'is-aurora', Boolean(avail) || busy);
    $('upd-check-btn').disabled = !u.enabled || u.status === 'checking' || busy;
    setClass($('upd-open-btn'), 'hidden', !(avail || busy || (u.enabled && u.status === 'error')));
    setText($('upd-open-label'), busy ? 'View progress' : 'View update');
}

function renderUpdateSheet(u, copy, pct) {
    const avail = u.available;
    const busy = isUpdateBusy(u);

    const tag = $('update-sheet-tag');
    setText(tag, copy.tag);
    setClass(tag.parentElement, 'is-warn', Boolean(copy.warn));
    setText($('update-sheet-version'), avail?.version || u.currentVersion || '');
    const date = formatReleaseDate(avail?.publishedAtMs);
    const size = formatBytes(avail?.sizeBytes);
    setText($('update-sheet-sub'), [date && `Released ${date}`, size, u.currentVersion && `you have ${u.currentVersion}`].filter(Boolean).join(' · '));

    const notesEl = $('update-notes');
    const notes = avail?.notes || '';
    if (notesEl.__notes !== notes) {
        notesEl.__notes = notes;
        renderReleaseNotes(notesEl, notes);
    }

    // Steps: which one is running (everything before it is done).
    const stage = { downloading: 0, verifying: 1, waiting: 2, installing: 2, confirming: 2 }[u.status];
    document.querySelectorAll('#update-steps .ustep').forEach((li, i) => {
        setClass(li, 'is-active', stage === i);
        setClass(li, 'is-done', stage !== undefined && stage > i);
    });
    const downloading = u.status === 'downloading';
    const total = avail?.sizeBytes || 0;
    setText($('ustep-download-pct'), downloading ? `${Math.round(pct * 100)}%` : '');
    setText($('ustep-download-meta'), downloading && total
        ? `${formatBytes(Math.max(1, pct * total))} of ${formatBytes(total)}`
        : 'From the project’s GitHub releases');
    setStyle($('ustep-download-fill'), 'transform', `scaleX(${pct.toFixed(3)})`);
    const installMeta = {
        waiting: 'Starts as soon as the running claim finishes',
        installing: 'Android is installing it now',
        confirming: 'Approve it in Android’s dialog',
    }[u.status] || 'Android swaps in the new version';
    setText($('ustep-install-meta'), installMeta);

    let note = '';
    let kind = '';
    if (u.status === 'error') {
        note = u.error || 'The update stopped.';
        kind = 'is-error';
    } else if (u.status === 'confirming') {
        note = 'Closed Android’s update screen? Tap Continue to bring it back.';
        kind = 'is-warn';
    } else if (u.status === 'installing') {
        note = 'Eclipse closes for a moment while Android installs the update. Your wallets, keys and settings stay.';
    } else if (!busy && avail && !u.canInstall) {
        note = 'First time only: Android asks you to allow updates from Eclipse. Turn it on, then come back here.';
        kind = 'is-warn';
    }
    const noteEl = $('update-note');
    setClass(noteEl, 'hidden', !note);
    setClass(noteEl, 'is-warn', kind === 'is-warn');
    setClass(noteEl, 'is-error', kind === 'is-error');
    setAttr(noteEl.querySelector('use'), 'href', kind ? '#i-alert' : '#i-shield-check');
    setText($('update-note-text'), note);

    setText($('update-go-label'), copy.go);
    $('update-go-btn').disabled = busy && u.status !== 'confirming';
    setText($('update-later-btn'), busy ? 'Hide' : 'Later');
    setClass($('update-page-btn'), 'hidden', !u.enabled);
}

function openUpdateSheet() {
    const u = state.update || {};
    if (!u.enabled) return;
    if (!u.available && !isUpdateBusy(u) && u.status !== 'error') {
        showToast('You’re on the latest version');
        return;
    }
    renderUpdate();
    openSheet('update-sheet');
    haptic('light');
}

function closeUpdateSheet() { closeSheet('update-sheet'); }

function startOrContinueUpdate() {
    const u = state.update || {};
    haptic('medium');
    const br = native();
    if (u.status === 'confirming') {
        br?.showUpdateConfirm?.();
        return;
    }
    if (isUpdateBusy(u)) return;
    if (!br?.startUpdate) {
        showToast('Updates install from inside the Android app', true);
        return;
    }
    handleBridgeResult(br.startUpdate());
}

function updateLater() {
    const u = state.update || {};
    if (!isUpdateBusy(u) && u.available?.version) {
        native()?.dismissUpdate?.(u.available.version);
        showToast('You can update any time from Security');
        refreshFromNative();
    }
    closeUpdateSheet();
}

function checkForUpdatesNow() {
    haptic('light');
    const br = native();
    if (br?.checkForUpdates) handleBridgeResult(br.checkForUpdates());
}

/** First launch of a freshly installed update: say so once, then tell native it was seen. */
function noteJustUpdated() {
    const from = state.update?.justUpdatedFrom;
    if (!from || state.updateNoticeShown) return;
    state.updateNoticeShown = true;
    const to = state.update.currentVersion;
    setTimeout(() => {
        showToast(to ? `Updated to Eclipse ${to}` : 'Eclipse updated');
        try { native()?.acknowledgeUpdateNotice?.(); } catch { /* optional */ }
    }, 1400);
}

/* ───────────── Sheets ───────────── */

// What had focus when each open sheet opened, so closing the sheet can hand focus back.
const sheetOpeners = new Map();

/** The sheet drawn on top. All sheets share one z-index, so the open one latest in the DOM wins. */
function topSheet() {
    const open = document.querySelectorAll('.sheet-backdrop.is-open');
    return open.length ? open[open.length - 1] : null;
}

/**
 * Only the top layer takes taps, focus and screen-reader attention. The app and dock are inert
 * under the gate or a sheet, the gate under a sheet, and a sheet under another sheet. Closed
 * sheets stay inert while they slide away.
 */
function syncInert() {
    const top = topSheet();
    for (const el of [$('app'), document.querySelector('.dock')]) {
        if (el) el.inert = Boolean(top) || state.gateOpen;
    }
    const gate = $('universe-gate');
    if (gate) gate.inert = Boolean(top) || !state.gateOpen;
    document.querySelectorAll('.sheet-backdrop').forEach((el) => { el.inert = el !== top; });
    // Name the page after the top layer. Android's WebView caches the page's child list for
    // accessibility services and can keep the old list when `inert` is lifted, which left Switch
    // Access with an empty screen after a sheet closed. Renaming the page drops the cached list.
    const layer = top || (state.gateOpen ? gate : null);
    const heading = layer?.querySelector('.sheet-title, .gate-title')?.textContent.trim();
    document.title = heading ? `${heading} · Eclipse` : 'Eclipse';
}

/** Focus `el` if it can still take focus; returns whether it did. */
function tryFocus(el) {
    if (!el || el === document.body || !el.isConnected || el.closest('[inert]')) return false;
    try { el.focus({ preventScroll: true }); } catch { return false; }
    return document.activeElement === el;
}

/** Move focus to a dialog's heading, so screen readers announce what just opened. */
function focusHeading(heading) {
    if (!heading) return;
    heading.setAttribute('tabindex', '-1');
    tryFocus(heading);
}

/** Focus the heading of whatever is on top now: a sheet, else the gate if it's showing. */
function focusTopLayer() {
    const top = topSheet();
    if (top) focusHeading(top.querySelector('.sheet-title'));
    else if (state.gateOpen) focusHeading($('gate-heading'));
}

function openSheet(id) {
    const el = $(id);
    if (!el) return;
    if (!el.classList.contains('is-open')) sheetOpeners.set(id, document.activeElement);
    const sheet = el.querySelector('.sheet');
    if (sheet) {
        sheet.style.transform = '';
        sheet.scrollTop = 0;
    }
    el.classList.add('is-open');
    el.setAttribute('aria-hidden', 'false');
    document.body.classList.add('sheet-open');
    syncInert();
    if (el === topSheet() && !el.contains(document.activeElement)) focusHeading(el.querySelector('.sheet-title'));
}

function closeSheet(id) {
    const el = $(id);
    if (!el) return;
    const wasOpen = el.classList.contains('is-open');
    const active = document.activeElement;
    const hadFocus = Boolean(active && el.contains(active));
    if (hadFocus) active.blur?.();
    const sheet = el.querySelector('.sheet');
    if (sheet) sheet.style.transform = '';
    el.style.removeProperty('--scrim');
    el.classList.remove('is-open', 'is-dragging');
    el.setAttribute('aria-hidden', 'true');
    setClass(document.body, 'sheet-open', anySheetOpen());
    syncInert();
    const opener = sheetOpeners.get(id);
    sheetOpeners.delete(id);
    if (!wasOpen) return;
    tickSlow();
    // Hand focus back only if it was in this sheet or nowhere; otherwise something else already took it.
    const nowhere = !document.activeElement || document.activeElement === document.body;
    if ((hadFocus || nowhere) && !tryFocus(opener)) focusTopLayer();
}

function setupSheetDrag(backdropId, onDismiss) {
    const backdrop = $(backdropId);
    const sheet = backdrop?.querySelector('.sheet');
    const grab = backdrop?.querySelector('.sheet-grab');
    if (!backdrop || !sheet || !grab) return;

    let dragging = false;
    let pid = null;
    let startY = 0;
    let dy = 0;
    let lastY = 0;
    let lastT = 0;
    let vel = 0;

    grab.addEventListener('pointerdown', (e) => {
        if (!backdrop.classList.contains('is-open') || e.target.closest('button, input, textarea, a')) return;
        dragging = true;
        pid = e.pointerId;
        startY = lastY = e.clientY;
        lastT = e.timeStamp;
        dy = 0;
        vel = 0;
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
        lastY = e.clientY;
        lastT = e.timeStamp;
        sheet.style.transform = `translateY(${dy.toFixed(1)}px)`;
        const h = sheet.offsetHeight || 400;
        backdrop.style.setProperty('--scrim', String(clamp(1 - dy / (h * 1.1), 0.15, 1).toFixed(3)));
    });
    const end = (e) => {
        if (!dragging || (e && e.pointerId !== pid)) return;
        dragging = false;
        sheet.style.transition = '';
        backdrop.classList.remove('is-dragging');
        const h = sheet.offsetHeight || 400;
        if (dy > h * 0.26 || (vel > 0.5 && dy > 24)) {
            haptic('light');
            onDismiss();
        } else {
            sheet.style.transform = '';
            backdrop.style.removeProperty('--scrim');
        }
    };
    grab.addEventListener('pointerup', end);
    grab.addEventListener('pointercancel', end);
}

/* Add wallet */
function validateAccountPreview() {
    const raw = $('add-account-id').value.trim().toLowerCase();
    const el = $('add-id-status');
    if (!raw) {
        el.className = 'id-status';
        el.textContent = '';
        return;
    }
    const namedOk = /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(raw) && raw.length >= 2 && raw.length <= 64;
    const hexOk = /^[0-9a-f]{64}$/.test(raw);
    if ((namedOk && raw.includes('.')) || hexOk) {
        el.className = 'id-status ok';
        el.innerHTML = `${ico('i-check')}Valid NEAR ID`;
    } else if (namedOk) {
        el.className = 'id-status';
        el.textContent = 'Add .tg or .near';
    } else {
        el.className = 'id-status warn';
        el.innerHTML = `${ico('i-alert')}Check format`;
    }
}

function openAddSheet() {
    syncProtocolChrome();
    validateAccountPreview();
    openSheet('add-sheet');
    setTimeout(() => $('add-account-id').focus(), 320);
    haptic('light');
}
function closeAddSheet() { closeSheet('add-sheet'); }

/* Wallet menu */
function openWalletMenu(w) {
    state.menuWalletId = w.id;
    setText($('menu-wallet-title'), w.name);
    setText($('menu-wallet-id'), w.accountId);
    // A wallet that Eclipse paused because of a problem is still signed in, so there is something to wipe. And 2.2.0 could
    // leave a vault behind when it signed a wallet out. Wiping or a new key moves the wallet on from profile 0.
    const mayHaveLeftover = w.profileGen === 0 && w.lastOutcome;
    setClass($('menu-disable-auto'), 'hidden', !w.autoClaimEnabled && w.authMode === 'none' && !mayHaveLeftover);
    setText($('menu-disable-label'), w.autoClaimEnabled ? 'Pause 24/7 & wipe key' : 'Wipe key & sign-in');
    openSheet('wallet-menu-sheet');
    haptic('light');
}
function closeWalletMenu() {
    state.menuWalletId = null;
    closeSheet('wallet-menu-sheet');
}

/* Enroll (24/7) */
function updateSecretDetectionBadge() {
    const raw = $('enroll-secret').value.trim();
    const el = $('secret-detect-pill');
    if (!raw) {
        el.className = 'id-status';
        el.textContent = 'Sealed → imported → shredded';
        return;
    }
    if (/^(ed25519:|secp256k1:)?[1-9A-HJ-NP-Za-km-z]{40,120}$/.test(raw)) {
        el.className = 'id-status ok';
        el.innerHTML = `${ico('i-check')}Valid private key`;
        return;
    }
    if (/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) {
        el.className = 'id-status ok';
        el.innerHTML = `${ico('i-check')}Valid 64-char hex key`;
        return;
    }
    const words = raw.split(/\s+/).filter(Boolean);
    if (words.length === 12 || words.length === 24) {
        el.className = 'id-status ok';
        el.innerHTML = `${ico('i-check')}${words.length}-word phrase`;
    } else {
        const target = words.length > 12 ? 24 : 12;
        el.className = 'id-status warn';
        el.textContent = `${words.length} / ${target} words`;
    }
}

function setEnrollMode(mode) {
    state.enrollMode = mode === 'key' ? 'key' : 'session';
    const isKey = state.enrollMode === 'key';
    const s = $('enroll-mode-session');
    const k = $('enroll-mode-key');
    setClass(s, 'is-selected', !isKey);
    setClass(k, 'is-selected', isKey);
    s.setAttribute('aria-checked', String(!isKey));
    k.setAttribute('aria-checked', String(isKey));
    setClass($('enroll-pane-session'), 'hidden', isKey);
    setClass($('enroll-form'), 'hidden', !isKey);
    if (!REDUCED_MOTION) {
        (isKey ? $('enroll-form') : $('enroll-pane-session')).animate?.(
            [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }],
            { duration: 300, easing: 'cubic-bezier(.22,1,.36,1)' },
        );
    }
}

function clearEnrollSecret() {
    $('enroll-secret').value = '';
    state.secretVisible = false;
    $('enroll-secret').classList.add('secret-masked');
    setText($('vis-label'), 'Show');
    updateSecretDetectionBadge();
}

function openEnrollSheet(w, { justAdded = false } = {}) {
    const meta = metaOf(protoOf(w));
    $('enroll-wallet-id').value = w.id;
    setText($('enroll-sheet-title'), justAdded ? `Automate ${w.name}?` : `Automate ${w.name}`);
    setText($('enroll-sheet-sub'), justAdded
        ? `Added. Turn on 24/7 now and Eclipse claims ${meta.symbol} the moment the vault fills.`
        : 'Choose how Eclipse signs in to claim for you.');
    setHTML($('enroll-uni-tag'), `${ico(meta.icon)}<span>Enable 24/7 · ${meta.symbol}</span>`);
    setText($('enroll-step-1'), meta.step1);
    setText($('enroll-step-2'), meta.step2);
    setText($('enroll-step-3'), meta.step3);
    setText($('cancel-enroll-session-btn'), justAdded ? 'Later' : 'Cancel');
    setEnrollMode('session');
    clearEnrollSecret();
    openSheet('enroll-sheet');
    haptic('light');
}
function closeEnrollSheet() {
    clearEnrollSecret();
    closeSheet('enroll-sheet');
}

/* Confirm / rename */
let holdTimer = null;
let holdMode = false;

function openActionSheet({ title, description = '', inputValue = null, danger = false, confirmLabel = 'Confirm', icon = null, holdToConfirm = false }) {
    setText($('modal-title'), title);
    const desc = $('modal-desc');
    desc.textContent = description;
    setClass(desc, 'hidden', !description);
    const icoEl = $('modal-ico');
    if (icon) {
        icoEl.innerHTML = ico(icon);
        icoEl.className = `sheet-hero-ico${danger ? ' is-danger' : ''}`;
    } else {
        icoEl.className = 'sheet-hero-ico hidden';
    }
    holdMode = Boolean(holdToConfirm);
    const btn = $('modal-confirm');
    btn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'} flex-1${holdMode ? ' is-hold' : ''}`;
    setText($('modal-confirm-label'), holdMode ? `Hold to ${confirmLabel.toLowerCase()}` : confirmLabel);
    const input = $('modal-input');
    if (inputValue !== null) {
        input.value = inputValue;
        input.classList.remove('hidden');
        setTimeout(() => {
            input.focus();
            input.select?.();
        }, 320);
    } else {
        input.classList.add('hidden');
    }
    openSheet('action-sheet');
    return new Promise((res) => { state.modalResolve = res; });
}

function closeActionSheet(confirmed) {
    clearTimeout(holdTimer);
    $('modal-confirm').classList.remove('is-holding');
    closeSheet('action-sheet');
    if (!state.modalResolve) return;
    const res = state.modalResolve;
    state.modalResolve = null;
    res(confirmed ? $('modal-input').value : null);
}

function setupHoldToConfirm() {
    const btn = $('modal-confirm');
    const stop = () => {
        clearTimeout(holdTimer);
        btn.classList.remove('is-holding');
    };
    btn.addEventListener('pointerdown', (e) => {
        if (!holdMode) return;
        e.preventDefault();
        btn.classList.add('is-holding');
        haptic('light');
        holdTimer = setTimeout(() => {
            btn.classList.remove('is-holding');
            haptic('medium');
            closeActionSheet(true);
        }, 1200);
    });
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointerleave', stop);
    btn.addEventListener('pointercancel', stop);
    btn.addEventListener('click', () => {
        if (!holdMode) closeActionSheet(true);
    });
}

/* ───────────── Optimistic toggles ───────────── */

function toggleWatcherInstant() {
    const prev = state.settings.watcherEnabled;
    const next = !prev;
    state.settings.watcherEnabled = next;
    invalidate('engine', 'chrome', 'wallets', 'gate');
    renderPanelNow(state.tab);
    haptic('light');
    const res = parseBridge(native()?.toggleWatcher(JSON.stringify({ enabled: next })));
    if (!res.ok) {
        state.settings.watcherEnabled = prev;
        invalidate('engine', 'chrome', 'wallets', 'gate');
        showToast(res.error || 'Failed', true);
    }
}

function toggleQuietHoursInstant() {
    const prev = state.settings.quietHoursEnabled;
    const next = !prev;
    state.settings.quietHoursEnabled = next;
    invalidate('engine');
    renderPanelNow('engine');
    haptic('light');
    const res = parseBridge(native()?.saveSettings(JSON.stringify({ quietHoursEnabled: next })));
    if (!res.ok) {
        state.settings.quietHoursEnabled = prev;
        invalidate('engine');
        showToast(res.error || 'Failed', true);
    }
}

function toggleScreenShieldInstant() {
    const prev = state.settings.screenShieldEnabled !== false;
    const next = !prev;
    const needsAuth = !next && state.security.deviceSecure === true;
    haptic('light');
    if (!needsAuth) {
        state.settings.screenShieldEnabled = next;
        invalidate('security');
        renderPanelNow('security');
    }
    const res = parseBridge(native()?.toggleScreenShield(JSON.stringify({ enabled: next })));
    if (!res.ok) {
        state.settings.screenShieldEnabled = prev;
        invalidate('security');
        showToast(res.error || 'Failed', true);
    } else if (!res.pendingAuth && !needsAuth) {
        showToast(next ? 'Screen shield on' : 'Screen shield off');
    }
}

function toggleBiometricLockInstant() {
    if (!state.security.deviceSecure) {
        showToast('Set a phone PIN or fingerprint first', true);
        return;
    }
    const prev = state.settings.biometricLockEnabled !== false;
    const next = !prev;
    const needsAuth = !next;
    haptic('light');
    if (!needsAuth) {
        state.settings.biometricLockEnabled = next;
        invalidate('security');
        renderPanelNow('security');
    }
    const res = parseBridge(native()?.toggleBiometricLock(JSON.stringify({ enabled: next })));
    if (!res.ok) {
        state.settings.biometricLockEnabled = prev;
        invalidate('security');
        showToast(res.error || 'Failed', true);
    } else if (!res.pendingAuth && !needsAuth) {
        showToast(next ? 'Biometric lock on' : 'Biometric lock off');
    }
}

function saveRpcUrl(url, label) {
    const clean = (url || '').trim();
    if (!clean) return;
    if (clean === (state.settings.rpcUrl || '').trim()) {
        haptic('light');
        return;
    }
    const prev = state.settings.rpcUrl;
    const needsAuth = state.security.deviceSecure === true;
    haptic('light');
    if (!needsAuth) {
        state.settings.rpcUrl = clean;
        invalidate('security');
        renderPanelNow('security');
    }
    const res = parseBridge(native()?.saveSettings(JSON.stringify({ rpcUrl: clean })));
    if (!res.ok) {
        state.settings.rpcUrl = prev;
        invalidate('security');
        showToast(res.error || 'Invalid HTTPS RPC URL', true);
    } else if (!res.pendingAuth) {
        showToast(label ? `RPC · ${label}` : 'RPC endpoint saved');
    }
}

function bindSwitchRow(rowId, handler) {
    const row = $(rowId);
    if (!row) return;
    row.addEventListener('click', () => handler());
    row.addEventListener('keydown', (e) => {
        if (e.target === row && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            handler();
        }
    });
}

function readClipboard() {
    try {
        const p = JSON.parse(native()?.readClipboardText?.() || '{}');
        return (p.text || '').trim();
    } catch {
        return '';
    }
}

/* ───────────── Events ───────────── */

function setupEvents() {
    // Gate
    $('pick-moon-btn').addEventListener('click', () => enterUniverse('moon'));
    $('pick-hot-btn').addEventListener('click', () => enterUniverse('hot'));
    $('universe-pill-btn').addEventListener('click', openUniverseGate);

    // Universe switch
    document.querySelectorAll('.uni-opt').forEach((b) => b.addEventListener('click', () => {
        if (b.dataset.uni === state.protocol) return;
        haptic('light');
        setUniverse(b.dataset.uni);
    }));

    // Dock
    document.querySelectorAll('.dock-btn').forEach((b) => b.addEventListener('click', () => {
        haptic('light');
        switchTab(b.dataset.tab);
    }));

    // Sync
    document.querySelectorAll('.js-sync-btn').forEach((b) => b.addEventListener('click', triggerSync));

    // Wallet filters
    document.querySelectorAll('.wallet-filter-chip').forEach((c) => c.addEventListener('click', () => {
        if (state.walletFilter === c.dataset.filter) return;
        state.walletFilter = c.dataset.filter;
        haptic('light');
        renderWallets();
    }));

    // Logs
    $('log-drawer-toggle').addEventListener('click', () => {
        const drawer = $('log-drawer');
        const open = !drawer.classList.contains('is-open');
        setClass(drawer, 'is-open', open);
        $('log-drawer-toggle').setAttribute('aria-expanded', String(open));
        haptic('light');
    });
    document.querySelectorAll('.log-filter').forEach((c) => c.addEventListener('click', () => {
        state.logFilter = c.dataset.log;
        renderLogs();
        haptic('light');
    }));
    $('clear-logs-btn').addEventListener('click', () => {
        state.logs = [];
        renderLogs();
        native()?.clearLogs?.();
        showToast('Logs cleared');
        haptic('light');
    });

    // Add wallet
    $('open-add-btn').addEventListener('click', openAddSheet);
    $('hero-empty-add-btn').addEventListener('click', openAddSheet);
    $('cancel-add-btn').addEventListener('click', closeAddSheet);
    $('add-sheet').addEventListener('click', (e) => { if (e.target === $('add-sheet')) closeAddSheet(); });
    $('add-account-id').addEventListener('input', validateAccountPreview);
    document.querySelectorAll('.suffix-chip').forEach((c) => c.addEventListener('click', () => {
        const input = $('add-account-id');
        const cur = input.value.trim().replace(/\.(near|tg)$/i, '');
        if (cur) {
            input.value = `${cur}${c.dataset.suffix}`;
            validateAccountPreview();
        }
        input.focus();
        haptic('light');
    }));
    $('clear-account-id-btn').addEventListener('click', () => {
        $('add-account-id').value = '';
        validateAccountPreview();
        $('add-account-id').focus();
    });
    $('paste-account-btn').addEventListener('click', () => {
        const text = readClipboard();
        if (text) {
            $('add-account-id').value = text;
            validateAccountPreview();
            haptic('light');
        } else {
            showToast('Clipboard is empty', true);
        }
    });
    $('add-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const raw = native()?.addWallet(JSON.stringify({
            accountId: $('add-account-id').value.trim(),
            name: $('add-account-name').value.trim(),
            protocol: state.protocol,
        }));
        if (!raw) return;
        const res = parseBridge(raw);
        if (!res.ok) {
            showToast(res.error || 'Could not add wallet', true);
            haptic('medium');
            return;
        }
        showToast(`${activeMeta().symbol} wallet added`);
        refreshFromNative();
        $('add-form').reset();
        validateAccountPreview();
        closeAddSheet();
        haptic('medium');
        if (res.walletId) {
            setTimeout(() => {
                const w = state.wallets.find((x) => x.id === res.walletId);
                if (w && !w.autoClaimEnabled && !anySheetOpen()) openEnrollSheet(w, { justAdded: true });
            }, 420);
        }
    });

    // Hero CTA
    $('hero-harvest-btn').addEventListener('click', () => {
        const t = nowMs();
        const ready = activeWallets().filter((w) => w.autoClaimEnabled && liveMetrics(w, t)?.isReady);
        for (const w of ready) native()?.triggerClaimNow(JSON.stringify({ id: w.id }));
        if (ready.length) {
            showToast(`${activeMeta().verb === 'Harvest' ? 'Harvesting' : 'Claiming'} ${plural(ready.length, `${activeMeta().symbol} vault`)}`);
            haptic('medium');
            refreshFromNative();
        }
    });

    // Wallet card actions
    $('wallets-list').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        const action = btn.dataset.action;
        if (action === 'copy-id') {
            native()?.copyToClipboard(btn.dataset.nearId);
            showToast(`Copied ${btn.dataset.nearId}`);
            haptic('light');
            return;
        }
        const w = state.wallets.find((x) => x.id === btn.dataset.id);
        if (!w) return;
        if (action === 'open-enroll') {
            openEnrollSheet(w);
        } else if (action === 'open-browser') {
            native()?.openVaultBrowser(JSON.stringify({ id: w.id, enableSessionOnSave: false }));
            haptic('light');
        } else if (action === 'claim-now') {
            const res = parseBridge(native()?.triggerClaimNow(JSON.stringify({ id: w.id })));
            showToast(res.message || res.error || 'Checking vault…', !res.ok);
            haptic('medium');
            refreshFromNative();
        } else if (action === 'menu') {
            openWalletMenu(w);
        }
    });
    setupLongPress();

    // Wallet menu
    $('menu-close').addEventListener('click', closeWalletMenu);
    $('wallet-menu-sheet').addEventListener('click', (e) => { if (e.target === $('wallet-menu-sheet')) closeWalletMenu(); });
    $('menu-open-browser').addEventListener('click', () => {
        const id = state.menuWalletId;
        closeWalletMenu();
        if (id) {
            native()?.openVaultBrowser(JSON.stringify({ id, enableSessionOnSave: false }));
            haptic('light');
        }
    });
    $('menu-copy-id').addEventListener('click', () => {
        const w = state.wallets.find((x) => x.id === state.menuWalletId);
        closeWalletMenu();
        if (!w) return;
        native()?.copyToClipboard(w.accountId);
        showToast(`Copied ${w.accountId}`);
        haptic('light');
    });
    $('menu-rename').addEventListener('click', async () => {
        const w = state.wallets.find((x) => x.id === state.menuWalletId);
        closeWalletMenu();
        if (!w) return;
        const next = await openActionSheet({ title: 'Rename wallet', description: w.accountId, inputValue: w.name, confirmLabel: 'Save', icon: 'i-pencil' });
        if (next && next.trim() && next.trim() !== w.name) {
            handleBridgeResult(native()?.renameWallet(JSON.stringify({ id: w.id, name: next.trim() })), 'Renamed');
        }
    });
    $('menu-disable-auto').addEventListener('click', async () => {
        const w = state.wallets.find((x) => x.id === state.menuWalletId);
        closeWalletMenu();
        if (!w) return;
        const ok = await openActionSheet({
            title: w.autoClaimEnabled ? 'Pause 24/7 & wipe key?' : 'Wipe key & sign-in?',
            description: `Erases ${w.name}'s key and Vault Browser from this phone, along with any account you keep only there. Live tracking continues.`,
            danger: true,
            icon: w.autoClaimEnabled ? 'i-pause' : 'i-trash',
            confirmLabel: w.autoClaimEnabled ? 'Pause & wipe' : 'Wipe',
        });
        if (ok !== null) {
            handleBridgeResult(
                native()?.disableAutoClaim(JSON.stringify({ id: w.id })),
                w.autoClaimEnabled ? '24/7 paused & key wiped' : 'Key & sign-in wiped',
            );
        }
    });
    $('menu-remove').addEventListener('click', async () => {
        const w = state.wallets.find((x) => x.id === state.menuWalletId);
        closeWalletMenu();
        if (!w) return;
        const ok = await openActionSheet({
            title: 'Remove wallet?',
            description: `Removes ${w.name} (${w.accountId}) and erases its Vault Browser from this phone, along with any account you keep only there.`,
            danger: true,
            icon: 'i-trash',
            confirmLabel: 'Remove',
        });
        if (ok !== null) handleBridgeResult(native()?.removeWallet(JSON.stringify({ id: w.id })), 'Wallet removed');
    });

    // Enroll
    $('enroll-mode-session').addEventListener('click', () => { if (state.enrollMode !== 'session') { setEnrollMode('session'); haptic('light'); } });
    $('enroll-mode-key').addEventListener('click', () => { if (state.enrollMode !== 'key') { setEnrollMode('key'); haptic('light'); } });
    $('enroll-session-btn').addEventListener('click', () => {
        const id = $('enroll-wallet-id').value;
        closeEnrollSheet();
        native()?.openVaultBrowser(JSON.stringify({ id, enableSessionOnSave: true }));
        haptic('medium');
    });
    $('enroll-secret').addEventListener('input', updateSecretDetectionBadge);
    $('paste-secret-btn').addEventListener('click', () => {
        const text = readClipboard();
        if (text) {
            $('enroll-secret').value = text;
            updateSecretDetectionBadge();
            haptic('light');
        } else {
            showToast('Clipboard is empty', true);
        }
    });
    $('toggle-secret-vis').addEventListener('click', () => {
        state.secretVisible = !state.secretVisible;
        $('enroll-secret').classList.toggle('secret-masked', !state.secretVisible);
        setText($('vis-label'), state.secretVisible ? 'Hide' : 'Show');
    });
    $('cancel-enroll-session-btn').addEventListener('click', closeEnrollSheet);
    $('cancel-enroll-btn').addEventListener('click', closeEnrollSheet);
    $('enroll-sheet').addEventListener('click', (e) => { if (e.target === $('enroll-sheet')) closeEnrollSheet(); });
    $('enroll-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const id = $('enroll-wallet-id').value;
        const secret = $('enroll-secret').value.trim();
        clearEnrollSecret();
        const res = native()?.enableAutoClaimKey(JSON.stringify({ id, secret }));
        if (res && handleBridgeResult(res, 'Key sealed · importing vault')) {
            closeEnrollSheet();
            haptic('medium');
        }
    });

    // Autopilot
    bindSwitchRow('watcher-switch-row', toggleWatcherInstant);
    bindSwitchRow('quiet-switch-row', toggleQuietHoursInstant);
    $('perm-battery-btn').addEventListener('click', (e) => { e.stopPropagation(); native()?.requestBatteryUnrestricted(); });
    $('perm-notif-btn').addEventListener('click', (e) => { e.stopPropagation(); native()?.requestNotificationsPermission(); });
    $('perm-alarm-btn').addEventListener('click', (e) => { e.stopPropagation(); native()?.requestExactAlarmPermission(); });
    $('perm-battery-row').dataset.icon = 'i-battery';
    $('perm-notif-row').dataset.icon = 'i-bell';
    $('perm-alarm-row').dataset.icon = 'i-alarm';

    document.querySelectorAll('.jitter-chip').forEach((c) => c.addEventListener('click', () => {
        const minSec = Number(c.dataset.min);
        const maxSec = Number(c.dataset.max);
        if (minSec === state.settings.jitterMinSec && maxSec === state.settings.jitterMaxSec) return;
        state.settings.jitterMinSec = minSec;
        state.settings.jitterMaxSec = maxSec;
        invalidate('engine');
        renderPanelNow('engine');
        haptic('light');
        const res = parseBridge(native()?.saveSettings(JSON.stringify({ jitterMinSec: minSec, jitterMaxSec: maxSec })));
        if (!res.ok) showToast(res.error || 'Failed', true);
    }));

    document.querySelectorAll('.quiet-preset-chip').forEach((c) => c.addEventListener('click', () => {
        const start = Number(c.dataset.start);
        const end = Number(c.dataset.end);
        state.settings.quietStartHour = start;
        state.settings.quietEndHour = end;
        invalidate('engine');
        renderPanelNow('engine');
        haptic('light');
        const res = parseBridge(native()?.saveSettings(JSON.stringify({ quietStartHour: start, quietEndHour: end })));
        if (!res.ok) showToast(res.error || 'Failed', true);
    }));

    // Security
    bindSwitchRow('sec-screen-shield-row', toggleScreenShieldInstant);
    bindSwitchRow('sec-bio-lock-row', toggleBiometricLockInstant);
    $('sec-lock-now-btn').addEventListener('click', () => {
        native()?.lockAppNow();
        haptic('medium');
    });
    $('sec-set-lock-btn').addEventListener('click', () => {
        native()?.openDeviceSecuritySettings();
        haptic('light');
    });
    $('sec-panic-shred-btn').addEventListener('click', async () => {
        const ok = await openActionSheet({
            title: 'Wipe all vaults?',
            description: 'Destroys every MOON & HOT wallet, Keystore key and isolated browser session on this phone. This cannot be undone.',
            danger: true,
            icon: 'i-trash',
            confirmLabel: 'Wipe everything',
            holdToConfirm: true,
        });
        if (ok !== null) {
            const res = parseBridge(native()?.panicShredAll());
            if (!res.ok) showToast(res.error || 'Failed', true);
            else if (!res.pendingAuth) {
                showToast('All vaults & keys wiped');
                refreshFromNative();
            }
        }
    });
    document.querySelectorAll('.rpc-chip').forEach((c) => c.addEventListener('click', () => saveRpcUrl(c.dataset.rpc, c.dataset.label)));
    $('rpc-custom-toggle').addEventListener('click', () => {
        const wrap = $('rpc-wrap');
        const open = !wrap.classList.contains('is-open');
        setClass(wrap, 'is-open', open);
        $('rpc-custom-toggle').setAttribute('aria-expanded', String(open));
        if (open) setTimeout(() => $('set-rpc-url').focus(), 260);
    });
    $('rpc-form').addEventListener('submit', (e) => {
        e.preventDefault();
        saveRpcUrl($('set-rpc-url').value, null);
    });

    // Action sheet
    setupHoldToConfirm();
    $('modal-cancel').addEventListener('click', () => closeActionSheet(false));
    $('action-sheet').addEventListener('click', (e) => { if (e.target === $('action-sheet')) closeActionSheet(false); });
    $('modal-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            closeActionSheet(true);
        }
    });

    setupSheetDrag('add-sheet', closeAddSheet);
    setupSheetDrag('wallet-menu-sheet', closeWalletMenu);
    setupSheetDrag('enroll-sheet', closeEnrollSheet);
    setupSheetDrag('action-sheet', () => closeActionSheet(false));
    setupSheetDrag('update-sheet', closeUpdateSheet);
    setupPullToRefresh();

    // In-app updates
    $('update-banner').addEventListener('click', openUpdateSheet);
    $('upd-open-btn').addEventListener('click', openUpdateSheet);
    $('upd-check-btn').addEventListener('click', checkForUpdatesNow);
    $('update-go-btn').addEventListener('click', startOrContinueUpdate);
    $('update-later-btn').addEventListener('click', updateLater);
    $('update-page-btn').addEventListener('click', () => {
        haptic('light');
        native()?.openUpdateReleasePage?.();
    });
    $('update-sheet').addEventListener('click', (e) => { if (e.target === $('update-sheet')) closeUpdateSheet(); });

    let scrolled = false;
    window.addEventListener('scroll', () => {
        const s = window.scrollY > 8;
        if (s !== scrolled) {
            scrolled = s;
            setClass(document.body, 'is-scrolled', s);
        }
    }, { passive: true });

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            clearEnrollSecret();
            stopTickers();
        } else if (!state.uiCovered) {
            startTickers();
            tickSlow();
        }
    });
}

/* ───────────── Tickers (paused while hidden, covered or behind a sheet) ───────────── */

let fastTimer = null;
let slowTimer = null;

function tickFast() {
    if (state.gateOpen || state.tab !== 'wallets' || anySheetOpen()) return;
    tickHeroStream();
}

function tickSlow() {
    if (anySheetOpen()) return; // closeSheet catches up
    const t = nowMs();
    renderChrome(t);
    if (state.gateOpen) {
        renderGate(t);
        return;
    }
    if (state.tab === 'wallets') tickWalletCards(t);
    else if (state.tab === 'engine') {
        renderEngineNext(t);
        const s = state.settings;
        renderDayTrack(s.quietStartHour, s.quietEndHour);
    } else if (state.tab === 'security') {
        renderUpdateCard(); // keeps "checked N min ago" current
    }
}

function startTickers() {
    if (!slowTimer) slowTimer = setInterval(tickSlow, 1000);
    if (!fastTimer) fastTimer = setInterval(tickFast, 150);
}

function stopTickers() {
    clearInterval(slowTimer);
    clearInterval(fastTimer);
    slowTimer = null;
    fastTimer = null;
}

/* ───────────── Launch behaviour (your call) ───────────── */

function buildLaunchContext() {
    const t = nowMs();
    const moon = computeSummary(t, 'moon');
    const hot = computeSummary(t, 'hot');
    const last = state.protocol;
    return {
        lastProtocol: last,                       // 'moon' | 'hot', remembered across launches
        hasWallets: moon.count + hot.count > 0,
        readyMoon: moon.ready,                    // vaults full right now, per universe
        readyHot: hot.ready,
        readyLast: last === 'hot' ? hot.ready : moon.ready,
        readyOther: last === 'hot' ? moon.ready : hot.ready,
    };
}

/**
 * Should launch greet you with the "Who's mining?" overview, or open straight into
 * the universe you used last (ctx.lastProtocol)? Return true to show the gate.
 */
function shouldShowGateOnLaunch(ctx) {
    // TODO(you): choose your launch policy. Default keeps the original behaviour.
    void ctx;
    return true;
}

/* ───────────── Boot ───────────── */

loadPrefs();
document.body.dataset.protocol = state.protocol;
syncProtocolChrome();
setupEvents();
refreshFromNative();
if (!shouldShowGateOnLaunch(buildLaunchContext())) enterUniverse(state.protocol, { instant: true });
renderGate();
syncInert();
startTickers();
// Inside the APK the intro waits for native's first insets push (splash hand-off); else play now.
// The class is added here (not in HTML) so a script failure can never leave the gate invisible.
if (!REDUCED_MOTION && state.gateOpen) $('universe-gate').classList.add('is-intro');
if (native()) setTimeout(playGateIntro, 900);
else playGateIntro();
setTimeout(() => {
    if (state.gateOpen) document.body.classList.add('gate-covered');
}, 900);
