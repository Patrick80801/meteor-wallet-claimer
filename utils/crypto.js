// Authenticated AES-256-GCM encryption (with legacy AES-256-CBC read compatibility),
// HMAC-SHA256 bridge request signing, secret redaction, and deterministic wallet unlock password derivation.
import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

const GCM_ALGO = 'aes-256-gcm';
const GCM_IV_LEN = 12;
const GCM_TAG_LEN = 16;
const GCM_PREFIX = 'v2:gcm:';

const CBC_ALGO = 'aes-256-cbc';
const CBC_IV_LEN = 16;

const HKDF_SALT = Buffer.from('meteor-wallet-claimer-v2-salt', 'utf8');
const HKDF_ENC_INFO = Buffer.from('vault-secret-aes-256-gcm', 'utf8');

function getMasterKeyBytes() {
    const secret = process.env.BOT_SECRET_KEY;
    if (!secret || String(secret).trim().length < 16) return null;
    return crypto.createHash('sha256').update(String(secret)).digest();
}

export function requireSecretKey() {
    const key = getMasterKeyBytes();
    if (!key) {
        throw new Error('BOT_SECRET_KEY is missing or too short (minimum 16 characters) in .env!');
    }
    return key;
}

function getGcmKey() {
    const master = requireSecretKey();
    return Buffer.from(crypto.hkdfSync('sha256', master, HKDF_SALT, HKDF_ENC_INFO, 32));
}

export function isModernCiphertext(text) {
    return typeof text === 'string' && text.startsWith(GCM_PREFIX);
}

/**
 * Encrypts plaintext with AES-256-GCM and optional Associated Authenticated Data (AAD),
 * cryptographically binding the ciphertext to its owner/account context.
 */
export function encrypt(text, aad = '') {
    try {
        const key = getGcmKey();
        const iv = crypto.randomBytes(GCM_IV_LEN);
        const cipher = crypto.createCipheriv(GCM_ALGO, key, iv, { authTagLength: GCM_TAG_LEN });
        if (aad) {
            cipher.setAAD(Buffer.from(String(aad), 'utf8'));
        }
        const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return `${GCM_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
    } catch (error) {
        console.error('Encryption failed:', error.message);
        return null;
    }
}

/**
 * Decrypts AES-256-GCM (`v2:gcm:...`) ciphertexts with authentication tag + AAD verification,
 * with read-only fallback for legacy AES-256-CBC (`<iv>:<ct>`) entries.
 */
export function decrypt(text, aad = '') {
    try {
        const raw = String(text || '');
        if (!raw) return null;

        if (raw.startsWith(GCM_PREFIX)) {
            const parts = raw.slice(GCM_PREFIX.length).split(':');
            if (parts.length !== 3) return null;
            const [ivHex, tagHex, ctHex] = parts;
            const iv = Buffer.from(ivHex, 'hex');
            const tag = Buffer.from(tagHex, 'hex');
            const ct = Buffer.from(ctHex, 'hex');
            if (iv.length !== GCM_IV_LEN || tag.length !== GCM_TAG_LEN) return null;

            const key = getGcmKey();
            const decipher = crypto.createDecipheriv(GCM_ALGO, key, iv, { authTagLength: GCM_TAG_LEN });
            if (aad) {
                decipher.setAAD(Buffer.from(String(aad), 'utf8'));
            }
            decipher.setAuthTag(tag);
            const decrypted = Buffer.concat([decipher.update(ct), decipher.final()]);
            return decrypted.toString('utf8');
        }

        // Legacy AES-256-CBC fallback for previously encrypted records
        const key = requireSecretKey();
        const textParts = raw.split(':');
        if (textParts.length < 2) return null;
        const iv = Buffer.from(textParts.shift(), 'hex');
        if (iv.length !== CBC_IV_LEN) return null;
        const encryptedText = Buffer.from(textParts.join(':'), 'hex');
        const decipher = crypto.createDecipheriv(CBC_ALGO, key, iv);
        const decrypted = Buffer.concat([decipher.update(encryptedText), decipher.final()]);
        return decrypted.toString('utf8');
    } catch {
        return null;
    }
}

/**
 * Builds canonical Associated Authenticated Data binding encrypted secrets to owner + account.
 */
export function buildSecretAad(ownerId, accountIdOrName) {
    const owner = ownerId === undefined || ownerId === null ? '' : String(ownerId).trim();
    const target = String(accountIdOrName || '').trim().toLowerCase();
    return owner || target ? `meteor:v2:${owner}:${target}` : '';
}

/**
 * Generates a deterministic 20-character strong password (`Mm1!` + 16 base64url HMAC chars)
 * for Meteor Wallet's local encryption vault when importing via seed phrase or private key.
 */
export function deriveWalletPassword(sessionId) {
    const key = requireSecretKey();
    const digest = crypto
        .createHmac('sha256', key)
        .update(`meteor-wallet-session:${String(sessionId)}`)
        .digest('base64url');
    return `Mm1!${digest.slice(0, 16)}`;
}

/**
 * Computes canonical HMAC-SHA256 signature for authenticated bridge requests.
 */
export function signBridgeRequest(secret, { method, path, timestamp, nonce, rawBody = '' }) {
    const bodyHash = crypto.createHash('sha256').update(String(rawBody)).digest('hex');
    const canonical = `${String(method).toUpperCase()}\n${String(path)}\n${String(timestamp)}\n${String(nonce)}\n${bodyHash}`;
    return crypto.createHmac('sha256', String(secret)).update(canonical).digest('hex');
}

export function verifyBridgeSignature(secret, params, providedHex) {
    if (!providedHex || typeof providedHex !== 'string' || !/^[0-9a-f]{64}$/i.test(providedHex)) {
        return false;
    }
    const expected = Buffer.from(signBridgeRequest(secret, params), 'hex');
    const actual = Buffer.from(providedHex.toLowerCase(), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
}

/**
 * Scrubs private keys, bearer tokens, and mnemonic-like sequences from logs and error strings.
 */
export function redactSecrets(input) {
    let text = String(input ?? '');
    text = text.replace(/ed25519:[1-9A-HJ-NP-Za-km-z]{20,120}/g, 'ed25519:[REDACTED]');
    text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
    text = text.replace(/\b(?:[a-z]{2,12}\s+){11,23}[a-z]{2,12}\b/g, '[REDACTED_PHRASE]');
    return text;
}
