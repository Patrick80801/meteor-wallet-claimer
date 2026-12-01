import { dataPath, readJson, writeFileAtomic } from './fsx.js';

const accountsPath = () => dataPath('accounts.json');
const backupPath = () => dataPath('accounts.json.bak');
const settingsPath = () => dataPath('settings.json');

export const DEFAULT_SETTINGS = {
    claimDelay: 300,
    jitterMinSeconds: 95,
    jitterMaxSeconds: 1680,
    postClaimDelay: 45000,
    finalDelay: 5000,
    notificationsEnabled: true,
    notifyMode: 'card',
};

export function loadSettings() {
    const read = readJson(settingsPath());
    if (read.error) console.error('Settings unreadable, using defaults:', read.error.message);
    const saved = read.value && typeof read.value === 'object' && !Array.isArray(read.value) ? read.value : {};
    return { ...DEFAULT_SETTINGS, ...saved };
}

export function saveSettings(settings) {
    try {
        writeFileAtomic(settingsPath(), JSON.stringify(settings, null, 4), 0o600);
        return true;
    } catch (error) {
        console.error('Error saving settings:', error.message);
        return false;
    }
}

let usingBackup = false;

// Loads accounts.json or falls back to accounts.json.bak. Throws if both exist and are unreadable so secrets are never overwritten.
export function loadAccounts() {
    const main = readJson(accountsPath());
    if (main.missing) return [];
    if (Array.isArray(main.value)) {
        usingBackup = false;
        return main.value;
    }
    const backup = readJson(backupPath());
    if (Array.isArray(backup.value)) {
        if (!usingBackup) console.error('accounts.json is unreadable; using accounts.json.bak until the next save repairs it');
        usingBackup = true;
        return backup.value;
    }
    console.error('Error loading accounts; refusing to use an empty list:', (main.error || new Error('not a list')).message);
    throw new Error('Account storage unreadable; refusing to modify accounts');
}

export function saveAccounts(accounts) {
    try {
        const current = readJson(accountsPath());
        if (Array.isArray(current.value)) writeFileAtomic(backupPath(), current.text, 0o600);
        writeFileAtomic(accountsPath(), JSON.stringify(accounts, null, 4), 0o600);
        usingBackup = false;
        return true;
    } catch (error) {
        console.error('Error saving accounts:', error.message);
        return false;
    }
}
