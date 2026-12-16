const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
process.env.APP_DATA_DIR = path.join(app.getPath('userData'), 'data');
const { autoUpdater } = require('electron-updater');
require('./server');

let mainWindow;

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;

function sendUpdateState(state, details = {}) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-state', { state, ...details });
    }
}

ipcMain.handle('updates:check', async () => {
    try {
        const result = await autoUpdater.checkForUpdates();
        if (!result || !result.isUpdateAvailable) sendUpdateState('not-available');
        return { success: true, updateAvailable: Boolean(result?.isUpdateAvailable) };
    } catch (error) {
        sendUpdateState('error', { message: error.message });
        return { success: false, message: error.message };
    }
});

ipcMain.handle('updates:download', async () => {
    try {
        await autoUpdater.downloadUpdate();
        return { success: true };
    } catch (error) {
        sendUpdateState('error', { message: error.message });
        return { success: false, message: error.message };
    }
});

ipcMain.handle('updates:install', () => autoUpdater.quitAndInstall());
ipcMain.handle('app:version', () => app.getVersion());

autoUpdater.on('checking-for-update', () => sendUpdateState('checking'));
autoUpdater.on('update-available', (info) => sendUpdateState('available', { version: info.version, notes: info.releaseNotes }));
autoUpdater.on('update-not-available', () => sendUpdateState('not-available'));
autoUpdater.on('download-progress', (progress) => sendUpdateState('downloading', { percent: Math.round(progress.percent) }));
autoUpdater.on('update-downloaded', (info) => sendUpdateState('downloaded', { version: info.version }));
autoUpdater.on('error', (error) => sendUpdateState('error', { message: error.message }));

async function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        kiosk: true, 
        autoHideMenuBar: true,
        backgroundColor: '#eeeeee', // Zapobiega białym błyskom
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            preload: path.join(__dirname, 'preload.js'),
            backgroundThrottling: false,
            offscreen: false
        }
    });

    await mainWindow.loadFile('index.html');
    mainWindow.focus();
}

// IPC handler to quit app (called after PIN auth)
ipcMain.on('quit-app', () => {
    app.quit();
});

// Zdarzenia aplikacji
app.whenReady().then(async () => {
    await createWindow();
    if (app.isPackaged) autoUpdater.checkForUpdates().catch(() => {});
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
