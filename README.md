# Meteor Wallet Harvest Moon Auto-Claimer

Automated Harvest Moon (`$MOON`) claimer for **Meteor Wallet** (`wallet.meteorwallet.app`) built with **Node.js**, **Playwright**, **NEAR RPC**, and an optional **Telegram Bot**.

## What's in this repository

| Path | Project |
| --- | --- |
| `/` | The Node.js claimer described in this README: Playwright, NEAR RPC pre-checks, optional Telegram bot |
| [`android-app/`](android-app/) | **Eclipse**: an Android app that schedules and runs Harvest Moon (`$MOON`) and HOT Wallet claims on the phone, with keys encrypted on-device. See [Building Eclipse](#building-eclipse-android) |
| [`telegram-mini-app/`](telegram-mini-app/) | **Harvest Moon Mini App**: a Telegram Serverless Mini App and bot for tracking vaults and claim history. See its [README](telegram-mini-app/README.md) |

Secrets never live in the repo: `.env`, `accounts.json`, `sessions/`, the Android keystore and `keystore.properties`, and the Mini App's `workerSecrets.js` are all gitignored, with `*.example` templates checked in.

## How It Works

1. **Zero-Browser NEAR RPC Pre-Check (`aa-harvest-moon.near`)**:
   - Queries public NEAR RPC (`view_account_info` & `get_vault_levels`) before launching Chromium.
   - Calculates your exact vault fill percentage and `last_harvested_at + vault_storage_capacity_in_nanoseconds`.
   - Skips launching a browser until the vault reaches 100% capacity.
2. **Playwright Claim & Verification**:
   - Opens your account's persistent Chromium session on `https://wallet.meteorwallet.app/wallet/harvest_moon/harvest`.
   - Unlocks or imports your existing wallet (uses `/add_wallet/import_wallet`, no new-wallet creation).
   - Clicks **Harvest**, handles the prize reveal & summary modals, and verifies the claim on-chain (`last_harvested_at` / `$MOON` balance delta) with UI fallback.
3. **Telegram Bot Control & Daily Card** *(optional)*:
   - Manage accounts, rename, set NEAR IDs, trigger immediate checks, tune delays, and receive a live daily `$MOON` card or per-claim/error notifications.

---

## Requirements

- **Node.js 18+** (tested on Node 22)
- **Chromium** via Playwright

---

## Installation

```bash
npm install
npx playwright install chromium
```

Create `.env` from `.env.example`:

```bash
cp .env.example .env
```

Fill in `.env`:
- `BOT_SECRET_KEY`: long random passphrase for AES-256 encryption of stored keys/passwords.
- `TELEGRAM_BOT_TOKEN` *(optional)*: bot token from `@BotFather` (leave blank to run without Telegram).
- `OWNER_ID` *(required if using Telegram)*: your numeric Telegram user ID.
- `HEADLESS`: `true` for background claiming, `false` to watch the browser.

---

## Adding Accounts

### Option 1: Local Interactive Browser Login (Recommended — never sends keys over Telegram)

```bash
npm run login -- "Main Meteor" alice.near
```

This opens a persistent Chromium profile (`sessions/main_meteor/`), lets you import or unlock your Meteor Wallet directly in the browser, detects your `.near` ID, and saves the session reference in `accounts.json`.

### Option 2: Telegram Bot

1. Start the bot: `npm start`
2. Open your Telegram bot -> `/start` -> **Manage Accounts** -> **Add Account** -> **Private Key / Seed Phrase**.
3. Your secret message is deleted immediately from chat and stored AES-256 encrypted in `accounts.json` (`0600` permissions + `.bak` backup).

---

## Checking On-Chain Status (No Browser Needed)

```bash
npm run check -- alice.near
```

Or run without arguments to check all saved accounts that have a `accountId`:

```bash
npm run check
```

---

## Running

```bash
npm start
```

### Docker

```bash
./start_docker.sh --build
docker logs -f meteor-wallet-claimer
```

On Windows, use `start_docker.bat` (or `server_start.bat` after editing `SERVER_IP`).

---

## Testing

```bash
npm test
```

All tests run cleanly against temporary scratch folders (`METEOR_DATA_DIR`) without touching local state or launching browsers.

---

## Building Eclipse (Android)

Requires JDK 17 and the Android SDK (API 34).

```bash
cd android-app
./gradlew testDebugUnitTest   # core logic tests
./gradlew assembleDebug       # debug build, no signing setup needed
./gradlew assembleRelease     # signed only if keystore.properties exists, otherwise app-release-unsigned.apk
```

To sign release builds, copy `android-app/keystore.properties.example` to `android-app/keystore.properties` (gitignored) and fill it in, or set the `ECLIPSE_STORE_FILE`, `ECLIPSE_STORE_PASSWORD`, `ECLIPSE_KEY_ALIAS` and `ECLIPSE_KEY_PASSWORD` environment variables.

Release builds check their own signature: `SecurityAudit.EXPECTED_CERT_SHA256` pins the release certificate, and the encrypted key vault stays locked when it doesn't match. If you sign with your own key, put your certificate's SHA-256 there (`apksigner verify --print-certs app-release.apk`).
