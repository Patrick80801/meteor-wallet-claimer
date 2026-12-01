import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { register } from 'node:module';

register('./sdk-loader.mjs', import.meta.url);

const { resetMockStore, getApiCalls } = await import('./sdk-mock.mjs');
const { DEFAULT_VAULT_LEVELS, normalizeWorkerUrl, MAX_TRACKED_ACCOUNTS } = await import('../tgcloud/lib/nearMath.js');
const { sha256Hex, hmacSha256Hex, signBridgeHeaders } = await import('../tgcloud/lib/hmac.js');
const { BUILTIN_WORKER_URL, BUILTIN_WORKER_SECRET } = await import('../tgcloud/lib/workerSecrets.js');

const { default: addAccount } = await import('../tgcloud/endpoints/addAccount.js');
const { default: getDashboard } = await import('../tgcloud/endpoints/getDashboard.js');
const { default: updateAccount } = await import('../tgcloud/endpoints/updateAccount.js');
const { default: removeAccount } = await import('../tgcloud/endpoints/removeAccount.js');
const { default: saveSettings } = await import('../tgcloud/endpoints/saveSettings.js');
const { default: triggerClaim } = await import('../tgcloud/endpoints/triggerClaim.js');
const { default: pingWorker } = await import('../tgcloud/endpoints/pingWorker.js');
const { default: getWorkerAccounts } = await import('../tgcloud/endpoints/getWorkerAccounts.js');
const { default: enrollWorkerWallet } = await import('../tgcloud/endpoints/enrollWorkerWallet.js');
const { default: unenrollWorkerWallet } = await import('../tgcloud/endpoints/unenrollWorkerWallet.js');
const { default: messageHandler } = await import('../tgcloud/handlers/message.js');
const { default: callbackHandler } = await import('../tgcloud/handlers/callback_query.js');

const ctxUser = (id = 101) => ({ initData: { user: { id, first_name: 'Alice', username: 'alice' } } });

function rpcJsonResponse(value) {
    const bytes = Array.from(Buffer.from(JSON.stringify(value), 'utf8'));
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { result: bytes } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
    });
}

function verifyNodeHmac(secret, method, urlStr, init) {
    const u = new URL(urlStr);
    const pathWithQuery = `${u.pathname}${u.search}`;
    const ts = init?.headers?.['X-Timestamp'];
    const nonce = init?.headers?.['X-Nonce'];
    const sig = init?.headers?.['X-Signature'];
    if (!ts || !nonce || !sig) return false;
    const rawBody = init?.body ? String(init.body) : '';
    const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
    const canonical = `${String(method).toUpperCase()}\n${pathWithQuery}\n${ts}\n${nonce}\n${bodyHash}`;
    const expected = crypto.createHmac('sha256', secret).update(canonical).digest('hex');
    return expected === sig;
}

test('pure-V8 SHA-256 and HMAC-SHA256 match Node crypto byte-for-byte', () => {
    const msg = 'POST\n/api/accounts\n1700000000000\nnonce12345678\nabc';
    const key = 'test-hmac-secret-key-0123456789abcdef-longer-than-64-bytes-check-block-hash-behavior';
    assert.equal(sha256Hex(msg), crypto.createHash('sha256').update(msg).digest('hex'));
    assert.equal(hmacSha256Hex(key, msg), crypto.createHmac('sha256', key).update(msg).digest('hex'));
    assert.equal(hmacSha256Hex('short', ''), crypto.createHmac('sha256', 'short').update('').digest('hex'));

    const headers = signBridgeHeaders('my-secret', { method: 'GET', path: '/api/health', rawBody: '' });
    assert.match(headers['X-Signature'], /^[0-9a-f]{64}$/);
    assert.match(headers['X-Nonce'], /^[0-9a-f]{24,64}$/);
});

test('normalizeWorkerUrl blocks SSRF, plaintext HTTP, userinfo, and private networks', () => {
    assert.equal(normalizeWorkerUrl('https://free.rpc.fastnear.com/'), 'https://free.rpc.fastnear.com');
    assert.equal(normalizeWorkerUrl('https://claim-worker.example.io'), 'https://claim-worker.example.io');
    assert.equal(normalizeWorkerUrl(''), '');

    const blocked = [
        'http://free.rpc.fastnear.com',
        'https://localhost:8787',
        'https://127.0.0.1:8787',
        'https://169.254.169.254/latest/meta-data/',
        'https://10.0.0.5',
        'https://192.168.1.1',
        'https://172.16.0.1',
        'https://[::1]:8787',
        'https://user:pass@example.com',
        'https://metadata.internal',
    ];
    for (const bad of blocked) {
        assert.throws(() => normalizeWorkerUrl(bad), /https|blocked/i, `Expected SSRF block for ${bad}`);
    }
});

test('endpoints handle HMAC-signed worker calls, per-user isolation, cascade wipe on remove, and tracked-wallet cap', async () => {
    const onChainState = {
        'alice.near': {
            token_balance: '1000000000',
            last_harvested_at: String(BigInt(Date.now() - 3600_000) * 1_000_000n),
            production_per_hour: '100000000',
            vault_level: 1,
            lab_level: 1,
        },
    };
    const workerCalls = [];
    const enrolledAccounts = [];
    const workerBase = BUILTIN_WORKER_URL || 'https://worker.example.com';
    const expectedSecret = BUILTIN_WORKER_URL ? BUILTIN_WORKER_SECRET : 'top-secret-bridge-key';

    resetMockStore(async (url, init) => {
        const u = String(url);
        if (u.startsWith(workerBase)) {
            const auth = init?.headers?.Authorization;
            const method = init?.method || 'GET';
            if (auth !== `Bearer ${expectedSecret}` || !verifyNodeHmac(expectedSecret, method, u, init)) {
                return new Response(JSON.stringify({ error: 'Unauthorized or invalid signature' }), { status: 401 });
            }
            if (u.includes('/api/health')) {
                return new Response(JSON.stringify({ ok: true, accounts: enrolledAccounts.length }), { status: 200 });
            }
            if (u.includes('/api/accounts')) {
                if (method === 'POST') {
                    const body = JSON.parse(init.body);
                    enrolledAccounts.push({ ownerId: body.ownerId, name: body.name, accountId: body.accountId, authType: 'key' });
                    return new Response(JSON.stringify({ ok: true, account: { name: body.name, accountId: body.accountId } }), { status: 201 });
                }
                if (method === 'DELETE') {
                    const body = JSON.parse(init.body);
                    const idx = enrolledAccounts.findIndex((a) => a.ownerId === body.ownerId && a.accountId === body.accountId);
                    if (idx >= 0) enrolledAccounts.splice(idx, 1);
                    return new Response(JSON.stringify({ ok: true, removed: true }), { status: 200 });
                }
                const parsedOwner = u.includes('ownerId=') ? decodeURIComponent(u.split('ownerId=')[1]) : null;
                const scoped = parsedOwner ? enrolledAccounts.filter((a) => a.ownerId === parsedOwner) : enrolledAccounts;
                return new Response(JSON.stringify({ ok: true, accounts: scoped, limit: 3 }), { status: 200 });
            }
            if (u.includes('/api/claim')) {
                workerCalls.push(JSON.parse(init.body));
                return new Response(JSON.stringify({ ok: true, status: 'triggered' }), { status: 202 });
            }
        }

        const body = JSON.parse(init.body);
        const method = body.params.method_name;
        if (method === 'get_vault_levels') return rpcJsonResponse(DEFAULT_VAULT_LEVELS);
        if (method === 'view_account_info') {
            const args = JSON.parse(Buffer.from(body.params.args_base64, 'base64').toString('utf8'));
            const info = onChainState[args.account_id];
            if (!info) return new Response(JSON.stringify({ jsonrpc: '2.0', id: '1', result: { error: 'Account does not exist' } }), { status: 200 });
            return rpcJsonResponse(info);
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const added = await addAccount({ accountId: 'ALICE.NEAR', name: 'Main Wallet' }, ctxUser(101));
    assert.equal(added.account.accountId, 'alice.near');

    // SSRF attempt in saveSettings must fail
    await assert.rejects(
        () => saveSettings({ rpcUrl: 'http://127.0.0.1:8787' }, ctxUser(101)),
        (err) => err.name === 'EndpointError' && err.parameters?.code === 'INVALID_RPC_URL'
    );

    const dash1 = await getDashboard({}, ctxUser(101));
    assert.equal(dash1.settings.security.encryption, 'AES-256-GCM + AAD');
    if (BUILTIN_WORKER_URL) {
        assert.equal(dash1.settings.workerBuiltIn, true);
        assert.equal(dash1.settings.workerUrl, '');
        assert.equal(JSON.stringify(dash1).includes(BUILTIN_WORKER_SECRET), false);
    } else {
        await saveSettings({ workerUrl: workerBase, workerSecret: expectedSecret }, ctxUser(101));
    }

    const updated = await updateAccount({ id: added.account.id, name: 'Renamed' }, ctxUser(101));
    assert.equal(updated.account.name, 'Renamed');

    const dummySecret = 'ed25519:3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy3J98t1WpEZ73CNmQviecrn';
    const enrolled = await enrollWorkerWallet({ id: added.account.id, secret: dummySecret }, ctxUser(101));
    assert.equal(enrolled.enrolled, true);
    assert.equal(enrolledAccounts.length, 1);

    const dbSnapshot = JSON.stringify(Array.from(globalThis.__TGCLOUD_MOCK__.tables.values()));
    assert.equal(dbSnapshot.includes(dummySecret), false);

    assert.equal((await getWorkerAccounts({}, ctxUser(101))).accounts.length, 1);
    assert.equal((await getWorkerAccounts({}, ctxUser(202))).accounts.length, 0);
    assert.equal((await pingWorker({}, ctxUser(101))).ok, true);

    const trig = await triggerClaim({ id: added.account.id }, ctxUser(101));
    assert.equal(trig.triggered, true);
    assert.deepEqual(workerCalls, [{ ownerId: '101', accountId: 'alice.near', name: 'Renamed' }]);

    // Deleting the tracked wallet cascades worker removal so no orphaned secret remains
    const removed = await removeAccount({ id: added.account.id }, ctxUser(101));
    assert.equal(removed.removed, true);
    assert.equal(removed.workerCleaned, true);
    assert.equal(enrolledAccounts.length, 0);

    // Enforces MAX_TRACKED_ACCOUNTS per user
    for (let i = 1; i <= MAX_TRACKED_ACCOUNTS; i++) {
        await addAccount({ accountId: `user${i}.near` }, ctxUser(303));
    }
    await assert.rejects(
        () => addAccount({ accountId: 'overflow.near' }, ctxUser(303)),
        (err) => err.name === 'EndpointError' && err.parameters?.code === 'ACCOUNT_LIMIT'
    );
});

test('bot message handler auto-deletes accidentally pasted secrets and manages commands', async () => {
    resetMockStore(async (url, init) => {
        if (String(url).includes('/api/accounts')) {
            return new Response(JSON.stringify({ ok: true, removed: true }), { status: 200 });
        }
        const body = JSON.parse(init.body);
        if (body.params.method_name === 'get_vault_levels') return rpcJsonResponse(DEFAULT_VAULT_LEVELS);
        return rpcJsonResponse({
            token_balance: '500000000',
            last_harvested_at: String(BigInt(Date.now() - 8000_000) * 1_000_000n),
            production_per_hour: '100000000',
            vault_level: 1,
            lab_level: 1,
        });
    });

    await messageHandler({
        chat: { id: 55, type: 'private' },
        from: { id: 55 },
        message_id: 777,
        text: 'ed25519:3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy3J98t1WpEZ73CNmQviecrn',
    });
    await messageHandler({ chat: { id: 55, type: 'private' }, from: { id: 55 }, text: '/start' });
    await messageHandler({ chat: { id: 55, type: 'private' }, from: { id: 55 }, text: '/add bob.near BobWallet' });
    await messageHandler({ chat: { id: 55, type: 'private' }, from: { id: 55 }, text: '/status' });
    await callbackHandler({ id: 'cb1', from: { id: 55 }, message: { chat: { id: 55 }, message_id: 99 }, data: 'refresh_status' });
    await messageHandler({ chat: { id: 55, type: 'private' }, from: { id: 55 }, text: '/remove bob.near' });

    const calls = getApiCalls();
    assert.ok(calls.some((c) => c.method === 'deleteMessage' && c.params.message_id === 777));
    assert.ok(calls.some((c) => c.method === 'sendMessage' && /Security Alert/.test(c.params.text)));
    assert.ok(calls.some((c) => c.method === 'sendMessage' && /Serverless Mini App/.test(c.params.text)));
    assert.ok(calls.some((c) => c.method === 'sendMessage' && /Added <b>BobWallet<\/b>/.test(c.params.text)));
    assert.ok(calls.some((c) => c.method === 'sendMessage' && /READY TO HARVEST/.test(c.params.text)));
    assert.ok(calls.some((c) => c.method === 'editMessageText' && /READY TO HARVEST/.test(c.params.text)));
    assert.ok(calls.some((c) => c.method === 'sendMessage' && /Removed <code>bob\.near<\/code>/.test(c.params.text)));
});
