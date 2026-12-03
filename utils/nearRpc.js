// Read-only NEAR mainnet RPC helpers for Harvest Moon (`aa-harvest-moon.near`).

export const MOON_DECIMALS = 8;
export const DEFAULT_CONTRACT_ID = 'aa-harvest-moon.near';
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
const CACHE_TTL_MS = 3600000;

let cachedVaultLevels = null;
let cachedVaultLevelsAt = 0;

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

function getRpcList(options = {}) {
    if (Array.isArray(options.rpcUrls) && options.rpcUrls.length) return options.rpcUrls;
    const envRpc = process.env.NEAR_RPC_URL?.trim();
    return [...new Set([envRpc, ...DEFAULT_RPCS].filter(Boolean))];
}

export async function callView(methodName, args = {}, options = {}) {
    const rpcs = getRpcList(options);
    const contractId = options.contractId || process.env.HARVEST_MOON_CONTRACT || DEFAULT_CONTRACT_ID;
    const timeoutMs = options.timeoutMs ?? 10000;
    const argsBase64 = Buffer.from(JSON.stringify(args), 'utf8').toString('base64');

    let lastError = null;
    for (const url of rpcs) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: controller.signal,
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

            if (!response.ok) {
                throw new Error(`HTTP ${response.status} from ${url}`);
            }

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
            const rawText = Buffer.from(payload.result.result).toString('utf8');
            return rawText ? JSON.parse(rawText) : null;
        } catch (error) {
            if (error.isContractError) throw error;
            lastError = error;
        } finally {
            clearTimeout(timer);
        }
    }
    throw lastError || new Error('All NEAR RPC endpoints failed');
}

export async function fetchVaultLevels(options = {}) {
    const now = Date.now();
    if (!options.forceRefresh && cachedVaultLevels && now - cachedVaultLevelsAt < CACHE_TTL_MS) {
        return cachedVaultLevels;
    }
    try {
        const levels = await callView('get_vault_levels', {}, options);
        if (Array.isArray(levels) && levels.length > 0) {
            cachedVaultLevels = levels;
            cachedVaultLevelsAt = now;
            return levels;
        }
    } catch (error) {
        if (options.noFallback) throw error;
    }
    return cachedVaultLevels || DEFAULT_VAULT_LEVELS;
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
    const estimatedInStorageMoon = Math.round(productionPerHourMoon * (cappedElapsedMs / 3600000) * 1e8) / 1e8;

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

export async function fetchVaultStatus(accountId, options = {}) {
    const [accountInfo, vaultLevels] = await Promise.all([
        fetchAccountInfo(accountId, options),
        fetchVaultLevels(options),
    ]);
    return computeVaultStatus(accountInfo, vaultLevels, options.nowMs ?? Date.now());
}

const round8 = (n) => Math.round(n * 1e8) / 1e8;

export function judgeRpcClaim(beforeRpc, afterRpc) {
    if (!beforeRpc?.initialized || !afterRpc?.initialized) return null;
    if (afterRpc.lastHarvestedAtMs > beforeRpc.lastHarvestedAtMs) {
        const delta = round8(afterRpc.balanceMoon - beforeRpc.balanceMoon);
        return {
            state: 'verified',
            how: 'rpc',
            claimed: delta >= 0 ? delta : null,
            balance: afterRpc.balanceMoon,
            nextClaimAtMs: afterRpc.nextClaimAtMs,
        };
    }
    if (afterRpc.balanceMoon > beforeRpc.balanceMoon) {
        return {
            state: 'verified',
            how: 'rpc_balance',
            claimed: round8(afterRpc.balanceMoon - beforeRpc.balanceMoon),
            balance: afterRpc.balanceMoon,
            nextClaimAtMs: afterRpc.nextClaimAtMs,
        };
    }
    return {
        state: 'unchanged',
        how: 'rpc',
        claimed: 0,
        balance: afterRpc.balanceMoon,
        nextClaimAtMs: afterRpc.nextClaimAtMs,
    };
}
