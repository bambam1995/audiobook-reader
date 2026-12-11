const REPO_RELEASES_URL = 'https://api.github.com/repos/bambam1995/audiobook-reader/releases?per_page=15';
const APK_ASSET_NAME = 'AudioRead-Android.apk';

function normalizeVersion(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

function compareSemver(a, b) {
  const pa = normalizeVersion(a).split('.').map(n => parseInt(n, 10) || 0);
  const pb = normalizeVersion(b).split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function getAppUpdaterPlugin() {
  const cap = window.Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  if (cap?.getPlatform?.() && cap.getPlatform() !== 'android') return null;
  return cap?.Plugins?.AppUpdater || null;
}

function formatBytesMb(bytes) {
  if (!bytes || bytes <= 0) return '0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function initMobileAppUpdater({ showToast, openSettingsModal }) {
  const updaterPlugin = getAppUpdaterPlugin();
  const isAndroidNative = Boolean(updaterPlugin);

  const badgeEl = document.getElementById('mobileVersionBadge');
  const topUpdateBtn = document.getElementById('appUpdateBtn');
  const topUpdateText = document.getElementById('appUpdateText');
  const statusEl = document.getElementById('mobileUpdateStatus');
  const androidControlsEl = document.getElementById('mobileAndroidUpdateControls');
  const checkBtn = document.getElementById('mobileCheckUpdateBtn');
  const versionSelectEl = document.getElementById('mobileVersionSelect');
  const installBtn = document.getElementById('mobileInstallUpdateBtn');
  const progressWrapEl = document.getElementById('mobileUpdateProgressWrap');
  const progressBarEl = document.getElementById('mobileUpdateProgressBar');
  const progressTextEl = document.getElementById('mobileUpdateProgressText');

  let installedVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.3.7';
  let apkReleases = [];
  let isDownloading = false;
  let awaitingPermissionInstall = false;

  const setVersionDisplay = (ver) => {
    const clean = normalizeVersion(ver) || '1.3.7';
    if (badgeEl) badgeEl.textContent = `v${clean}`;
    if (statusEl) {
      statusEl.textContent = isAndroidNative
        ? `Installed: v${clean} — Checking GitHub for APK updates...`
        : `AudioRead v${clean} — Web PWA updates automatically on reload`;
    }
  };

  setVersionDisplay(installedVersion);

  if (!isAndroidNative) {
    androidControlsEl?.classList.add('hidden');
    checkBtn?.classList.add('hidden');
    return { checkForUpdates: async () => null };
  }

  androidControlsEl?.classList.remove('hidden');
  checkBtn?.classList.remove('hidden');

  if (typeof updaterPlugin.addListener === 'function') {
    updaterPlugin.addListener('downloadProgress', (prog) => {
      if (!isDownloading) return;
      const pct = typeof prog?.percent === 'number' && prog.percent >= 0 ? prog.percent : 0;
      if (progressBarEl) progressBarEl.style.width = `${pct}%`;
      if (progressTextEl) {
        const downloaded = formatBytesMb(prog?.downloadedBytes);
        const total = prog?.totalBytes > 0 ? ` / ${formatBytesMb(prog.totalBytes)}` : '';
        progressTextEl.textContent = `Downloading APK: ${pct}% (${downloaded}${total})`;
      }
    });
  }

  const refreshSelectOptions = () => {
    if (!versionSelectEl) return;
    versionSelectEl.innerHTML = '';
    if (!apkReleases.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = `v${installedVersion} (Current)`;
      versionSelectEl.appendChild(opt);
      if (installBtn) installBtn.disabled = true;
      return;
    }

    apkReleases.forEach((rel, idx) => {
      const ver = normalizeVersion(rel.tag_name);
      const isCurrent = compareSemver(ver, installedVersion) === 0;
      const tags = [];
      if (idx === 0) tags.push('Latest');
      if (isCurrent) tags.push('Installed');
      const opt = document.createElement('option');
      opt.value = rel.apkUrl;
      opt.dataset.version = ver;
      opt.textContent = tags.length ? `v${ver} (${tags.join(' • ')})` : `v${ver}`;
      versionSelectEl.appendChild(opt);
    });

    if (installBtn) {
      installBtn.disabled = false;
      updateInstallButtonLabel();
    }
  };

  const updateInstallButtonLabel = () => {
    if (!installBtn || !versionSelectEl) return;
    if (awaitingPermissionInstall) {
      installBtn.textContent = '📲 Install Downloaded Update';
      return;
    }
    const selOpt = versionSelectEl.selectedOptions?.[0];
    const selVer = selOpt?.dataset?.version || '';
    if (selVer && compareSemver(selVer, installedVersion) === 0) {
      installBtn.textContent = '↻ Reinstall Selected';
    } else if (selVer && compareSemver(selVer, installedVersion) > 0) {
      installBtn.textContent = `⬇ Update to v${selVer}`;
    } else if (selVer) {
      installBtn.textContent = `⬇ Install v${selVer}`;
    } else {
      installBtn.textContent = 'Install Selected';
    }
  };

  versionSelectEl?.addEventListener('change', () => {
    awaitingPermissionInstall = false;
    updateInstallButtonLabel();
  });

  const checkForUpdates = async (manual = false) => {
    if (checkBtn) checkBtn.disabled = true;
    try {
      const info = await updaterPlugin.getAppInfo();
      if (info?.versionName) {
        installedVersion = normalizeVersion(info.versionName);
        if (badgeEl) badgeEl.textContent = `v${installedVersion}`;
      }

      const res = await fetch(REPO_RELEASES_URL, {
        headers: { Accept: 'application/vnd.github+json' },
        cache: 'no-store'
      });
      if (!res.ok) throw new Error(`GitHub returned HTTP ${res.status}`);

      const releases = await res.json();
      apkReleases = (Array.isArray(releases) ? releases : [])
        .filter(r => !r.draft && !r.prerelease)
        .map(r => {
          const apkAsset = (r.assets || []).find(a => a.name === APK_ASSET_NAME);
          return apkAsset
            ? {
                tag_name: r.tag_name,
                version: normalizeVersion(r.tag_name),
                apkUrl: apkAsset.browser_download_url
              }
            : null;
        })
        .filter(Boolean);

      refreshSelectOptions();

      const latest = apkReleases[0];
      if (!latest) {
        if (statusEl) statusEl.textContent = `Installed: v${installedVersion} — No APK releases found yet.`;
        topUpdateBtn?.classList.add('hidden');
        if (manual) showToast?.('No Android APK releases found on GitHub yet.');
        return null;
      }

      const cmp = compareSemver(latest.version, installedVersion);
      if (cmp > 0) {
        if (statusEl) {
          statusEl.textContent = `Update available: v${latest.version} (installed: v${installedVersion})`;
        }
        if (topUpdateBtn) {
          topUpdateBtn.classList.remove('hidden');
          topUpdateBtn.classList.remove('ready');
          if (topUpdateText) topUpdateText.textContent = `Update v${latest.version}`;
        }
        if (manual) showToast?.(`Update v${latest.version} is available!`, 4000);
      } else {
        if (statusEl) {
          statusEl.textContent = `Installed: v${installedVersion} — You're on the latest version!`;
        }
        topUpdateBtn?.classList.add('hidden');
        if (manual) showToast?.(`AudioRead v${installedVersion} is up to date.`);
      }
      return latest;
    } catch (err) {
      if (statusEl) {
        statusEl.textContent = `Installed: v${installedVersion} — Could not check updates (${err.message})`;
      }
      if (manual) showToast?.(`Update check failed: ${err.message}`, 4500);
      return null;
    } finally {
      if (checkBtn) checkBtn.disabled = false;
    }
  };

  topUpdateBtn?.addEventListener('click', () => {
    openSettingsModal?.();
  });

  checkBtn?.addEventListener('click', () => {
    checkForUpdates(true);
  });

  installBtn?.addEventListener('click', async () => {
    if (isDownloading) return;

    if (awaitingPermissionInstall) {
      try {
        const res = await updaterPlugin.installCachedApk();
        if (res?.needsPermission) {
          showToast?.('Enable "Allow from this source", then tap Install Downloaded Update.', 5500);
        } else {
          awaitingPermissionInstall = false;
          updateInstallButtonLabel();
          showToast?.('Opening Android installer...', 4000);
        }
      } catch (err) {
        awaitingPermissionInstall = false;
        updateInstallButtonLabel();
        showToast?.(`Install failed: ${err.message}`, 5000);
      }
      return;
    }

    const apkUrl = versionSelectEl?.value;
    if (!apkUrl) {
      showToast?.('Select a release version first.');
      return;
    }

    isDownloading = true;
    installBtn.disabled = true;
    installBtn.textContent = 'Downloading...';
    progressWrapEl?.classList.remove('hidden');
    if (progressBarEl) progressBarEl.style.width = '0%';
    if (progressTextEl) progressTextEl.textContent = 'Connecting to GitHub Releases...';

    try {
      const res = await updaterPlugin.downloadAndInstallApk({ url: apkUrl });
      if (progressBarEl) progressBarEl.style.width = '100%';
      if (res?.needsPermission) {
        awaitingPermissionInstall = true;
        if (progressTextEl) {
          progressTextEl.textContent = 'APK downloaded! Allow "Install unknown apps", then tap Install below.';
        }
        showToast?.('Enable "Allow from this source", then tap Install Downloaded Update.', 6000);
      } else {
        awaitingPermissionInstall = false;
        if (progressTextEl) {
          progressTextEl.textContent = 'Installer launched! If blocked by signature mismatch, uninstall once and install from Releases.';
        }
        showToast?.('Opening Android package installer...', 4500);
      }
    } catch (err) {
      if (progressTextEl) progressTextEl.textContent = `Download error: ${err.message}`;
      showToast?.(`Update download failed: ${err.message}`, 5500);
    } finally {
      isDownloading = false;
      installBtn.disabled = false;
      updateInstallButtonLabel();
    }
  });

  // Check silently shortly after boot
  setTimeout(() => {
    checkForUpdates(false);
  }, 1800);

  return { checkForUpdates };
}
