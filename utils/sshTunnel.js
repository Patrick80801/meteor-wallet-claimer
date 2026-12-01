// Managed auto-reconnecting SSH reverse tunnel so the local PC bridge stays reachable
// behind Caddy HTTPS across Wi-Fi drops, sleep/wake cycles, and PC restarts.
import { spawn } from 'child_process';

export function buildSshTunnelArgs({ target, localHost = '127.0.0.1', localPort = 8787, remotePort = 8787 }) {
    if (!target || !String(target).trim()) {
        throw new Error('SSH tunnel target (e.g. user@host) is required');
    }
    return [
        '-N',
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=10',
        '-o', 'ServerAliveInterval=20',
        '-o', 'ServerAliveCountMax=3',
        '-o', 'ExitOnForwardFailure=yes',
        '-R', `127.0.0.1:${Number(remotePort)}:${localHost}:${Number(localPort)}`,
        String(target).trim(),
    ];
}

export function startSshTunnel({
    target,
    localHost = '127.0.0.1',
    localPort = 8787,
    remotePort = 8787,
    reconnectDelayMs = 5000,
    sshBin = 'ssh',
    spawnImpl = spawn,
    onLog = console.log,
}) {
    const args = buildSshTunnelArgs({ target, localHost, localPort, remotePort });
    let stopped = false;
    let child = null;
    let retryTimer = null;

    function launch() {
        if (stopped) return;
        child = spawnImpl(sshBin, args, {
            stdio: ['ignore', 'ignore', 'pipe'],
            windowsHide: true,
        });

        onLog(`🚇 SSH reverse tunnel connecting (${target} 127.0.0.1:${remotePort} -> ${localHost}:${localPort})`);

        let stderrBuf = '';
        child.stderr?.on('data', (chunk) => {
            stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-400);
        });

        child.on('error', (err) => {
            if (stopped) return;
            onLog(`⚠️ SSH tunnel spawn error (${err.message}); retrying in ${Math.round(reconnectDelayMs / 1000)}s`);
        });

        child.on('close', (code) => {
            child = null;
            if (stopped) return;
            const detail = stderrBuf.trim().split(/\r?\n/).pop() || `exit ${code ?? 'unknown'}`;
            onLog(`🔄 SSH tunnel disconnected (${detail.slice(0, 120)}); reconnecting in ${Math.round(reconnectDelayMs / 1000)}s`);
            retryTimer = setTimeout(launch, reconnectDelayMs);
        });
    }

    launch();

    function stop() {
        stopped = true;
        if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = null;
        }
        if (child) {
            try { child.kill(); } catch { /* ignore */ }
            child = null;
        }
    }

    process.once('exit', stop);
    process.once('SIGINT', () => { stop(); process.exit(0); });
    process.once('SIGTERM', () => { stop(); process.exit(0); });

    return { stop, args };
}
