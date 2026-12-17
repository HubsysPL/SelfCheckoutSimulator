const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const [parentPidText, rootText, stageText, expectedVersion, host, portText] = process.argv.slice(2);
const parentPid = Number(parentPidText);
const root = path.resolve(rootText || '');
const stage = path.resolve(stageText || '');
const port = Number(portText || process.env.APP_PORT || 3000);
const backup = path.join(root, `.server-update-backup-${Date.now()}`);
const targetNames = ['package.json', 'package-lock.json', 'server.js', 'server-update-helper.js', 'index.html', 'scripts-js.js', 'public', 'assets', 'src', 'node_modules'];

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function exists(filename) {
    try { await fs.lstat(filename); return true; } catch { return false; }
}

async function waitForParentExit() {
    for (let attempt = 0; attempt < 120; attempt++) {
        try { process.kill(parentPid, 0); }
        catch (error) { if (error.code === 'ESRCH') return; throw error; }
        await delay(250);
    }
    throw new Error('Poprzedni proces serwera nie zakończył pracy.');
}

function startServer() {
    const child = spawn(process.execPath, ['server.js'], { cwd: root, env: process.env, detached: true, stdio: 'ignore' });
    child.unref();
    return child;
}

async function waitForHealth() {
    const probeHost = ['0.0.0.0', '::', '::0'].includes(host) ? '127.0.0.1' : host;
    const url = `http://${probeHost.includes(':') ? `[${probeHost}]` : probeHost}:${port}/api/system/status`;
    for (let attempt = 0; attempt < 40; attempt++) {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(1000), headers: { 'Cache-Control': 'no-cache' } });
            const status = await response.json();
            if (response.ok && status.version === expectedVersion) return;
        } catch {}
        await delay(500);
    }
    throw new Error(`Serwer nie zgłosił wersji ${expectedVersion}.`);
}

async function rollback(moved) {
    for (const name of [...targetNames].reverse()) {
        if (!moved.includes(name)) continue;
        const oldPath = path.join(backup, name);
        const newPath = path.join(root, name);
        await fs.rm(newPath, { recursive: true, force: true }).catch(() => {});
        if (await exists(oldPath)) await fs.rename(oldPath, newPath);
    }
    startServer();
}

async function removePreviousBackups() {
    for (const name of await fs.readdir(root)) {
        if (name.startsWith('.server-update-backup-') && path.join(root, name) !== backup) {
            await fs.rm(path.join(root, name), { recursive: true, force: true });
        }
    }
}

async function stopChild(child) {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    try { child.kill('SIGTERM'); } catch {}
    await Promise.race([exited, delay(3000)]);
}

async function applyUpdate() {
    if (!Number.isInteger(parentPid) || parentPid <= 0 || !await exists(root) || !await exists(stage)) {
        throw new Error('Nieprawidłowa ścieżka aktualizacji serwera.');
    }
    await waitForParentExit();
    await fs.mkdir(backup, { recursive: true });
    const moved = [];
    let updatedServer = null;
    try {
        for (const name of targetNames) {
            const source = path.join(stage, name);
            if (!await exists(source)) continue;
            const current = path.join(root, name);
            if (await exists(current)) {
                const backupPath = path.join(backup, name);
                await fs.mkdir(path.dirname(backupPath), { recursive: true });
                await fs.rename(current, backupPath);
                moved.push(name);
            }
            await fs.rename(source, current);
            if (!moved.includes(name)) moved.push(name);
        }
        const packageInfo = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
        if (packageInfo.version !== expectedVersion) throw new Error('Wersja paczki nie zgadza się z wydaniem.');
        updatedServer = startServer();
        await waitForHealth();
        await fs.rm(stage, { recursive: true, force: true });
        await removePreviousBackups();
        console.log(`Serwer uruchomiony w wersji ${expectedVersion}.`);
    } catch (error) {
        await stopChild(updatedServer);
        await rollback(moved);
        throw error;
    }
}

applyUpdate().catch(error => {
    console.error(`Aktualizacja serwera nie powiodła się: ${error.message}`);
    process.exitCode = 1;
});
