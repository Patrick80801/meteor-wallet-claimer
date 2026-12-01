import fs from 'fs';
import moment from 'moment';
import { log, logWarning } from './logger.js';
import { dataPath, readJson, writeFileAtomic } from './fsx.js';

const schedulePath = () => dataPath('account-info.json');

// Corrupt schedules are quarantined so every account becomes immediately due and self-heals on the next check.
function readSchedule() {
    const read = readJson(schedulePath());
    if (read.missing) return [];
    if (Array.isArray(read.value)) return read.value;
    try {
        fs.renameSync(schedulePath(), `${schedulePath()}.corrupt-${Date.now()}`);
    } catch { /* if move fails, next write overwrites it */ }
    logWarning('Schedule', 'account-info.json was unreadable; set aside, timers will rebuild it');
    return [];
}

const writeSchedule = (list) => writeFileAtomic(schedulePath(), JSON.stringify(list, null, 2));

export function getClaimTime(name) {
    const claim = readSchedule().find((item) => item.name === name);
    return claim ? claim.claimTime : false;
}

export function copyClaimSchedule(oldName, newName) {
    if (oldName === newName) return;
    const list = readSchedule();
    const old = list.find((item) => item.name === oldName);
    const next = list.filter((item) => item.name !== newName);
    if (old) next.push({ ...old, name: newName });
    writeSchedule(next);
}

export function removeClaimSchedule(name) {
    writeSchedule(readSchedule().filter((item) => item.name !== name));
}

/**
 * Parses durations from either Meteor Wallet's countdown format (`"Next Harvest : 59:04"`, `"119:30"`,
 * `"1:59:04"`) or text durations (`"2h 5m"`, `"2h"`, `"45m"`, `"1h 60m"`, `"30s"`) into total seconds.
 */
export function secondsOf(extractedTime) {
    const text = String(extractedTime || '').trim();
    if (!text) return null;

    const hms = text.match(/(\d+)\s*:\s*(\d{1,2})\s*:\s*(\d{1,2})/);
    if (hms) {
        const hours = parseInt(hms[1], 10);
        const mins = parseInt(hms[2], 10);
        const secs = parseInt(hms[3], 10);
        if (mins < 60 && secs < 60) return hours * 3600 + mins * 60 + secs;
    }

    const ms = text.match(/(\d+)\s*:\s*(\d{1,2})/);
    if (ms) {
        const mins = parseInt(ms[1], 10);
        const secs = parseInt(ms[2], 10);
        if (secs < 60) return mins * 60 + secs;
    }

    const hours = text.match(/(\d+)\s*h\b/i);
    const minutes = text.match(/(\d+)\s*m\b/i);
    const seconds = text.match(/(\d+)\s*s\b/i);
    if (!hours && !minutes && !seconds) return null;

    return (
        (hours ? parseInt(hours[1], 10) * 3600 : 0) +
        (minutes ? parseInt(minutes[1], 10) * 60 : 0) +
        (seconds ? parseInt(seconds[1], 10) : 0)
    );
}

export function minutesOf(extractedTime) {
    const totalSeconds = secondsOf(extractedTime);
    if (totalSeconds === null) return null;
    return Math.ceil(totalSeconds / 60);
}

export function setClaimTime(accountName, when) {
    const list = readSchedule();
    const iso = new Date(when).toISOString();
    const existing = list.find((acc) => acc.name === accountName);
    if (existing) existing.claimTime = iso;
    else list.push({ name: accountName, claimTime: iso });
    writeSchedule(list);
    log(accountName, `Next claim time: ${moment(iso).format('lll')}`);
    return iso;
}

export function updateClaimTime(accountName, extractedTime) {
    const secs = secondsOf(extractedTime);
    return setClaimTime(accountName, Date.now() + (secs || 0) * 1000);
}
