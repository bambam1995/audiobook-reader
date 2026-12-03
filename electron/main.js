const { app, BrowserWindow, shell, Menu, dialog, ipcMain } = require('electron');
const path = require('path');
const https = require('https');
const { autoUpdater } = require('electron-updater');

const GITHUB_OWNER = 'bambam1995';
const GITHUB_REPO = 'audiobook-reader';

// Single-instance lock so double-clicking the icon focuses the open window
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
}

let mainWindow = null;
let httpServer = null;
let serverUrl = null;
let isManualUpdateCheck = false;

let updateState = {
  status: 'idle', // 'idle' | 'checking' | 'available' | 'downloading' | 'ready'
  currentVersion: app.getVersion(),
  version: null,
  percent: 0,
  downloadUrl: null,
  platform: process.platform
};

function broadcastUpdateState(patch = {}) {
  updateState = { ...updateState, ...patch, currentVersion: app.getVersion(), platform: process.platform };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:status', updateState);
  }
}

function compareSemver(a, b) {
  const pa = String(a).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

function fetchGithubJson(apiPath) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        hostname: 'api.github.com',
        path: apiPath,
        headers: {
          'User-Agent': `AudioRead/${app.getVersion()}`,
          'Accept': 'application/vnd.github+json'
        },
        timeout: 10000
      },
      (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return reject(new Error(`GitHub API HTTP ${res.statusCode}`));
          }
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Update check timed out'));
    });
  });
}

function fetchLatestGithubRelease() {
  return fetchGithubJson(`/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`);
}

function pickInstallerAsset(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  if (process.platform === 'win32') {
    return assets.find(a => a.name.endsWith('.exe')) || null;
  }
  if (process.platform === 'darwin') {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    return (
      assets.find(a => a.name.endsWith(`Mac-${arch}.dmg`)) ||
      assets.find(a => a.name.endsWith('.dmg')) ||
      null
    );
  }
  return null;
}

async function listAvailableReleases() {
  const raw = await fetchGithubJson(`/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases?per_page=15`);
  const releases = (Array.isArray(raw) ? raw : [])
    .filter(r => !r.draft)
    .map(r => {
      const version = String(r.tag_name || '').replace(/^v/i, '');
      const asset = pickInstallerAsset(r);
      return {
        tag: r.tag_name,
        version,
        publishedAt: r.published_at,
        downloadUrl: asset ? asset.browser_download_url : r.html_url,
        hasDirectInstaller: Boolean(asset),
        releaseUrl: r.html_url
      };
    })
    .filter(r => r.version);

  // Sort newest semantic version first
  releases.sort((a, b) => compareSemver(b.version, a.version));
  if (releases.length > 0) releases[0].isLatest = true;
  return {
    currentVersion: app.getVersion(),
    platform: process.platform,
    releases
  };
}

async function checkMacUpdate(manual = false) {
  try {
    broadcastUpdateState({ status: 'checking' });
    const release = await fetchLatestGithubRelease();
    const latestVersion = (release.tag_name || '').replace(/^v/i, '');
    const currentVersion = app.getVersion();

    if (latestVersion && compareSemver(latestVersion, currentVersion) > 0) {
      const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const dmgAsset =
        assets.find(a => a.name.endsWith(`Mac-${arch}.dmg`)) ||
        assets.find(a => a.name.endsWith('.dmg'));
      const downloadUrl = dmgAsset ? dmgAsset.browser_download_url : release.html_url;

      broadcastUpdateState({ status: 'available', version: latestVersion, downloadUrl });

      if (manual) {
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'Update Available',
          message: `AudioRead v${latestVersion} is available!`,
          detail: `You are currently on v${currentVersion}. Click Download Update to get the new Mac installer (your books and reading progress will stay safe).`,
          buttons: ['Download Update', 'Not Now'],
          defaultId: 0,
          cancelId: 1
        });
        if (response === 0 && downloadUrl) {
          shell.openExternal(downloadUrl);
        }
      }
    } else {
      broadcastUpdateState({ status: 'idle', version: null, downloadUrl: null });
      if (manual) {
        await dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'No Updates Available',
          message: `AudioRead v${currentVersion} is up to date.`
        });
      }
    }
  } catch (err) {
    console.warn('[Updater] Mac check skipped:', err.message);
    broadcastUpdateState({ status: 'idle' });
    if (manual) {
      await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Update Check Unavailable',
        message: 'Could not check for updates right now.',
        detail: 'Make sure you are connected to the internet and the release repository is accessible.'
      });
    }
  }
}

function setupAutoUpdater() {
  if (!app.isPackaged) return;

  if (process.platform === 'win32') {
    // 100% opt-in: NEVER download or install unless the user clicks the Update button
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;

    autoUpdater.on('update-available', (info) => {
      console.log(`[Updater] Update v${info.version} available (waiting for user opt-in).`);
      broadcastUpdateState({ status: 'available', version: info.version, percent: 0 });
      if (isManualUpdateCheck) {
        isManualUpdateCheck = false;
        dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'Update Available',
          message: `AudioRead v${info.version} is available!`,
          detail: 'Would you like to download it now, or skip for later?',
          buttons: ['Download Update', 'Not Now'],
          defaultId: 0,
          cancelId: 1
        }).then(({ response }) => {
          if (response === 0) {
            broadcastUpdateState({ status: 'downloading', percent: 0 });
            autoUpdater.downloadUpdate().catch(() => {});
          }
        });
      }
    });

    autoUpdater.on('update-not-available', () => {
      broadcastUpdateState({ status: 'idle', version: null, percent: 0 });
      if (isManualUpdateCheck) {
        isManualUpdateCheck = false;
        dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'No Updates Available',
          message: `AudioRead v${app.getVersion()} is up to date.`
        });
      }
    });

    autoUpdater.on('download-progress', (progress) => {
      broadcastUpdateState({
        status: 'downloading',
        percent: Math.round(progress.percent || 0)
      });
    });

    autoUpdater.on('update-downloaded', (info) => {
      broadcastUpdateState({ status: 'ready', version: info.version, percent: 100 });
    });

    autoUpdater.on('error', (err) => {
      console.warn('[Updater] Windows update check skipped:', err.message);
      broadcastUpdateState({ status: updateState.version ? 'available' : 'idle', percent: 0 });
      if (isManualUpdateCheck) {
        isManualUpdateCheck = false;
        dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Update Check Unavailable',
          message: 'Could not check for updates right now.',
          detail: 'Make sure you are connected to the internet and the release repository is accessible.'
        });
      }
    });

    // Quietly check (no download, no popup) 5 seconds after launch so the header button lights up if available
    setTimeout(() => {
      isManualUpdateCheck = false;
      autoUpdater.checkForUpdates().catch(() => {});
    }, 5000);
  } else if (process.platform === 'darwin') {
    setTimeout(() => {
      checkMacUpdate(false);
    }, 5000);
  }
}

function triggerManualUpdateCheck() {
  if (!app.isPackaged) {
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Development Mode',
      message: 'Update checks only run in the installed desktop app.'
    });
    return;
  }
  if (process.platform === 'win32') {
    isManualUpdateCheck = true;
    autoUpdater.checkForUpdates().catch(() => {});
  } else if (process.platform === 'darwin') {
    checkMacUpdate(true);
  }
}

function registerUpdaterIpc() {
  ipcMain.handle('updater:get-state', () => updateState);

  ipcMain.handle('updater:check', async () => {
    triggerManualUpdateCheck();
    return updateState;
  });

  ipcMain.handle('updater:download', async () => {
    if (!app.isPackaged) return updateState;
    if (process.platform === 'win32') {
      if (updateState.status === 'available') {
        broadcastUpdateState({ status: 'downloading', percent: 0 });
        autoUpdater.downloadUpdate().catch((err) => {
          console.warn('[Updater] Download failed:', err.message);
          broadcastUpdateState({ status: 'available', percent: 0 });
        });
      }
    } else if (process.platform === 'darwin' && updateState.downloadUrl) {
      shell.openExternal(updateState.downloadUrl);
    }
    return updateState;
  });

  ipcMain.handle('updater:install', async () => {
    if (process.platform === 'win32' && updateState.status === 'ready') {
      autoUpdater.quitAndInstall(false, true);
    }
    return updateState;
  });

  ipcMain.handle('updater:list-releases', async () => {
    try {
      const data = await listAvailableReleases();
      // Also refresh autoUpdater silently on Windows so clicking Latest uses 1-click install
      if (app.isPackaged && process.platform === 'win32') {
        isManualUpdateCheck = false;
        autoUpdater.checkForUpdates().catch(() => {});
      }
      return data;
    } catch (err) {
      return { currentVersion: app.getVersion(), platform: process.platform, releases: [], error: err.message };
    }
  });

  ipcMain.handle('updater:open-download', async (_event, url) => {
    if (typeof url === 'string' && url.startsWith('https://github.com/')) {
      shell.openExternal(url);
      return { ok: true };
    }
    return { ok: false };
  });

  ipcMain.handle('files:pick-folder', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { canceled: true, path: null };
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose Your Books Folder',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths?.length) return { canceled: true, path: null };
    return { canceled: false, path: res.filePaths[0] };
  });
}

async function startEmbeddedServer() {
  // Store books, covers, audio cache, and settings in the user's writable AppData / Application Support folder
  process.env.DATA_DIR = path.join(app.getPath('userData'), 'data');

  const { startServer } = require('../server');
  // Use a consistent localhost port so IndexedDB/localStorage (Firebase login & active profile) persist across restarts
  const PREFERRED_DESKTOP_PORT = 49090;
  let result;
  try {
    result = await startServer({ port: PREFERRED_DESKTOP_PORT, host: '127.0.0.1' });
  } catch {
    result = await startServer({ port: 0, host: '127.0.0.1' });
  }
  httpServer = result.server;
  serverUrl = result.url;
  return serverUrl;
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 620,
    title: 'AudioRead',
    backgroundColor: '#0b0f19',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Allow Firebase/Google OAuth sign-in popups inside Electron, open other external links in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (
      targetUrl.includes('firebaseapp.com/__/auth') ||
      targetUrl.includes('accounts.google.com') ||
      targetUrl.startsWith('about:blank')
    ) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 680,
          autoHideMenuBar: true,
          backgroundColor: '#0b0f19'
        }
      };
    }
    if (targetUrl.startsWith('http://') || targetUrl.startsWith('https://')) {
      if (!targetUrl.startsWith(serverUrl)) {
        shell.openExternal(targetUrl);
        return { action: 'deny' };
      }
    }
    return { action: 'allow' };
  });

  mainWindow.loadURL(url);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function setupAppMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { label: 'Check for Updates…', click: () => triggerManualUpdateCheck() },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    }] : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Data Folder',
          click: () => shell.openPath(path.join(app.getPath('userData'), 'data'))
        },
        ...(!isMac ? [
          { label: 'Check for Updates…', click: () => triggerManualUpdateCheck() }
        ] : []),
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : [{ role: 'close' }])
      ]
    }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  // Use standard Chrome User-Agent so Google Sign-In OAuth popups work cleanly inside the desktop app
  app.userAgentFallback = app.userAgentFallback
    .replace(/Electron\/\S+\s?/g, '')
    .replace(/AudioRead\/\S+\s?/g, '')
    .trim();
  setupAppMenu();
  registerUpdaterIpc();
  const url = await startEmbeddedServer();
  createWindow(url);
  setupAutoUpdater();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && serverUrl) {
      createWindow(serverUrl);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (httpServer) {
    try { httpServer.close(); } catch {}
  }
});
