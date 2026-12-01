import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meteor-stores-'));
process.env.METEOR_DATA_DIR = dir;
process.env.METEOR_LOG = 'line';
process.env.BOT_SECRET_KEY = 'unit-test-secret-key-for-meteor-claimer';

const { loadAccounts, saveAccounts, loadSettings, saveSettings, DEFAULT_SETTINGS } = await import('../utils/storage.js');
const { getClaimTime, setClaimTime, copyClaimSchedule, removeClaimSchedule, secondsOf, minutesOf, updateClaimTime } = await import('../utils/activity.js');
const { recordClaim, loadClaims, loadNotifyState, saveNotifyState } = await import('../utils/history.js');
const {
    encrypt,
    decrypt,
    deriveWalletPassword,
    buildSecretAad,
    isModernCiphertext,
    signBridgeRequest,
    verifyBridgeSignature,
    redactSecrets,
} = await import('../utils/crypto.js');

const file = (name) => path.join(dir, name);
const reset = () => { for (const name of fs.readdirSync(dir)) fs.rmSync(file(name)); };
const quietly = (fn) => { const original = console.error; console.error = () => {}; try { return fn(); } finally { console.error = original; } };

test('accounts are saved with .bak backup and atomic cleanup', () => {
    reset();
    assert.deepEqual(loadAccounts(), []);
    assert.equal(saveAccounts([{ name: 'A', encrypted: 'x', addedBy: 1 }]), true);
    assert.equal(saveAccounts([{ name: 'A', encrypted: 'x', addedBy: 1 }, { name: 'B', encrypted: 'y', addedBy: 1 }]), true);
    assert.equal(loadAccounts().length, 2);
    assert.equal(JSON.parse(fs.readFileSync(file('accounts.json.bak'), 'utf8')).length, 1);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
});

test('corrupt accounts.json falls back to backup without overwriting good backup', () => {
    reset();
    saveAccounts([{ name: 'A', encrypted: 'x', addedBy: 1 }]);
    saveAccounts([{ name: 'A', encrypted: 'x', addedBy: 1 }, { name: 'B', encrypted: 'y', addedBy: 1 }]);
    fs.writeFileSync(file('accounts.json'), '[{"name": "A"');
    assert.deepEqual(quietly(() => loadAccounts()).map((a) => a.name), ['A']);
    saveAccounts([{ name: 'A', encrypted: 'x', addedBy: 1 }, { name: 'C', encrypted: 'z', addedBy: 1 }]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file('accounts.json.bak'), 'utf8')).map((a) => a.name), ['A']);
    assert.deepEqual(loadAccounts().map((a) => a.name), ['A', 'C']);
});

test('unreadable main and backup throws instead of wiping accounts', () => {
    reset();
    fs.writeFileSync(file('accounts.json'), '{bad');
    fs.writeFileSync(file('accounts.json.bak'), '{bad');
    assert.throws(() => quietly(() => loadAccounts()), /refusing/);
});

test('settings fill defaults and survive corrupt settings.json', () => {
    reset();
    assert.deepEqual(loadSettings(), DEFAULT_SETTINGS);
    saveSettings({ claimDelay: 120, notifyMode: 'each' });
    assert.equal(loadSettings().claimDelay, 120);
    assert.equal(loadSettings().postClaimDelay, 45000);
    fs.writeFileSync(file('settings.json'), 'not json');
    assert.deepEqual(quietly(() => loadSettings()), DEFAULT_SETTINGS);
});

test('schedule supports set, read, copy, remove, and corrupt quarantine', () => {
    reset();
    const at = setClaimTime('A', Date.UTC(2026, 10, 20, 12, 0));
    assert.equal(at, '2026-11-20T12:00:00.000Z');
    assert.equal(getClaimTime('A'), at);
    assert.equal(getClaimTime('missing'), false);
    copyClaimSchedule('A', 'B');
    assert.equal(getClaimTime('B'), at);
    removeClaimSchedule('A');
    assert.equal(getClaimTime('A'), false);

    const later = new Date(updateClaimTime('C', '59:04')).getTime();
    assert.ok(Math.abs(later - (Date.now() + (59 * 60 + 4) * 1000)) < 5000);

    fs.writeFileSync(file('account-info.json'), '[{"name":"A"');
    assert.equal(getClaimTime('A'), false);
    assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith('account-info.json.corrupt-')).length, 1);
});

test('secondsOf and minutesOf parse Meteor countdown and text durations', () => {
    assert.equal(secondsOf('59:04'), 59 * 60 + 4);
    assert.equal(secondsOf('1:59:04'), 3600 + 59 * 60 + 4);
    assert.equal(minutesOf('59:04'), 60);
    assert.equal(minutesOf('2h 5m'), 125);
    assert.equal(minutesOf('2h'), 120);
    assert.equal(minutesOf('45m'), 45);
    assert.equal(minutesOf('1h 60m'), 120);
    assert.equal(minutesOf(''), null);
    assert.equal(minutesOf(null), null);
});

test('claim history retains 14 days and notify state round-trips', () => {
    reset();
    const now = Date.UTC(2026, 10, 20, 12, 0);
    recordClaim({ at: now - 15 * 86400000, account: 'A', claimed: 1 }, now);
    recordClaim({ at: now - 86400000, account: 'A', claimed: 2 }, now);
    recordClaim({ at: now, account: 'A', claimed: 3 }, now);
    assert.deepEqual(loadClaims().map((c) => c.claimed), [2, 3]);
    saveNotifyState({ 5: { day: '2026-11-20', messageId: 42 } });
    assert.equal(loadNotifyState()[5].messageId, 42);
});

test('crypto AES-256-GCM + AAD round-trips, rejects tampering/wrong AAD, redacts secrets, and signs bridge requests', async () => {
    const crypto = await import('crypto');
    const secret = 'ed25519:3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy';
    const aad = buildSecretAad('101', 'alice.near');
    const cipher = encrypt(secret, aad);
    assert.ok(cipher && isModernCiphertext(cipher));
    assert.equal(decrypt(cipher, aad), secret);
    assert.equal(decrypt(cipher, buildSecretAad('202', 'alice.near')), null);
    assert.equal(decrypt(cipher), null);

    // Tampered auth tag or ciphertext must fail authentication
    const parts = cipher.split(':');
    parts[4] = parts[4].slice(0, -2) + (parts[4].endsWith('00') ? 'ff' : '00');
    assert.equal(decrypt(parts.join(':'), aad), null);
    assert.equal(decrypt('invalid'), null);

    // Backward-compatible decryption of legacy AES-256-CBC ciphertext
    const legacyKey = crypto.createHash('sha256').update(process.env.BOT_SECRET_KEY).digest();
    const legacyIv = crypto.randomBytes(16);
    const legacyCipher = crypto.createCipheriv('aes-256-cbc', legacyKey, legacyIv);
    const legacyEnc = Buffer.concat([legacyCipher.update(secret, 'utf8'), legacyCipher.final()]);
    assert.equal(decrypt(`${legacyIv.toString('hex')}:${legacyEnc.toString('hex')}`), secret);

    // Secret redaction
    assert.equal(redactSecrets(`Failed with ${secret}`), 'Failed with ed25519:[REDACTED]');
    assert.equal(redactSecrets('Authorization: Bearer supersecretvalue123'), 'Authorization: Bearer [REDACTED]');
    assert.equal(
        redactSecrets('seed: alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu'),
        'seed: [REDACTED_PHRASE]'
    );

    // Bridge HMAC signing
    const sigParams = { method: 'POST', path: '/api/accounts', timestamp: '1700000000000', nonce: 'abcdef1234567890', rawBody: '{"a":1}' };
    const sig = signBridgeRequest('bridge-secret-123456', sigParams);
    assert.equal(verifyBridgeSignature('bridge-secret-123456', sigParams, sig), true);
    assert.equal(verifyBridgeSignature('bridge-secret-123456', { ...sigParams, rawBody: '{"a":2}' }, sig), false);

    const pw1 = deriveWalletPassword('main_meteor');
    const pw2 = deriveWalletPassword('main_meteor');
    const pwOther = deriveWalletPassword('alt_meteor');
    assert.equal(pw1, pw2);
    assert.notEqual(pw1, pwOther);
    assert.ok(pw1.length >= 16);
    assert.match(pw1, /[A-Z]/);
    assert.match(pw1, /[a-z]/);
    assert.match(pw1, /[0-9]/);
    assert.match(pw1, /[^A-Za-z0-9]/);
});
