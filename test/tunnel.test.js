import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { buildSshTunnelArgs, startSshTunnel } from '../utils/sshTunnel.js';

test('buildSshTunnelArgs builds hardened loopback reverse-tunnel flags', () => {
    const args = buildSshTunnelArgs({ target: 'deploy@198.51.100.7', localPort: 8787, remotePort: 8787 });
    assert.ok(args.includes('-N'));
    assert.ok(args.includes('ExitOnForwardFailure=yes'));
    assert.ok(args.includes('127.0.0.1:8787:127.0.0.1:8787'));
    assert.equal(args.at(-1), 'deploy@198.51.100.7');
    assert.throws(() => buildSshTunnelArgs({ target: '' }), /required/);
});

test('startSshTunnel auto-reconnects on unexpected disconnect and stops cleanly', async () => {
    const spawns = [];
    const logs = [];

    const handle = startSshTunnel({
        target: 'root@203.0.113.10',
        localPort: 8787,
        remotePort: 8787,
        reconnectDelayMs: 30,
        onLog: (m) => logs.push(m),
        spawnImpl: (bin, args) => {
            const proc = new EventEmitter();
            proc.stderr = new EventEmitter();
            proc.killed = false;
            proc.kill = () => { proc.killed = true; };
            spawns.push({ bin, args, proc });
            return proc;
        },
    });

    assert.equal(spawns.length, 1);
    spawns[0].proc.stderr.emit('data', Buffer.from('Connection reset'));
    spawns[0].proc.emit('close', 255);

    await new Promise((r) => setTimeout(r, 65));
    assert.equal(spawns.length, 2);

    handle.stop();
    assert.equal(spawns[1].proc.killed, true);
    assert.ok(logs.some((l) => l.includes('reconnecting')));
});
