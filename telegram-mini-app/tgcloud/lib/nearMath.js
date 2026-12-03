// Pure V8-safe helpers for Harvest Moon (`aa-harvest-moon.near`) — zero Node built-ins or sdk imports.

export const MOON_DECIMALS = 8;
export const MAX_TRACKED_ACCOUNTS = 10;
export const DEFAULT_CONTRACT_ID = 'aa-harvest-moon.near';
export const METEOR_HARVEST_URL = 'https://wallet.meteorwallet.app/wallet/harvest_moon/harvest';
export const DEFAULT_RPCS = [
    'https://free.rpc.fastnear.com',
    'https://near.drpc.org',
    'https://rpc.mainnet.near.org', // slow: about 3 s per call, so it goes last
];

export const DEFAULT_VAULT_LEVELS = [
    { level: 1, moon_required_to_level_up: 2400000, vault_storage_capacity_in_nanoseconds: 7200000000000 },
    { level: 2, moon_required_to_level_up: 3200000, vault_storage_capacity_in_nanoseconds: 10800000000000 },
    { level: 3, moon_required_to_level_up: 40000000, vault_storage_capacity_in_nanoseconds: 14400000000000 },
    { level: 4, moon_required_to_level_up: 200000000, vault_storage_capacity_in_nanoseconds: 21600000000000 },
    { level: 5, moon_required_to_level_up: 1000000000, vault_storage_capacity_in_nanoseconds: 28800000000000 },
    { level: 6, moon_required_to_level_up: 5000000000, vault_storage_capacity_in_nanoseconds: 43200000000000 },
    { level: 7, moon_required_to_level_up: 15000000000, vault_storage_capacity_in_nanoseconds: 57600000000000 },
    { level: 8, moon_required_to_level_up: 30000000000, vault_storage_capacity_in_nanoseconds: 72000000000000 },
    { level: 9, moon_required_to_level_up: 999999000000000, vault_storage_capacity_in_nanoseconds: 86400000000000 },
    { level: 10, moon_required_to_level_up: 999999000000000, vault_storage_capacity_in_nanoseconds: 172800000000000 },
];

const MOON_UNIT = 10n ** BigInt(MOON_DECIMALS);
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const NEAR_ID_RE = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?:near|tg)|[0-9a-f]{64})$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

export function utf8ToBase64(str) {
    const bytes = encoder.encode(String(str));
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i];
        const hasB1 = i + 1 < bytes.length;
        const hasB2 = i + 2 < bytes.length;
        const b1 = hasB1 ? bytes[i + 1] : 0;
        const b2 = hasB2 ? bytes[i + 2] : 0;

        out += B64[b0 >> 2];
        out += B64[((b0 & 0x03) << 4) | (b1 >> 4)];
        out += hasB1 ? B64[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
        out += hasB2 ? B64[b2 & 0x3f] : '=';
    }
    return out;
}

export function bytesToUtf8(byteArray) {
    const u8 = byteArray instanceof Uint8Array ? byteArray : Uint8Array.from(byteArray || []);
    return decoder.decode(u8);
}

export function normalizeNearAccountId(id) {
    return String(id || '').trim().toLowerCase();
}

export function isValidNearAccountId(id) {
    const normalized = normalizeNearAccountId(id);
    return normalized.length >= 2 && normalized.length <= 64 && NEAR_ID_RE.test(normalized);
}

export function rawMoonToNumber(raw) {
    if (raw === null || raw === undefined || raw === '') return 0;
    const str = String(raw).trim();
    if (!/^-?\d+$/.test(str)) return 0;
    const neg = str.startsWith('-');
    const abs = BigInt(neg ? str.slice(1) : str);
    const whole = abs / MOON_UNIT;
    const frac = abs % MOON_UNIT;
    const value = Number(whole) + Number(frac) / 10 ** MOON_DECIMALS;
    return neg ? -value : value;
}

export function round8(n) {
    return Math.round(n * 1e8) / 1e8;
}

export function computeVaultStatus(accountInfo, vaultLevels = DEFAULT_VAULT_LEVELS, nowMs = Date.now()) {
    if (!accountInfo) {
        return {
            initialized: false,
            balanceMoon: 0,
            productionPerHourMoon: 0,
            vaultLevel: 0,
            labLevel: 0,
            capacityMs: 0,
            lastHarvestedAtMs: 0,
            nextClaimAtMs: 0,
            remainingMs: 0,
            fillPercent: 0,
            estimatedInStorageMoon: 0,
            isReady: false,
        };
    }

    const levels = Array.isArray(vaultLevels) && vaultLevels.length ? vaultLevels : DEFAULT_VAULT_LEVELS;
    const vaultLevel = Number(accountInfo.vault_level || 1);
    const levelEntry = levels.find((item) => Number(item.level) === vaultLevel) || levels[0];

    const lastHarvestedNs = BigInt(String(accountInfo.last_harvested_at || 0).split('.')[0]);
    const capacityNs = BigInt(String(levelEntry.vault_storage_capacity_in_nanoseconds).split('.')[0]);
    const nextClaimNs = lastHarvestedNs + capacityNs;

    const lastHarvestedAtMs = Number(lastHarvestedNs / 1_000_000n);
    const capacityMs = Number(capacityNs / 1_000_000n);
    const nextClaimAtMs = Number(nextClaimNs / 1_000_000n);

    const elapsedMs = Math.max(0, nowMs - lastHarvestedAtMs);
    const cappedElapsedMs = capacityMs > 0 ? Math.min(elapsedMs, capacityMs) : elapsedMs;
    const remainingMs = Math.max(0, nextClaimAtMs - nowMs);
    const fillPercent = capacityMs > 0
        ? Math.min(100, Math.round((cappedElapsedMs / capacityMs) * 10000) / 100)
        : 100;

    const balanceMoon = rawMoonToNumber(accountInfo.token_balance);
    const productionPerHourMoon = rawMoonToNumber(accountInfo.production_per_hour);
    const estimatedInStorageMoon = round8(productionPerHourMoon * (cappedElapsedMs / 3600000));

    return {
        initialized: true,
        balanceMoon,
        productionPerHourMoon,
        vaultLevel,
        labLevel: Number(accountInfo.lab_level || 1),
        capacityMs,
        lastHarvestedAtMs,
        nextClaimAtMs,
        remainingMs,
        fillPercent,
        estimatedInStorageMoon,
        isReady: remainingMs === 0,
    };
}

export function formatMoon(n) {
    if (!Number.isFinite(n)) return '0';
    return (Math.round(n * 10000) / 10000).toLocaleString('en-US', { maximumFractionDigits: 4 });
}

export function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return 'READY';
    const totalSec = Math.ceil(ms / 1000);
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const pad = (v) => String(v).padStart(2, '0');
    return hours > 0 ? `${hours}h ${pad(mins)}m ${pad(secs)}s` : `${mins}m ${pad(secs)}s`;
}

export function escapeHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

const HTTPS_URL_RE = /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::(\d{1,5}))?(\/[^\s#]*)?$/i;
const VALID_SEED_WORD_COUNTS = new Set([12, 15, 18, 21, 24]);

function isBlockedHost(host) {
    const h = String(host || '').toLowerCase();
    if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.arpa')) {
        return true;
    }
    if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true;

    const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4) {
        const octets = ipv4.slice(1).map(Number);
        if (octets.some((o) => o > 255)) return true;
        const [a, b] = octets;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && (b === 168 || b === 0)) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a === 198 && (b === 18 || b === 19)) return true;
        if (a >= 224) return true;
    }
    return false;
}

export function normalizeWorkerUrl(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    if (raw.length > 256 || raw.includes('@') || raw.includes('\\')) {
        throw new Error('URL must be a clean public https:// address');
    }
    const match = raw.match(HTTPS_URL_RE);
    if (!match) {
        throw new Error('URL must be a valid public https:// address');
    }
    const host = match[1];
    const port = match[2] ? Number(match[2]) : null;
    if (port !== null && (port < 1 || port > 65535)) {
        throw new Error('URL port is out of range');
    }
    if (isBlockedHost(host)) {
        throw new Error('Private, loopback, and local network addresses are blocked');
    }
    return raw.replace(/\/+$/, '');
}

export function isValidSecretCredential(secret) {
    const trimmed = String(secret || '').trim();
    if (!trimmed || trimmed.length > 512) return false;
    const words = trimmed.split(/\s+/);
    if (VALID_SEED_WORD_COUNTS.has(words.length)) {
        return words.every((w) => /^[a-z]{2,12}$/i.test(w));
    }
    return /^(?:ed25519:)?[1-9A-HJ-NP-Za-km-z]{40,120}$/.test(trimmed);
}

export function looksLikeExposedSecret(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed || trimmed.startsWith('/')) return false;
    if (/ed25519:[1-9A-HJ-NP-Za-km-z]{32,120}/.test(trimmed)) return true;
    const words = trimmed.split(/\s+/);
    if (VALID_SEED_WORD_COUNTS.has(words.length) && words.every((w) => /^[a-z]{2,12}$/i.test(w))) {
        return true;
    }
    return false;
}

export function buildStatusMessage(items, nowMs = Date.now()) {
    if (!items || !items.length) {
        return '☄️ <b>Harvest Moon Status</b>\n\nNo NEAR accounts added yet.\nUse <code>/add yourname.near</code> or open the Mini App.';
    }

    let totalBalance = 0;
    let totalRate = 0;
    let readyCount = 0;

    const lines = items.map((item) => {
        const s = item.status;
        if (!s) {
            return `• <b>${escapeHtml(item.name)}</b> (<code>${escapeHtml(item.accountId)}</code>)\n  ⚠️ RPC error: ${escapeHtml(item.error || 'unavailable')}`;
        }
        if (!s.initialized) {
            return `• <b>${escapeHtml(item.name)}</b> (<code>${escapeHtml(item.accountId)}</code>)\n  ⏸ Not initialized on Harvest Moon`;
        }
        totalBalance += s.balanceMoon;
        totalRate += s.productionPerHourMoon;
        if (s.isReady) readyCount += 1;

        const badge = s.isReady
            ? '🟢 <b>READY TO HARVEST</b>'
            : `⏳ ${formatDuration(s.remainingMs)} (${s.fillPercent.toFixed(1)}%)`;
        return `• <b>${escapeHtml(item.name)}</b> (<code>${escapeHtml(item.accountId)}</code>)\n  ${badge} · +${formatMoon(s.estimatedInStorageMoon)} MOON · Bal: ${formatMoon(s.balanceMoon)}`;
    });

    const header = `☄️ <b>Harvest Moon Status</b> · ${readyCount}/${items.length} ready`;
    const totals = `Balance: <b>${formatMoon(totalBalance)} MOON</b> · Rate: <b>${formatMoon(totalRate)}/hr</b>`;
    const stamp = new Date(nowMs).toISOString().slice(11, 19);
    return `${header}\n${totals}\n\n${lines.join('\n\n')}\n\n<i>Updated ${stamp} UTC</i>`;
}
