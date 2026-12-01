function makeCol(sqlName) {
    const col = {
        sqlName,
        prop: sqlName,
        isAutoIncrement: false,
        defaultVal: undefined,
        primaryKey(opts = {}) {
            if (opts.autoIncrement) col.isAutoIncrement = true;
            return col;
        },
        notNull() { return col; },
        unique() { return col; },
        default(v) {
            col.defaultVal = v?.__isSql ? () => Math.floor(Date.now() / 1000) : v;
            return col;
        },
    };
    return col;
}

export const integer = (name) => makeCol(name);
export const text = (name) => makeCol(name);
export const real = (name) => makeCol(name);
export const boolean = (name) => makeCol(name);
export const json = (name) => makeCol(name);

export function table(name, columns, extras) {
    const cols = {};
    for (const [prop, col] of Object.entries(columns)) {
        col.prop = prop;
        cols[prop] = col;
    }
    if (typeof extras === 'function') extras(cols);
    return Object.assign(cols, { $name: name, $columns: cols });
}

export const index = () => ({ on: () => ({}) });
export const uniqueIndex = () => ({ on: () => ({}) });
export const eq = (col, val) => ({ type: 'eq', col, val });
export const and = (...conds) => ({ type: 'and', conds });
export const asc = (col) => ({ dir: 'asc', col });
export const desc = (col) => ({ dir: 'desc', col });
export const sql = () => ({ __isSql: true });
