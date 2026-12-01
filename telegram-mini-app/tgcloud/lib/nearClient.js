// NEAR mainnet RPC client and SQLite sync helpers for Telegram Serverless V8 isolate.
import { fetch } from 'sdk';
import { and, eq } from 'sdk/db';
import {
    DEFAULT_CONTRACT_ID,
    DEFAULT_RPCS,
    DEFAULT_VAULT_LEVELS,
    bytesToUtf8,
    computeVaultStatus,
    round8,
    utf8ToBase64,
} from './nearMath.js';

const CACHE_TTL_MS = 3600000;
let cachedLevels = null;
let cachedLevelsAt = 0;

function getRpcList(options = {}) {
    const custom = options.rpcUrl ? String(options.rpcUrl).trim() : '';
    const list = [custom, ...DEFAULT_RPCS].filter(Boolean);
    return [...new Set(list)];
}

export async function callView(methodName, args = {}, options = {}) {
    const rpcs = getRpcList(options);
    const contractId = options.contractId || DEFAULT_CONTRACT_ID;
    const timeoutMs = options.timeoutMs ?? 8000;
    const argsBase64 = utf8ToBase64(JSON.stringify(args));

    let lastError = null;
    for (const url of rpcs) {
        const hasAbort = typeof AbortController !== 'undefined';
        const controller = hasAbort ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                ...(controller ? { signal: controller.signal } : {}),
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: '1',
                    method: 'query',
                    params: {
                        request_type: 'call_function',
                        finality: 'final',
                        account_id: contractId,
                        method_name: methodName,
                        args_base64: argsBase64,
                    },
                }),
            });

            if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
            const payload = await response.json();
            if (payload.error) {
                const msg = payload.error.data || payload.error.message || JSON.stringify(payload.error);
                const err = new Error(msg);
                if (/wasm|execution|panic|does not exist/i.test(String(msg))) err.isContractError = true;
                throw err;
            }
            if (payload.result?.error) {
                const err = new Error(payload.result.error);
                err.isContractError = true;
                throw err;
            }
            if (!Array.isArray(payload.result?.result)) {
                throw new Error(`Unexpected RPC response from ${url}`);
            }
            const rawText = bytesToUtf8(payload.result.result);
            return rawText ? JSON.parse(rawText) : null;
        } catch (error) {
            if (error.isContractError) throw error;
            lastError = error;
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    }
    throw lastError || new Error('All NEAR RPC endpoints failed');
}

export async function fetchVaultLevels(options = {}) {
    const now = Date.now();
    if (!options.forceRefresh && cachedLevels && now - cachedLevelsAt < CACHE_TTL_MS) {
        return cachedLevels;
    }
    try {
        const levels = await callView('get_vault_levels', {}, options);
        if (Array.isArray(levels) && levels.length > 0) {
            cachedLevels = levels;
            cachedLevelsAt = now;
            return levels;
        }
    } catch (error) {
        if (options.noFallback) throw error;
    }
    return cachedLevels || DEFAULT_VAULT_LEVELS;
}

export async function fetchAccountInfo(accountId, options = {}) {
    if (!accountId) return null;
    try {
        return await callView('view_account_info', { account_id: accountId }, options);
    } catch (error) {
        if (error.isContractError && /account_does_not_exist|does not exist/i.test(error.message)) {
            return null;
        }
        throw error;
    }
}

export async function fetchVaultStatus(accountId, options = {}) {
    const [accountInfo, vaultLevels] = await Promise.all([
        fetchAccountInfo(accountId, options),
        fetchVaultLevels(options),
    ]);
    return computeVaultStatus(accountInfo, vaultLevels, options.nowMs ?? Date.now());
}

export async function syncAccountRecord(db, schema, row, rpcUrl, nowMs = Date.now()) {
    try {
        const status = await fetchVaultStatus(row.accountId, { rpcUrl, nowMs });

        if (status.initialized && row.lastHarvestedAtMs && status.lastHarvestedAtMs > row.lastHarvestedAtMs) {
            const existing = await db
                .select()
                .from(schema.claims)
                .where(
                    and(
                        eq(schema.claims.userId, row.userId),
                        eq(schema.claims.accountId, row.accountId),
                        eq(schema.claims.harvestedAtMs, status.lastHarvestedAtMs)
                    )
                )
                .get();

            if (!existing) {
                const delta =
                    typeof row.lastBalanceMoon === 'number'
                        ? Math.max(0, round8(status.balanceMoon - row.lastBalanceMoon))
                        : null;
                await db
                    .insert(schema.claims)
                    .values({
                        userId: row.userId,
                        accountId: row.accountId,
                        accountName: row.name,
                        claimedMoon: delta,
                        balanceMoon: status.balanceMoon,
                        harvestedAtMs: status.lastHarvestedAtMs,
                        source: 'rpc_sync',
                    })
                    .run();
            }
        }

        const updates = status.initialized
            ? {
                lastBalanceMoon: status.balanceMoon,
                lastHarvestedAtMs: status.lastHarvestedAtMs,
                lastVaultLevel: status.vaultLevel,
                lastRatePerHour: status.productionPerHourMoon,
                lastNextClaimAtMs: status.nextClaimAtMs,
                lastCheckedAtMs: nowMs,
            }
            : { lastCheckedAtMs: nowMs };

        await db
            .update(schema.accounts)
            .set(updates)
            .where(and(eq(schema.accounts.id, row.id), eq(schema.accounts.userId, row.userId)))
            .run();

        return { ...row, ...updates, status, synced: true };
    } catch (error) {
        return { ...row, status: null, error: error.message, synced: false };
    }
}
