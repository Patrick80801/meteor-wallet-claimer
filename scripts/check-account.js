// Zero-browser CLI tool to inspect on-chain Harvest Moon status via NEAR RPC.
import dotenv from 'dotenv';
import { loadAccounts } from '../utils/storage.js';
import { fetchVaultStatus } from '../utils/nearRpc.js';

dotenv.config();

function formatDuration(ms) {
    if (ms <= 0) return '0m 0s (READY)';
    const totalSec = Math.ceil(ms / 1000);
    const hours = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    return hours > 0 ? `${hours}h ${mins}m ${secs}s` : `${mins}m ${secs}s`;
}

async function inspectOne(label, accountId) {
    const status = await fetchVaultStatus(accountId);
    console.log(`\n=== ${label} (${accountId}) ===`);
    if (!status.initialized) {
        console.log('  Status: NOT INITIALIZED on aa-harvest-moon.near');
        return;
    }
    const capacityHours = Math.round((status.capacityMs / 3600000) * 100) / 100;
    const nextIso = new Date(status.nextClaimAtMs).toISOString();
    const nextLocal = new Date(status.nextClaimAtMs).toLocaleString();
    console.log(`  MOON Balance : ${status.balanceMoon.toLocaleString('en-US', { maximumFractionDigits: 8 })} MOON`);
    console.log(`  Rate         : ${status.productionPerHourMoon.toLocaleString('en-US', { maximumFractionDigits: 8 })} MOON/hour`);
    console.log(`  Vault        : Level ${status.vaultLevel} (${capacityHours}h capacity) | Lab Level ${status.labLevel}`);
    console.log(`  Fill Progress: ${status.fillPercent.toFixed(2)}% (~${status.estimatedInStorageMoon.toFixed(6)} MOON in vault)`);
    console.log(`  Claim Status : ${status.isReady ? '✅ READY TO HARVEST' : `⏳ In ${formatDuration(status.remainingMs)}`}`);
    console.log(`  Next Claim   : ${nextLocal} (${nextIso})`);
}

async function main() {
    const cliAccounts = process.argv.slice(2).map((s) => s.trim()).filter(Boolean);
    const targets = cliAccounts.length
        ? cliAccounts.map((id) => ({ label: id, accountId: id }))
        : loadAccounts()
            .filter((a) => a.accountId)
            .map((a) => ({ label: a.name, accountId: a.accountId }));

    if (!targets.length) {
        console.error('Usage: npm run check -- <account.near> [more_accounts...]');
        console.error('Or add accounts with NEAR account IDs first.');
        process.exit(1);
    }

    for (const target of targets) {
        try {
            await inspectOne(target.label, target.accountId);
        } catch (error) {
            console.error(`\n=== ${target.label} (${target.accountId}) ===\n  Error: ${error.message}`);
        }
    }
}

await main();
