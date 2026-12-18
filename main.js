const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs/promises');
process.env.APP_DATA_DIR = path.join(app.getPath('userData'), 'data');
const SERVER_URL = (process.env.SERVER_URL || `http://127.0.0.1:${process.env.APP_PORT || 3000}`).replace(/\/$/, '');
const POS_ID = (process.env.POS_ID || 'POS-01').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 32) || 'POS-01';
const { autoUpdater } = require('electron-updater');
const localServer = process.env.SERVER_URL ? null : require('./server');

let mainWindow;

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

async function readUpdateChannel() {
    try {
        const settingsPath = path.join(process.env.APP_DATA_DIR, 'settings.json');
        const content = await fs.readFile(settingsPath, 'utf8');
        const settings = JSON.parse(content);
        return settings.updateChannel || 'lts';
    } catch { return 'lts'; }
}

// Kanały aktualizacji realizujemy przez allowPrerelease, a NIE przez
// autoUpdater.channel. electron-updater buduje nazwę pliku metadanych z nazwy
// kanału (getCustomChannelName) i szuka np. 'lts-linux.yml' — takiego pliku
// release nie zawiera, więc aktualizacja kończyła się błędem
// ERR_UPDATER_CHANNEL_FILE_NOT_FOUND. Domyślny kanał 'latest' zawsze wskazuje
// na istniejący plik latest-linux.yml / latest.yml.
async function applyUpdateChannel() {
    const channel = await readUpdateChannel();
    autoUpdater.channel = null;
    autoUpdater.allowPrerelease = channel === 'beta';
    return channel;
}

if (localServer?.setServerUpdateAdapter) {
    localServer.setServerUpdateAdapter({
        check: async () => {
            await applyUpdateChannel();
            const result = await autoUpdater.checkForUpdates();
            return { updateAvailable: Boolean(result?.isUpdateAvailable), version: result?.updateInfo?.version };
        },
        download: async reportProgress => {
            const onProgress = progress => reportProgress(progress.percent);
            autoUpdater.on('download-progress', onProgress);
            try { await autoUpdater.downloadUpdate(); }
            finally { autoUpdater.removeListener('download-progress', onProgress); }
        },
        install: () => {
            // electron-updater v6 nie ma publicznego pola 'downloadedUpdate'
            // (zostało usunięte) — stan pobranego pakietu sprawdza getter
            // 'installerPath' (null, dopóki pakiet nie jest pobrany).
            if (!autoUpdater.installerPath) {
                sendUpdateState('error', { message: 'Pakiet aktualizacji nie został pobrany — nie można zainstalować.' });
                return false;
            }
            autoUpdater.quitAndInstall();
            return true;
        }
    });
}

function sendUpdateState(state, details = {}) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-state', { state, ...details });
    }
}

ipcMain.handle('updates:check', async () => {
    try {
        const channel = await applyUpdateChannel();
        const result = await autoUpdater.checkForUpdates();
        if (!result || !result.isUpdateAvailable) sendUpdateState('not-available');
        return { success: true, updateAvailable: Boolean(result?.isUpdateAvailable), channel };
    } catch (error) {
        sendUpdateState('error', { message: error.message });
        return { success: false, message: error.message };
    }
});

ipcMain.handle('updates:download', async () => {
    try {
        await applyUpdateChannel();
        await autoUpdater.downloadUpdate();
        return { success: true };
    } catch (error) {
        sendUpdateState('error', { message: error.message });
        return { success: false, message: error.message };
    }
});

ipcMain.handle('updates:install', async () => {
    // Bez pobranego pakietu nie restartujemy kasy — wcześniej błąd pobierania
    // kończył się zamknięciem aplikacji i kasą, która nie wstała.
    // electron-updater v6: stan pakietu sprawdza getter 'installerPath'.
    if (!autoUpdater.installerPath) {
        const message = 'Pakiet aktualizacji nie został pobrany — nie można zainstalować.';
        sendUpdateState('error', { message });
        return { success: false, message };
    }
    autoUpdater.quitAndInstall();
    return { success: true };
});
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('app:pos-id', () => POS_ID);

autoUpdater.on('checking-for-update', () => sendUpdateState('checking'));
autoUpdater.on('update-available', (info) => sendUpdateState('available', { version: info.version, notes: info.releaseNotes }));
autoUpdater.on('update-not-available', () => sendUpdateState('not-available'));
autoUpdater.on('download-progress', (progress) => sendUpdateState('downloading', { percent: Math.round(progress.percent) }));
autoUpdater.on('update-downloaded', (info) => sendUpdateState('downloaded', { version: info.version }));
autoUpdater.on('error', (error) => sendUpdateState('error', { message: error.message }));

async function createWindow() {
    if (localServer?.ready) await localServer.ready;
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        kiosk: true, 
        autoHideMenuBar: true,
        backgroundColor: '#eeeeee', // Zapobiega białym błyskom
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'preload.js'),
            backgroundThrottling: false,
            offscreen: false
        }
    });

    await mainWindow.loadURL(`${SERVER_URL}/pos?posId=${encodeURIComponent(POS_ID)}`);
    const trustedOrigin = new URL(SERVER_URL).origin;
    mainWindow.webContents.on('will-navigate', (event, url) => {
        try { if (new URL(url).origin !== trustedOrigin) event.preventDefault(); }
        catch { event.preventDefault(); }
    });
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.focus();
}

// IPC handler to quit app (called after PIN auth)
ipcMain.on('quit-app', () => {
    app.quit();
});

// Zdarzenia aplikacji
app.whenReady().then(async () => {
    await createWindow();
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
    }
});

// IPC handlers that are strictly "System" related can stay here
// Data-related handlers are removed in favor of direct API calls from renderer
