const { app, BrowserWindow, shell, Menu, dialog } = require('electron');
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

function fetchLatestGithubRelease() {
  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        hostname: 'api.github.com',
        path: `/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`,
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

async function checkMacUpdate(manual = false) {
  try {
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

      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Update Available',
        message: `AudioRead v${latestVersion} is available!`,
        detail: `You are currently on v${currentVersion}. Download the new Mac installer and drag AudioRead into Applications to update (your books and reading progress will stay safe).`,
        buttons: ['Download Update', 'Later'],
        defaultId: 0,
        cancelId: 1
      });
      if (response === 0 && downloadUrl) {
        shell.openExternal(downloadUrl);
      }
    } else if (manual) {
      await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'No Updates Available',
        message: `AudioRead v${currentVersion} is up to date.`
      });
    }
  } catch (err) {
    console.warn('[Updater] Mac check skipped:', err.message);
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
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('update-available', (info) => {
      console.log(`[Updater] Downloading v${info.version}...`);
      if (isManualUpdateCheck) {
        dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'Downloading Update',
          message: `AudioRead v${info.version} is downloading in the background.`,
          detail: 'You will be prompted to restart once it finishes.'
        });
        isManualUpdateCheck = false;
      }
    });

    autoUpdater.on('update-not-available', () => {
      if (isManualUpdateCheck) {
        dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'No Updates Available',
          message: `AudioRead v${app.getVersion()} is up to date.`
        });
        isManualUpdateCheck = false;
      }
    });

    autoUpdater.on('update-downloaded', async (info) => {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Update Ready to Install',
        message: `AudioRead v${info.version} has been downloaded.`,
        detail: 'Restart AudioRead now to apply the update? All your books, bookmarks, and settings will be preserved.',
        buttons: ['Restart & Install', 'Later'],
        defaultId: 0,
        cancelId: 1
      });
      if (response === 0) {
        autoUpdater.quitAndInstall(false, true);
      }
    });

    autoUpdater.on('error', (err) => {
      console.warn('[Updater] Windows auto-update check skipped:', err.message);
      if (isManualUpdateCheck) {
        dialog.showMessageBox(mainWindow, {
          type: 'warning',
          title: 'Update Check Unavailable',
          message: 'Could not check for updates right now.',
          detail: 'Make sure you are connected to the internet and the release repository is accessible.'
        });
        isManualUpdateCheck = false;
      }
    });

    // Quietly check for updates 5 seconds after launch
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
      message: 'Auto-updates only run in the installed desktop app.'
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

async function startEmbeddedServer() {
  // Store books, covers, audio cache, and settings in the user's writable AppData / Application Support folder
  process.env.DATA_DIR = path.join(app.getPath('userData'), 'data');

  const { startServer } = require('../server');
  // Bind to localhost on an automatically assigned free port so it never conflicts with other apps
  const result = await startServer({ port: 0, host: '127.0.0.1' });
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
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Open external links (e.g., Google AI Studio or update downloads) in the user's system browser
  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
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
  setupAppMenu();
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
