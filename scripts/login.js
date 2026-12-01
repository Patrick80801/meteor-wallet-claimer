// Interactive visible browser login tool so users can import & unlock Meteor Wallet locally without pasting keys into Telegram.
import dotenv from 'dotenv';
import readline from 'readline';
import { loadAccounts, saveAccounts } from '../utils/storage.js';
import { encrypt, requireSecretKey } from '../utils/crypto.js';
import { setClaimTime } from '../utils/activity.js';
import { fetchVaultStatus } from '../utils/nearRpc.js';
import {
    METEOR_IMPORT_URL,
    METEOR_HARVEST_URL,
    detectAccountIdFromPage,
    launchAccountContext,
    sessionIdOf,
} from '../utils/meteorBrowser.js';

dotenv.config();

try {
    requireSecretKey();
} catch (error) {
    console.error(`FATAL: ${error.message}`);
    process.exit(1);
}

const args = process.argv.slice(2);
const accountName = args[0]?.trim();
const cliAccountId = args[1]?.trim()?.toLowerCase() || null;

if (!accountName) {
    console.error('Usage: npm run login -- "<Account Name>" [account.near]');
    process.exit(1);
}

function ask(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => {
        rl.question(question, (answer) => {
            rl.close();
            resolve(answer);
        });
    });
}

let context = null;

async function main() {
    console.log(`\n☄️ Launching persistent Chromium profile for "${accountName}" (sessions/${sessionIdOf(accountName)})...`);
    context = await launchAccountContext(accountName, { headless: false, interactive: true, slowMo: 0 });
    const page = context.pages()[0] || (await context.newPage());

    await page.goto(METEOR_HARVEST_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(2000);
    if (page.url().includes('/add_wallet/create_new')) {
        await page.goto(METEOR_IMPORT_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    }

    console.log('\n1. In the browser window, import or unlock your existing Meteor Wallet.');
    console.log('2. Open the "$MOON" tab (Harvest Moon) and verify your MOON balance / timer loads.');
    await ask('3. Press [Enter] here when logged in... ');

    const detectedId = cliAccountId || (await detectAccountIdFromPage(page));
    let accountId = detectedId;
    if (!accountId) {
        const manualId = (await ask('Could not auto-detect NEAR ID. Enter your NEAR account ID (e.g. alice.near) or press Enter to skip: ')).trim().toLowerCase();
        accountId = manualId || null;
    } else {
        console.log(`✅ Detected NEAR account ID: ${accountId}`);
    }

    const unlockPassword = await ask('Optional: enter your Meteor Wallet unlock password so the bot can auto-unlock if locked (or press Enter to skip): ');
    const encryptedPassword = unlockPassword ? encrypt(unlockPassword) : null;

    const ownerId = process.env.OWNER_ID ? Number(process.env.OWNER_ID) : null;
    const accounts = loadAccounts();
    const idx = accounts.findIndex((a) => sessionIdOf(a.name) === sessionIdOf(accountName));
    const entry = {
        name: accountName,
        authType: 'session',
        accountId,
        ...(encryptedPassword ? { encryptedPassword } : {}),
        addedBy: Number.isFinite(ownerId) ? ownerId : null,
    };

    if (idx >= 0) {
        accounts[idx] = { ...accounts[idx], ...entry };
    } else {
        accounts.push(entry);
    }

    if (!saveAccounts(accounts)) {
        throw new Error('Failed to save accounts.json');
    }
    console.log(`✅ Saved "${accountName}" to accounts.json!`);

    if (accountId) {
        try {
            const status = await fetchVaultStatus(accountId);
            if (status.initialized) {
                setClaimTime(accountName, status.isReady ? Date.now() : status.nextClaimAtMs + 10000);
                console.log(
                    `📊 On-chain Harvest Moon: balance=${status.balanceMoon.toFixed(4)} MOON | rate=${status.productionPerHourMoon.toFixed(4)}/h | vault=${status.fillPercent}% (${status.isReady ? 'READY NOW' : `next ${new Date(status.nextClaimAtMs).toISOString()}`})`
                );
            } else {
                console.log('⚠️ Account is not yet initialized on Harvest Moon (aa-harvest-moon.near).');
            }
        } catch (error) {
            console.warn(`Could not query NEAR RPC right now: ${error.message}`);
        }
    }
}

try {
    await main();
} finally {
    if (context) await context.close().catch(() => {});
}
