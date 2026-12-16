const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
    quit: () => ipcRenderer.send('quit-app'),
    getVersion: () => ipcRenderer.invoke('app:version'),
    getPosId: () => ipcRenderer.invoke('app:pos-id'),
    checkUpdates: () => ipcRenderer.invoke('updates:check'),
    downloadUpdate: () => ipcRenderer.invoke('updates:download'),
    installUpdate: () => ipcRenderer.invoke('updates:install'),
    onUpdateState: (callback) => {
        const listener = (_event, update) => callback(update);
        ipcRenderer.on('update-state', listener);
        return () => ipcRenderer.removeListener('update-state', listener);
    }
});
