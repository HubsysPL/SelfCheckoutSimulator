const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('Debian service exposes persistent updater progress and completion', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'self-checkout-deb-status-'));
    const statusPath = path.join(root, 'update-status.json');
    process.env.APP_HOST = '127.0.0.1';
    process.env.APP_PORT = '0';
    process.env.APP_DATA_DIR = path.join(root, 'data');
    process.env.SELF_CHECKOUT_SERVER_MANAGED = 'deb';
    process.env.SERVER_UPDATE_STATUS_PATH = statusPath;
    process.env.SERVER_UPDATE_REQUEST_PATH = path.join(root, 'update-control', 'request');

    await fs.writeFile(statusPath, JSON.stringify({ state: 'downloading', stage: 'Pobieranie pakietu', progress: 42 }));
    const { ready } = require('../server');
    const server = await ready;
    try {
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        let response = await fetch(`${baseUrl}/api/system/server-update/public-status`);
        let status = await response.json();
        assert.equal(response.status, 200);
        assert.equal(status.state, 'downloading');
        assert.equal(status.progress, 42);

        await fs.writeFile(statusPath, JSON.stringify({ state: 'completed', stage: 'Serwer uruchomił się w wersji 1.0.5', progress: 100 }));
        response = await fetch(`${baseUrl}/api/system/server-update/public-status`);
        status = await response.json();
        assert.equal(status.state, 'idle');
        assert.equal(status.currentVersion, require('../package.json').version);
    } finally {
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true, force: true });
    }
});
