// Shared atomic file helpers: writes land completely or not at all so crashes never corrupt accounts or schedules.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export const dataPath = (name) => path.join(process.env.METEOR_DATA_DIR || APP_DIR, name);

export function writeFileAtomic(file, data, mode) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`);
    try {
        const fd = fs.openSync(tmp, 'w', mode ?? 0o644);
        try {
            fs.writeFileSync(fd, data);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        if (mode !== undefined) fs.chmodSync(tmp, mode);
        fs.renameSync(tmp, file);
    } catch (error) {
        try { fs.unlinkSync(tmp); } catch { /* temporary file may not exist */ }
        throw error;
    }
}

// Returns { value, text } on valid JSON, { missing: true } if absent, or { error } on read/parse failure.
export function readJson(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        return error.code === 'ENOENT' ? { missing: true } : { error };
    }
    try {
        return { value: JSON.parse(text), text };
    } catch (error) {
        return { error };
    }
}
