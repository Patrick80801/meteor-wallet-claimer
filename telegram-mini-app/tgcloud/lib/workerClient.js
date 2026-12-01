// Authenticated HMAC-SHA256 HTTP bridge client for forwarding claim & enrollment requests to the Playwright worker.
import { fetch } from 'sdk';
import { normalizeWorkerUrl } from './nearMath.js';
import { signBridgeHeaders } from './hmac.js';
import { BUILTIN_WORKER_URL, BUILTIN_WORKER_SECRET, MAX_WALLETS_PER_USER } from './workerSecrets.js';

export function resolveWorkerConfig(settings) {
    if (BUILTIN_WORKER_URL) {
        return {
            workerUrl: BUILTIN_WORKER_URL,
            workerSecret: BUILTIN_WORKER_SECRET,
            isBuiltIn: true,
            maxWalletsPerUser: MAX_WALLETS_PER_USER,
        };
    }
    return {
        workerUrl: settings?.workerUrl || '',
        workerSecret: settings?.workerSecret || '',
        isBuiltIn: false,
        maxWalletsPerUser: MAX_WALLETS_PER_USER,
    };
}

export function publicSettingsView(settings) {
    const workerCfg = resolveWorkerConfig(settings);
    return {
        rpcUrl: settings?.rpcUrl || '',
        workerBuiltIn: workerCfg.isBuiltIn,
        workerConfigured: Boolean(workerCfg.workerUrl),
        maxWalletsPerUser: workerCfg.maxWalletsPerUser,
        workerUrl: workerCfg.isBuiltIn ? '' : (settings?.workerUrl || ''),
        hasWorkerSecret: workerCfg.isBuiltIn ? false : Boolean(settings?.workerSecret),
        security: {
            encryption: 'AES-256-GCM + AAD',
            transportAuth: 'HMAC-SHA256 + Nonce',
            sessionIsolation: 'Per-User Chromium',
            zeroDbKeys: true,
        },
    };
}

function buildHeaders(workerSecret, { method, path, rawBody }) {
    const headers = {};
    if (rawBody !== undefined) headers['Content-Type'] = 'application/json';
    if (workerSecret) {
        headers.Authorization = `Bearer ${workerSecret}`;
        Object.assign(headers, signBridgeHeaders(workerSecret, { method, path, rawBody: rawBody || '' }));
    }
    return headers;
}

async function workerRequest(workerUrl, workerSecret, path, { method = 'GET', body } = {}) {
    const base = normalizeWorkerUrl(workerUrl);
    if (!base) throw new Error('Worker URL is not configured');

    const rawBody = body !== undefined ? JSON.stringify(body) : undefined;
    const res = await fetch(`${base}${path}`, {
        method,
        headers: buildHeaders(workerSecret, { method, path, rawBody }),
        ...(rawBody !== undefined ? { body: rawBody } : {}),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(data.error || `Worker returned HTTP ${res.status}`);
        err.status = res.status;
        throw err;
    }
    return data;
}

export const pingWorker = (workerUrl, workerSecret, ownerId = null) => {
    const qs = ownerId !== undefined && ownerId !== null
        ? `?ownerId=${encodeURIComponent(String(ownerId))}`
        : '';
    return workerRequest(workerUrl, workerSecret, `/api/health${qs}`);
};

export const requestWorkerClaim = (workerUrl, workerSecret, payload) =>
    workerRequest(workerUrl, workerSecret, '/api/claim', { method: 'POST', body: payload || {} });

export const listWorkerAccounts = (workerUrl, workerSecret, ownerId) => {
    const qs = ownerId !== undefined && ownerId !== null
        ? `?ownerId=${encodeURIComponent(String(ownerId))}`
        : '';
    return workerRequest(workerUrl, workerSecret, `/api/accounts${qs}`);
};

export const enrollWorkerAccount = (workerUrl, workerSecret, payload) =>
    workerRequest(workerUrl, workerSecret, '/api/accounts', { method: 'POST', body: payload || {} });

export const unenrollWorkerAccount = (workerUrl, workerSecret, payload) =>
    workerRequest(workerUrl, workerSecret, '/api/accounts', { method: 'DELETE', body: payload || {} });
