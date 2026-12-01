import chalk from 'chalk';
import CliTable3 from 'cli-table3';
import gradient from 'gradient-string';
import { redactSecrets } from './crypto.js';

const tableConfig = {
    chars: {
        top: '═',
        'top-mid': '╤',
        'top-left': '╔',
        'top-right': '╗',
        bottom: '═',
        'bottom-mid': '╧',
        'bottom-left': '╚',
        'bottom-right': '╝',
        left: '║',
        'left-mid': '╟',
        mid: '─',
        'mid-mid': '┼',
        right: '║',
        'right-mid': '╢',
        middle: '│',
    },
    style: {
        head: ['blueBright'],
        border: ['gray'],
    },
};

const theme = {
    success: chalk.greenBright.bold,
    warning: chalk.yellowBright,
    error: chalk.redBright.bold,
    info: chalk.cyan,
    highlight: gradient('#00B4D8', '#0077B6'),
    timestamp: chalk.gray,
};

let processedAccounts = 0;
let totalAccounts = 0;
let currentStatus = 'Initializing...';
const accountLogs = [];

const createTable = () => new CliTable3(tableConfig);

export const LINE_MODE = process.env.METEOR_LOG ? process.env.METEOR_LOG === 'line' : !process.stdout.isTTY;
const ICONS = { success: '✅', warning: '⚠️', error: '❌', info: 'ℹ️' };

export const log = (accountName = '', message, type = 'info') => {
    const safeMsg = redactSecrets(message);
    if (LINE_MODE) {
        const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
        console.log(`${stamp}  ${String(accountName).padEnd(10)} ${ICONS[type] || ''} ${safeMsg}`);
        return;
    }
    const timestamp = theme.timestamp(new Date().toLocaleTimeString());
    const formattedAccount = theme.highlight(String(accountName).padEnd(12));

    const messageStyles = {
        success: `✅ ${theme.success(safeMsg)}`,
        warning: `⚠️ ${theme.warning(safeMsg)}`,
        error: `❌ ${theme.error(safeMsg)}`,
        info: `ℹ️ ${theme.info(safeMsg)}`,
    };

    accountLogs.push([timestamp, formattedAccount, messageStyles[type] || safeMsg]);
    if (accountLogs.length > 50) accountLogs.shift();
    renderInterface();
};

const renderInterface = () => {
    const table = createTable();
    accountLogs.slice(-10).forEach((entry) => table.push(entry));

    console.clear();
    console.log(theme.highlight('\n╔══════════════════════════════════════════════════════════╗'));
    console.log(theme.highlight('   ☄️ METEOR WALLET CLAIMER v1.0 - HARVEST MOON BOT        '));
    console.log(theme.highlight('╚══════════════════════════════════════════════════════════╝'));
    console.log(table.toString());
    console.log(theme.info(`\n🔄 Current Status: ${currentStatus}`));
    console.log(
        theme.highlight(
            `📊 Progress: ${Math.min(processedAccounts, totalAccounts)}/${totalAccounts} accounts processed`
        )
    );
    console.log(theme.timestamp(`Last update: ${new Date().toLocaleTimeString()}\n`));
};

export const logSuccess = (account, message) => log(account, message, 'success');
export const logWarning = (account, message) => log(account, message, 'warning');
export const logError = (account, message) => log(account, message, 'error');

export const updateProgress = (current, total) => {
    processedAccounts = current;
    totalAccounts = total;
};

export const updateStatus = (newStatus) => {
    currentStatus = newStatus;
    if (!LINE_MODE) renderInterface();
};
