// Stores two weeks of claim history (claims-log.json) and daily card message pointers (notify-state.json).
import { dataPath, readJson, writeFileAtomic } from './fsx.js';

const historyPath = () => dataPath('claims-log.json');
const statePath = () => dataPath('notify-state.json');
const KEEP_MS = 14 * 86400000;

export function loadClaims() {
    const read = readJson(historyPath());
    return Array.isArray(read.value) ? read.value : [];
}

// entry: { at, account, chatId, state: 'verified' | 'unknown', how, claimed, balance }
export function recordClaim(entry, now = Date.now()) {
    const kept = loadClaims().filter((item) => now - item.at < KEEP_MS);
    kept.push(entry);
    writeFileAtomic(historyPath(), JSON.stringify(kept), 0o600);
}

export function loadNotifyState() {
    const read = readJson(statePath());
    return read.value && typeof read.value === 'object' && !Array.isArray(read.value) ? read.value : {};
}

export function saveNotifyState(state) {
    writeFileAtomic(statePath(), JSON.stringify(state), 0o600);
}
