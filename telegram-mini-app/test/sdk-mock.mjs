function getStore() {
    if (!globalThis.__TGCLOUD_MOCK__) {
        globalThis.__TGCLOUD_MOCK__ = {
            tables: new Map(),
            autoIds: new Map(),
            apiCalls: [],
            fetchHandler: async () => {
                throw new Error('fetchHandler not configured in test');
            },
        };
    }
    return globalThis.__TGCLOUD_MOCK__;
}

export function resetMockStore(fetchHandler) {
    const store = getStore();
    store.tables = new Map();
    store.autoIds = new Map();
    store.apiCalls = [];
    if (fetchHandler) store.fetchHandler = fetchHandler;
}

export function getApiCalls() {
    return getStore().apiCalls;
}

function getRows(tableDef) {
    const store = getStore();
    if (!store.tables.has(tableDef.$name)) store.tables.set(tableDef.$name, []);
    return store.tables.get(tableDef.$name);
}

function evalCond(row, cond) {
    if (!cond) return true;
    if (cond.type === 'eq') return row[cond.col.prop] === cond.val;
    if (cond.type === 'and') return cond.conds.every((c) => evalCond(row, c));
    return true;
}

function applyDefaults(tableDef, row) {
    const store = getStore();
    const out = { ...row };
    for (const [prop, col] of Object.entries(tableDef.$columns)) {
        if (out[prop] === undefined) {
            if (col.isAutoIncrement) {
                const next = (store.autoIds.get(tableDef.$name) || 0) + 1;
                store.autoIds.set(tableDef.$name, next);
                out[prop] = next;
            } else if (col.defaultVal !== undefined) {
                out[prop] = typeof col.defaultVal === 'function' ? col.defaultVal() : col.defaultVal;
            } else {
                out[prop] = null;
            }
        }
    }
    return out;
}

export class EndpointError extends Error {
    constructor(message, parameters = {}) {
        super(message);
        this.name = 'EndpointError';
        this.parameters = parameters;
    }
}

export class BotApiError extends Error {
    constructor(code, description, method, parameters = {}) {
        super(description);
        this.name = 'BotApiError';
        this.code = code;
        this.description = description;
        this.method = method;
        this.parameters = parameters;
    }
}

export const api = {
    async sendMessage(params) {
        getStore().apiCalls.push({ method: 'sendMessage', params });
        return { message_id: getStore().apiCalls.length, ...params };
    },
    async editMessageText(params) {
        getStore().apiCalls.push({ method: 'editMessageText', params });
        return { message_id: params.message_id, ...params };
    },
    async answerCallbackQuery(params) {
        getStore().apiCalls.push({ method: 'answerCallbackQuery', params });
        return true;
    },
    async deleteMessage(params) {
        getStore().apiCalls.push({ method: 'deleteMessage', params });
        return true;
    },
};

export async function fetch(url, init) {
    return getStore().fetchHandler(url, init);
}

export const db = {
    select() {
        const q = {
            _table: null,
            _where: null,
            _order: [],
            _limit: null,
            from(tbl) {
                q._table = tbl;
                return q;
            },
            where(...conds) {
                q._where = conds.length > 1 ? { type: 'and', conds } : conds[0];
                return q;
            },
            orderBy(...orders) {
                q._order = orders;
                return q;
            },
            limit(n) {
                q._limit = n;
                return q;
            },
            async all() {
                let rows = getRows(q._table).filter((r) => evalCond(r, q._where)).map((r) => ({ ...r }));
                if (q._order.length) {
                    rows.sort((a, b) => {
                        for (const ord of q._order) {
                            const av = a[ord.col.prop] ?? 0;
                            const bv = b[ord.col.prop] ?? 0;
                            if (av !== bv) return ord.dir === 'desc' ? (bv > av ? 1 : -1) : (av > bv ? 1 : -1);
                        }
                        return 0;
                    });
                }
                if (q._limit !== null) rows = rows.slice(0, q._limit);
                return rows;
            },
            async get() {
                const list = await q.all();
                return list[0] || null;
            },
        };
        return q;
    },
    insert(tbl) {
        const q = {
            _values: [],
            _conflict: null,
            _returning: false,
            values(val) {
                q._values = Array.isArray(val) ? val : [val];
                return q;
            },
            onConflictDoUpdate(cfg) {
                q._conflict = cfg;
                return q;
            },
            returning() {
                q._returning = true;
                return q;
            },
            async run() {
                const tableRows = getRows(tbl);
                const affected = [];
                for (const raw of q._values) {
                    if (q._conflict?.target) {
                        const keyProp = q._conflict.target.prop;
                        const existing = tableRows.find((r) => r[keyProp] === raw[keyProp]);
                        if (existing) {
                            for (const [k, v] of Object.entries(q._conflict.set || {})) {
                                existing[k] = v?.__isSql ? Date.now() : v;
                            }
                            affected.push({ ...existing });
                            continue;
                        }
                    }
                    const full = applyDefaults(tbl, raw);
                    tableRows.push(full);
                    affected.push({ ...full });
                }
                return q._returning ? affected : { rowsAffected: affected.length };
            },
        };
        return q;
    },
    update(tbl) {
        const q = {
            _set: {},
            _where: null,
            set(vals) {
                q._set = vals;
                return q;
            },
            where(...conds) {
                q._where = conds.length > 1 ? { type: 'and', conds } : conds[0];
                return q;
            },
            async run() {
                let count = 0;
                for (const row of getRows(tbl)) {
                    if (evalCond(row, q._where)) {
                        for (const [k, v] of Object.entries(q._set)) {
                            row[k] = v?.__isSql ? Date.now() : v;
                        }
                        count += 1;
                    }
                }
                return { rowsAffected: count };
            },
        };
        return q;
    },
    delete(tbl) {
        const q = {
            _where: null,
            where(...conds) {
                q._where = conds.length > 1 ? { type: 'and', conds } : conds[0];
                return q;
            },
            async run() {
                const tableRows = getRows(tbl);
                let removed = 0;
                for (let i = tableRows.length - 1; i >= 0; i--) {
                    if (evalCond(tableRows[i], q._where)) {
                        tableRows.splice(i, 1);
                        removed += 1;
                    }
                }
                return { rowsAffected: removed };
            },
        };
        return q;
    },
};
