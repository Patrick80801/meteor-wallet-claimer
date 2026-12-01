// Playwright browser automation for Meteor Wallet (`wallet.meteorwallet.app`) and Harvest Moon.
import fs from 'fs';
import path from 'path';
import { chromium } from 'playwright';
import { dataPath } from './fsx.js';
import { buildSecretAad, decrypt, deriveWalletPassword, redactSecrets } from './crypto.js';
import { parseMoonScreen, judgeClaim } from './moonscreen.js';
import { fetchVaultStatus } from './nearRpc.js';
import { humanPause, naturalRandomMs, nextClaimWithJitter, retryAtWithJitter } from './jitter.js';
import { log, logError, logSuccess, logWarning } from './logger.js';

export const METEOR_BASE_URL = 'https://wallet.meteorwallet.app';
export const METEOR_HARVEST_URL = `${METEOR_BASE_URL}/wallet/harvest_moon/harvest`;
export const METEOR_IMPORT_URL = `${METEOR_BASE_URL}/add_wallet/import_wallet`;

const NEAR_ID_RE = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?:near|tg)|[0-9a-f]{64})$/;
const RETRY_MINUTES = 10;
const UNPARSED_RETRY_MINUTES = 15;

export const sessionIdOf = (name) => (name || 'default').replace(/[^a-z0-9]/gi, '_').toLowerCase();

export function accountKeyOf(account) {
    if (account?.addedBy != null && String(account.addedBy).trim() !== '') {
        const safeOwner = String(account.addedBy).replace(/[^a-z0-9]/gi, '');
        return `u${safeOwner}_${sessionIdOf(account.accountId || account.name)}`;
    }
    return sessionIdOf(account?.name);
}

export function resolveSessionDir(accountOrKey) {
    const sessionsRoot = path.resolve(dataPath('sessions'));
    const folder = typeof accountOrKey === 'object' ? accountKeyOf(accountOrKey) : sessionIdOf(accountOrKey);
    const resolved = path.resolve(sessionsRoot, folder);
    if (!resolved.startsWith(`${sessionsRoot}${path.sep}`)) {
        throw new Error('Invalid session directory path');
    }
    return resolved;
}

export function resolveBrowserExecutable() {
    if (process.env.CHROMIUM_EXECUTABLE_PATH && fs.existsSync(process.env.CHROMIUM_EXECUTABLE_PATH)) {
        return process.env.CHROMIUM_EXECUTABLE_PATH;
    }
    try {
        const pwPath = chromium.executablePath();
        if (pwPath && fs.existsSync(pwPath)) return pwPath;
    } catch { /* fallback to system browsers */ }

    const candidates =
        process.platform === 'win32'
            ? [
                path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
                path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
                process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
                path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
                path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
            ]
            : [
                '/usr/bin/google-chrome',
                '/usr/bin/chromium-browser',
                '/usr/bin/chromium',
                '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            ];

    for (const candidate of candidates) {
        if (candidate && fs.existsSync(candidate)) return candidate;
    }
    return chromium.executablePath();
}

export async function launchAccountContext(accountOrKey, options = {}) {
    const sessionsRoot = path.resolve(dataPath('sessions'));
    fs.mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
    const userDataDir = resolveSessionDir(accountOrKey);
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(userDataDir, 0o700); } catch { /* Windows ignores POSIX chmod */ }

    const headless = options.headless ?? process.env.HEADLESS === 'true';
    const args = ['--disable-gpu'];
    if (process.platform === 'linux') args.push('--no-sandbox');
    if (!headless && !options.interactive && process.env.SHOW_BROWSER_WINDOW !== 'true') {
        args.push('--window-position=-2400,-2400');
    }

    return chromium.launchPersistentContext(userDataDir, {
        executablePath: resolveBrowserExecutable(),
        headless,
        viewport: { width: 412, height: 915 },
        slowMo: options.slowMo ?? (headless ? 0 : 80),
        args,
    });
}

function normalizeCandidateId(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/^"|"$/g, '').toLowerCase();
    if (!cleaned || cleaned.includes('...')) return null;
    return NEAR_ID_RE.test(cleaned) ? cleaned : null;
}

export async function detectAccountIdFromPage(page) {
    try {
        const result = await page.evaluate(() => {
            const out = [];
            const selected = localStorage.getItem('selectedAccountId');
            if (selected) out.push(selected);
            const allRaw = localStorage.getItem('allAccounts');
            if (allRaw) {
                try {
                    const parsed = JSON.parse(allRaw);
                    if (Array.isArray(parsed)) {
                        for (const item of parsed) {
                            if (typeof item === 'string') out.push(item);
                            else if (item?.id) out.push(item.id);
                            else if (item?.accountId) out.push(item.accountId);
                        }
                    }
                } catch { /* ignore malformed legacy cache */ }
            }
            const header = document.querySelector('header') || document.body;
            if (header) {
                for (const el of header.querySelectorAll('p, span, div, button')) {
                    const txt = (el.textContent || '').trim();
                    if (txt && txt.length <= 70 && !txt.includes('\n')) out.push(txt);
                }
            }
            return out;
        });
        for (const candidate of result || []) {
            const valid = normalizeCandidateId(candidate);
            if (valid) return valid;
        }
    } catch { /* ignore */ }
    return null;
}

async function readScreen(page) {
    try {
        const text = await page.evaluate(() => document.body?.innerText || '');
        return parseMoonScreen(text);
    } catch {
        return null;
    }
}

async function isVisible(locator, timeout = 1500) {
    try {
        await locator.waitFor({ state: 'visible', timeout });
        return true;
    } catch {
        return false;
    }
}

async function clickFirstVisible(page, candidates, timeout = 1000) {
    for (const locator of candidates) {
        try {
            if (await locator.isVisible()) {
                await locator.click({ timeout });
                return true;
            }
        } catch { /* continue to next candidate */ }
    }
    return false;
}

export async function unlockIfNeeded(page, password, timeout = 30000) {
    const unlockBtn = page.locator('button[type="submit"]').filter({ hasText: /^\s*Unlock\s*$/i }).first();
    const pwdInput = page.locator('input[placeholder="Enter Password"]').first();
    const confirmInput = page.locator('input[placeholder="Confirm Password"]').first();

    if (!(await isVisible(unlockBtn, 2000)) || (await confirmInput.isVisible().catch(() => false))) {
        return { needed: false, unlocked: true };
    }
    if (!password) {
        return { needed: true, unlocked: false, reason: 'wallet is locked and no unlock password is saved' };
    }

    await pwdInput.fill(password);
    await unlockBtn.click();

    try {
        await unlockBtn.waitFor({ state: 'hidden', timeout });
        return { needed: true, unlocked: true };
    } catch {
        const errorText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
        const invalid = /incorrect|wrong|invalid password/i.test(errorText);
        return {
            needed: true,
            unlocked: false,
            reason: invalid ? 'saved wallet password was rejected by Meteor Wallet' : 'unlock timed out',
        };
    }
}

async function ensurePasswordStep(page, password, timeout) {
    const confirmInput = page.locator('input[placeholder="Confirm Password"]').first();
    const pwdInput = page.locator('input[placeholder="Enter Password"]').first();

    if (await isVisible(confirmInput, 2500)) {
        await pwdInput.fill(password);
        await confirmInput.fill(password);
        const checkbox = page.locator('input[type="checkbox"]').first();
        if (await checkbox.count()) {
            if (!(await checkbox.isChecked().catch(() => false))) {
                const control = page.locator('.chakra-checkbox__control').first();
                if (await control.isVisible().catch(() => false)) {
                    await control.click();
                } else {
                    const label = page.locator('label').filter({ hasText: /Terms of Service/i }).first();
                    if (await label.isVisible().catch(() => false)) {
                        await label.click({ position: { x: 8, y: 10 } });
                    } else {
                        await checkbox.check({ force: true });
                    }
                }
            }
        }
        const continueBtn = page.locator('button[type="submit"]').filter({ hasText: /Continue/i }).first();
        await continueBtn.waitFor({ state: 'visible', timeout });
        await continueBtn.click({ timeout });
        await page.waitForTimeout(1200);
        return;
    }

    await unlockIfNeeded(page, password, timeout);
}

export async function importExistingWallet(page, account, secret, password, timeout = 30000) {
    const trimmed = String(secret || '').trim();
    if (!trimmed) throw new Error('missing decrypted wallet secret');

    const isSeedPhrase = trimmed.split(/\s+/).length >= 12;
    const methodLabel = isSeedPhrase ? 'Secret Phrase' : 'Private Key';

    log(account.name, `Importing existing wallet via ${methodLabel}...`);
    await page.goto(METEOR_IMPORT_URL, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForTimeout(1800);

    await ensurePasswordStep(page, password, timeout);

    const methodCard = page.getByText(methodLabel, { exact: true }).first();
    await methodCard.waitFor({ state: 'visible', timeout });
    await methodCard.click({ timeout: 5000 });

    const continueBtn = page.locator('button').filter({ hasText: /^\s*Continue\s*$/i }).first();
    if (await isVisible(continueBtn, 2500)) {
        await continueBtn.click({ timeout: 5000 });
    }

    const secretInput = page.locator('textarea:visible:not([disabled])').first();
    await secretInput.waitFor({ state: 'visible', timeout });
    await secretInput.fill(trimmed);
    await page.waitForTimeout(800);

    const findBtn = page.locator('button').filter({ hasText: /Find my account/i }).first();
    await findBtn.waitFor({ state: 'visible', timeout });
    await findBtn.click({ timeout: 10000 });

    const escapedId = account.accountId ? account.accountId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null;
    const accountBtn = escapedId
        ? page.locator('button').filter({ hasText: new RegExp(escapedId, 'i') }).first()
        : page.locator('button').filter({ hasText: /\.(?:near|tg)\b|[0-9a-f]{64}/i }).first();

    await accountBtn.waitFor({ state: 'visible', timeout: Math.min(timeout, 20000) });
    await accountBtn.click({ timeout: 5000 });

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        if (/\/wallet(?:\b|\/)/.test(page.url())) break;
        const finishBtn = page
            .locator('button')
            .filter({ hasText: /^\s*(?:Import Selected Accounts|Back to Home|Go to Wallet|Continue|Done)\s*$/i })
            .first();
        if ((await finishBtn.isVisible().catch(() => false)) && (await finishBtn.isEnabled().catch(() => false))) {
            await finishBtn.click({ timeout: 3000 }).catch(() => {});
        }
        await page.waitForTimeout(700);
    }

    await page.waitForURL(/\/wallet(?:\b|\/)/, { timeout: 10000 }).catch(() => {});
}

export async function navigateToHarvestMoon(page, password, timeout = 30000) {
    await page.goto(METEOR_HARVEST_URL, { waitUntil: 'domcontentloaded', timeout });

    // Wait up to 8s for Meteor SPA to hydrate & redirect (e.g. to /add_wallet on empty profile or unlock screen)
    const hydrateDeadline = Date.now() + 8000;
    let initialScreen = null;
    while (Date.now() < hydrateDeadline) {
        if (page.url().includes('/add_wallet')) return 'needs_setup';
        initialScreen = await readScreen(page);
        if (initialScreen?.blockedByWaf) {
            return 'blocked by Cloudflare WAF (HTTP 403) on this network';
        }
        if (initialScreen?.needsSetup) return 'needs_setup';
        if (initialScreen?.needsUnlock || initialScreen?.readable || initialScreen?.needsInit) break;
        await page.waitForTimeout(1000);
    }

    if (page.url().includes('/add_wallet') || initialScreen?.needsSetup) {
        return 'needs_setup';
    }

    const unlockResult = await unlockIfNeeded(page, password, timeout);
    if (!unlockResult.unlocked) {
        return unlockResult.reason;
    }

    if (page.url().includes('/add_wallet')) {
        return 'needs_setup';
    }

    if (!page.url().includes('/harvest_moon')) {
        const moonTab = page.getByText('$MOON', { exact: true }).first();
        if (await moonTab.isVisible().catch(() => false)) {
            await moonTab.click();
            await page.waitForTimeout(1500);
        }
        if (!page.url().includes('/harvest_moon')) {
            await page.goto(METEOR_HARVEST_URL, { waitUntil: 'domcontentloaded', timeout });
            await page.waitForTimeout(1500);
        }
    }

    return 'ok';
}

async function waitForHarvestScreen(page, timeout = 30000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const screen = await readScreen(page);
        if (screen && (screen.readable || screen.needsInit || screen.needsUnlock || screen.needsSetup)) {
            return screen;
        }
        await page.waitForTimeout(1000);
    }
    return readScreen(page);
}

async function settlePostHarvest(page, account, detectedAccountId, beforeRpc, postClaimDelayMs) {
    const deadline = Date.now() + postClaimDelayMs;
    let afterRpc = null;

    while (Date.now() < deadline) {
        await clickFirstVisible(page, [
            page.locator('button').filter({ hasText: /Click to reveal prize/i }).first(),
            page.getByText(/Click to reveal prize/i).first(),
        ]);
        await clickFirstVisible(page, [
            page.locator('button').filter({ hasText: /Click to continue/i }).first(),
            page.getByText(/Click to continue/i).first(),
        ]);
        await clickFirstVisible(page, [
            page.locator('button').filter({ hasText: /^\s*Close\s*$/i }).first(),
        ]);

        if (detectedAccountId) {
            afterRpc = await fetchVaultStatus(detectedAccountId).catch(() => null);
            if (beforeRpc?.initialized && afterRpc?.initialized && afterRpc.lastHarvestedAtMs > beforeRpc.lastHarvestedAtMs) {
                // Close any lingering summary modal before returning
                await page.waitForTimeout(1500);
                await clickFirstVisible(page, [
                    page.locator('button').filter({ hasText: /^\s*Close\s*$/i }).first(),
                    page.getByText(/Click to continue/i).first(),
                ]);
                break;
            }
        }

        const screen = await readScreen(page);
        if (screen && !screen.modalState && screen.nextHarvestSeconds != null) {
            break;
        }

        await humanPause(1900, 3900);
    }

    if (detectedAccountId && (!afterRpc || !beforeRpc || afterRpc.lastHarvestedAtMs === beforeRpc.lastHarvestedAtMs)) {
        afterRpc = await fetchVaultStatus(detectedAccountId).catch(() => afterRpc);
    }
    return afterRpc;
}

const screenSummary = (s) => {
    if (!s) return 'unreadable';
    return [
        `balance ${s.balance ?? '?'}`,
        s.fillPercent !== null ? `${s.fillPercent}%` : null,
        s.ready ? 'ready' : s.nextHarvestSeconds !== null ? `${s.nextHarvestSeconds}s left` : 'timer ?',
        s.modalState ? `modal:${s.modalState}` : null,
    ]
        .filter(Boolean)
        .join(', ');
};

export async function claimInBrowser(account, options = {}) {
    const settings = options.settings || {};
    const operationTimeout = Number(process.env.OPERATION_TIMEOUT) || 30000;
    const postClaimDelayMs = settings.postClaimDelay ?? 45000;
    const finalDelayMs = settings.finalDelay ?? 5000;
    const sessionId = accountKeyOf(account);

    let password = account.encryptedPassword ? decrypt(account.encryptedPassword) : null;
    if (!password && account.authType !== 'session') {
        password = deriveWalletPassword(sessionId);
    }

    let beforeRpc = account.accountId ? await fetchVaultStatus(account.accountId).catch(() => null) : null;
    let context = null;
    let detectedAccountId = account.accountId || null;

    try {
        context = await launchAccountContext(sessionId, options);
        const page = context.pages()[0] || (await context.newPage());

        let navState = await navigateToHarvestMoon(page, password, operationTimeout);
        if (navState === 'needs_setup') {
            if (account.authType === 'session' || !account.encrypted) {
                return {
                    problem: 'browser session is not logged in (run `npm run login` to authenticate this account)',
                    detectedAccountId,
                };
            }
            const aad = buildSecretAad(account.addedBy, account.accountId || account.name);
            const secret = decrypt(account.encrypted, aad) || decrypt(account.encrypted);
            if (!secret) {
                return {
                    problem: 'saved wallet secret could not be decrypted (add the account again)',
                    retryAt: Date.now() + 60 * 60000,
                    detectedAccountId,
                };
            }
            if (!password) password = deriveWalletPassword(sessionId);
            await importExistingWallet(page, account, secret, password, operationTimeout);
            navState = await navigateToHarvestMoon(page, password, operationTimeout);
        }

        if (navState !== 'ok') {
            return { problem: navState === 'needs_setup' ? 'wallet setup did not complete' : navState, detectedAccountId };
        }

        if (!detectedAccountId) {
            detectedAccountId = await detectAccountIdFromPage(page);
            if (detectedAccountId && !beforeRpc) {
                beforeRpc = await fetchVaultStatus(detectedAccountId).catch(() => null);
            }
        }

        const beforeScreen = await waitForHarvestScreen(page, operationTimeout);
        if (beforeScreen?.needsInit) {
            return {
                problem: 'Harvest Moon is not initialized for this account yet (open Harvest Moon once to initialize)',
                detectedAccountId,
            };
        }

        const harvestBtn = page
            .locator('button:not([role="tab"]):not(.chakra-tabs__tab)')
            .filter({ hasText: /^\s*Harvest\s*$/i })
            .first();
        const canClickHarvest =
            (await harvestBtn.isVisible().catch(() => false)) &&
            (await harvestBtn.isEnabled().catch(() => false));

        if (!canClickHarvest) {
            logWarning(account.name, `Harvest button unavailable (${screenSummary(beforeScreen)})`);
            const nextAt =
                beforeRpc?.initialized && beforeRpc.nextClaimAtMs > Date.now()
                    ? nextClaimWithJitter(beforeRpc.nextClaimAtMs, settings, beforeRpc.capacityMs)
                    : beforeScreen?.nextHarvestSeconds != null
                        ? nextClaimWithJitter(Date.now() + beforeScreen.nextHarvestSeconds * 1000, settings, beforeRpc?.capacityMs)
                        : retryAtWithJitter(UNPARSED_RETRY_MINUTES);
            return {
                claimAttempted: false,
                verdict: { state: 'skipped' },
                nextAt,
                detectedAccountId,
            };
        }

        // Brief natural reading pause before clicking Harvest
        await humanPause(1400, 4100);
        await harvestBtn.click();
        log(account.name, '☄️ Harvest clicked; waiting for claim & reward modal...');

        const afterRpc = await settlePostHarvest(page, account, detectedAccountId, beforeRpc, postClaimDelayMs);
        const afterScreen = await readScreen(page);
        const verdict = judgeClaim(beforeScreen, afterScreen, beforeRpc, afterRpc);

        const level = verdict.state === 'verified' ? 'success' : verdict.state === 'failed' ? 'warning' : 'info';
        const amount = Number.isFinite(verdict.claimed) ? ` +${verdict.claimed} MOON` : '';
        log(
            account.name,
            `Claim ${verdict.state}${verdict.how ? ` by ${verdict.how}` : ''}${amount} | before: ${screenSummary(beforeScreen)} | after: ${screenSummary(afterScreen)}`,
            level
        );

        const capMs = afterRpc?.capacityMs ?? beforeRpc?.capacityMs ?? null;
        const outcome = { claimAttempted: true, verdict, detectedAccountId };
        if (verdict.state === 'failed') {
            outcome.retryAt = retryAtWithJitter(RETRY_MINUTES);
        } else if (verdict.nextClaimAtMs && verdict.nextClaimAtMs > Date.now()) {
            outcome.nextAt = nextClaimWithJitter(verdict.nextClaimAtMs, settings, capMs);
        } else if (afterScreen?.nextHarvestSeconds != null) {
            outcome.nextAt = nextClaimWithJitter(Date.now() + afterScreen.nextHarvestSeconds * 1000, settings, capMs);
        } else {
            logWarning(account.name, `Could not read next claim time; checking again in ~${UNPARSED_RETRY_MINUTES} minutes.`);
            outcome.nextAt = retryAtWithJitter(UNPARSED_RETRY_MINUTES);
        }
        return outcome;
    } catch (error) {
        const safeErr = redactSecrets(error.message);
        logError(account.name, `Processing failed: ${safeErr}`);
        return {
            problem: `the check stopped with an error (${safeErr.split('\n')[0].slice(0, 90)})`,
            detectedAccountId,
        };
    } finally {
        const dwellMs = naturalRandomMs(Math.max(1800, Math.round(finalDelayMs * 0.55)), Math.round(finalDelayMs * 1.55));
        await new Promise((r) => setTimeout(r, dwellMs));
        if (context) await context.close().catch(() => {});
    }
}
