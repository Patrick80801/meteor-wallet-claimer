# Harvest Moon · Telegram Serverless Mini App & Bot

Built on **Telegram Serverless** (`https://core.telegram.org/bots/serverless` / `@tgcloud/cli`), this project deploys:
- A static mobile Mini App (`public/`) hosted directly by Telegram at `https://app<app_id>.tgcloud.ai/`
- Serverless endpoints (`tgcloud/endpoints/`) verified via Telegram `initData`
- SQLite database tables (`tgcloud/schema.js`) storing tracked NEAR wallets, settings, and synced claim history
- Bot update handlers (`tgcloud/handlers/`) supporting `/start`, `/status`, `/add`, `/remove`, and inline refresh buttons
- Live **NEAR mainnet RPC** inspection of `aa-harvest-moon.near` (`view_account_info`, `get_vault_levels`)

> **Why optional Playwright Worker Bridge?**  
> Harvest Moon (`aa-harvest-moon.near::harvest`) requires Meteor Wallet's server-side relayer key via `wallet.meteorwallet.app`, so a pure V8 serverless function cannot sign or click **Harvest** by itself. Out of the box, this Mini App runs **100% serverless** with live countdowns, `$MOON` vault tracking, claim history sync, and a 1-tap **Open Harvest Moon** launcher. If you also run the Playwright claimer in the parent folder (`d:\Meteor wallet claimer`), you can optionally connect it via `BRIDGE_PORT` + `BRIDGE_SECRET` for 1-tap **Auto-Claim** directly inside the Mini App.

---

## Setup & Deployment

1. **Install dependencies and create the (gitignored) worker secrets module:**
   ```bash
   npm install
   cp workerSecrets.example.js tgcloud/lib/workerSecrets.js
   ```
   Leave its values empty to let each user connect their own worker in **Settings**, or set `BUILTIN_WORKER_URL` + `BUILTIN_WORKER_SECRET` to give every user a built-in auto-claim worker. Endpoints and tests import this file, so it must exist.

2. **Create a Serverless bot in `@BotFather`:**
   - Open `@BotFather` in Telegram → select (or create) your bot → **Serverless** → **CLI Access** → copy your `app<id>:<secret>` access token.

3. **Login & push to Telegram Serverless:**
   ```bash
   npx tgcloud login
   npx tgcloud push
   npx tgcloud migrate
   ```
   `npx tgcloud push` prints your Mini App URL (`https://app<app_id>.tgcloud.ai/`).

4. **Link the Mini App URL in `@BotFather`:**
   - In `@BotFather` → **Bot Settings** → **Menu Button** (or **Configure Mini App**) → paste your `https://app<app_id>.tgcloud.ai/` URL.

---

## Bot Commands

- `/start` — Open quick actions and wallet instructions
- `/status` — Query live NEAR RPC vault fill %, rate, and countdown for all your wallets
- `/add yourname.near [Label]` — Start tracking a NEAR account
- `/remove yourname.near` — Stop tracking a NEAR account

---

## Optional: Connect the Playwright Auto-Claimer Bridge

In the parent folder (`d:\Meteor wallet claimer\.env`), set:
```env
BRIDGE_PORT=8787
BRIDGE_HOST=0.0.0.0
BRIDGE_SECRET=your-long-random-bridge-secret
```
Expose port `8787` over HTTPS (e.g., Caddy, Nginx, or Cloudflare Tunnel) and enter your **Worker URL** + **Worker Secret** under the Mini App's **Settings** tab, then tap **Test Worker**.

---

## Local Tests

```bash
npm test
```
