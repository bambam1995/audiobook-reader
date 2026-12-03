const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopUpdater', {
  getState: () => ipcRenderer.invoke('updater:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  listReleases: () => ipcRenderer.invoke('updater:list-releases'),
  openReleaseDownload: (url) => ipcRenderer.invoke('updater:open-download', url),
  onStatus: (callback) => {
    const handler = (_event, state) => callback(state);
    ipcRenderer.on('updater:status', handler);
    return () => ipcRenderer.removeListener('updater:status', handler);
  }
});

contextBridge.exposeInMainWorld('desktopFiles', {
  pickFolder: () => ipcRenderer.invoke('files:pick-folder')
});
