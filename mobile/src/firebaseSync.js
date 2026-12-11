/**
 * Standalone Mobile PWA Cloud Sync (Firebase Auth + Cloud Firestore)
 * Matches audioread-sync-hub & firestore.rules 1-to-1 so iPhone, iPad, Android,
 * PC, Mac, and Raspberry Pi share reading progress, finished badges, bookmarks & profiles.
 */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import {
  getAuth,
  setPersistence,
  browserLocalPersistence,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  GoogleAuthProvider,
  signOut
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  onSnapshot
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

import { Capacitor } from '@capacitor/core';
import { saveProfiles, saveProfileState, saveSettings, updateBookMeta } from './db.js';

const HOSTNAME = typeof window !== 'undefined' ? window.location.hostname : '';
const EFFECTIVE_AUTH_DOMAIN = (
  HOSTNAME === 'audioread-sync-hub.web.app' ||
  HOSTNAME === 'audioread-sync-hub.firebaseapp.com'
) ? HOSTNAME : 'audioread-sync-hub.firebaseapp.com';

const FIREBASE_CONFIG = {
  projectId: 'audioread-sync-hub',
  appId: '1:323808775108:web:51aac035c7d6796830b291',
  storageBucket: 'audioread-sync-hub.firebasestorage.app',
  apiKey: 'AIzaSyBZl9PyRql0dD3UA3vm6IF56flOI0SOmxk',
  authDomain: EFFECTIVE_AUTH_DOMAIN,
  messagingSenderId: '323808775108'
};

const isNativeApp = Capacitor.isNativePlatform();
const isSameOriginAuth = HOSTNAME === EFFECTIVE_AUTH_DOMAIN;

function normBookSyncKey(title, author) {
  const t = String(title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const a = String(author || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return `${t}||${a}`;
}

export function initMobileCloudSync({ getData, onMergedData, onAuthProviderChange, showToast }) {
  const app = initializeApp(FIREBASE_CONFIG);
  const auth = getAuth(app);
  setPersistence(auth, browserLocalPersistence).catch(() => {});
  const fsDb = getFirestore(app);
  const googleProvider = new GoogleAuthProvider();

  let currentUser = null;
  let unsubscribeSnapshot = null;
  let pushTimer = null;
  let lastPushedAt = '';
  let isApplyingRemote = false;

  function setStatus(text, isSignedIn = false) {
    const statusEl = document.getElementById('cloudSyncStatusText');
    const pill = document.getElementById('cloudSyncBadge');
    if (statusEl) statusEl.textContent = text;
    if (pill) {
      pill.classList.toggle('hidden', !isSignedIn);
      if (isSignedIn) pill.title = text;
    }
  }

  function updateAuthUI(user) {
    const signedOutBox = document.getElementById('cloudSyncSignedOut');
    const signedInBox = document.getElementById('cloudSyncSignedIn');
    const userEmailEl = document.getElementById('cloudSyncUserEmail');
    if (signedOutBox) signedOutBox.classList.toggle('hidden', Boolean(user));
    if (signedInBox) signedInBox.classList.toggle('hidden', !user);
    const isGoogle = Boolean(user && (user.providerData || []).some(p => p.providerId === 'google.com'));
    if (userEmailEl) {
      const tag = user ? (isGoogle ? ' (Google)' : ' (Email)') : '';
      userEmailEl.textContent = user ? `${user.email || user.displayName || 'Signed In'}${tag}` : '';
    }
    onAuthProviderChange?.(isGoogle ? 'google' : 'local');
  }

  function getSyncDocRef(uid) {
    return doc(fsDb, 'users', uid, 'sync', 'library');
  }

  function buildPayload(data) {
    const books = data.books || [];
    const bookById = new Map(books.map(b => [b.id, b]));
    const bookProfiles = {};
    for (const b of books) {
      const key = normBookSyncKey(b.title, b.author);
      if (key !== '||' && Array.isArray(b.profileIds)) {
        bookProfiles[key] = [...b.profileIds];
      }
    }

    const profileState = {};
    for (const [pid, ps] of Object.entries(data.profileState || {})) {
      const progress = {};
      for (const [bid, prog] of Object.entries(ps.progress || {})) {
        const b = bookById.get(bid);
        if (!b) continue;
        progress[normBookSyncKey(b.title, b.author)] = { ...prog };
      }
      const bookmarks = {};
      for (const [bid, bms] of Object.entries(ps.bookmarks || {})) {
        const b = bookById.get(bid);
        if (!b || !Array.isArray(bms) || bms.length === 0) continue;
        bookmarks[normBookSyncKey(b.title, b.author)] = bms.slice(0, 100);
      }
      const notes = {};
      for (const [bid, nts] of Object.entries(ps.notes || {})) {
        const b = bookById.get(bid);
        if (!b || !Array.isArray(nts) || nts.length === 0) continue;
        notes[normBookSyncKey(b.title, b.author)] = nts.slice(0, 150);
      }
      const lastBook = ps.lastBookId ? bookById.get(ps.lastBookId) : null;
      profileState[pid] = {
        progress,
        bookmarks,
        notes,
        lastBookKey: lastBook ? normBookSyncKey(lastBook.title, lastBook.author) : null
      };
    }

    const s = data.settings || {};
    const safeEngine = ['edge', 'kokoro', 'gemini'].includes(s.engine) ? s.engine : 'edge';
    const settings = {
      engine: safeEngine,
      playbackRate: Math.min(4.0, Math.max(0.25, Number(s.playbackRate) || 1.0)),
      autoScroll: s.autoScroll !== false,
      googleDriveUrl: String(s.googleDriveUrl || '').slice(0, 512)
    };
    if (s.geminiVoice) settings.voice = String(s.geminiVoice).slice(0, 128);

    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      deviceName: /iPhone|iPad|iPod/i.test(navigator.userAgent) ? 'iPhone / iPad PWA' : 'Mobile PWA',
      profiles: (data.profiles || []).slice(0, 25),
      profileState,
      bookProfiles,
      settings
    };
  }

  async function applyRemoteAndMerge(remote) {
    if (!remote || typeof remote !== 'object') return false;
    if (remote.updatedAt && remote.updatedAt === lastPushedAt) return false;
    const data = getData();
    if (!data) return false;

    isApplyingRemote = true;
    try {
      let changed = false;
      const bookByKey = new Map();
      for (const b of (data.books || [])) {
        bookByKey.set(normBookSyncKey(b.title, b.author), b);
      }

      if (Array.isArray(remote.profiles)) {
        const existingIds = new Set((data.profiles || []).map(p => p.id));
        for (const rp of remote.profiles) {
          if (rp?.id && rp?.name && !existingIds.has(rp.id) && data.profiles.length < 25) {
            data.profiles.push({
              id: String(rp.id).slice(0, 40),
              name: String(rp.name).slice(0, 40),
              avatar: String(rp.avatar || '🎧').slice(0, 8),
              createdAt: rp.createdAt || new Date().toISOString()
            });
            existingIds.add(rp.id);
            changed = true;
          }
        }
        if (changed) await saveProfiles(data.profiles);
      }

      if (remote.bookProfiles && typeof remote.bookProfiles === 'object') {
        for (const [bKey, pIds] of Object.entries(remote.bookProfiles)) {
          const localBook = bookByKey.get(bKey);
          if (localBook && Array.isArray(pIds) && pIds.length > 0) {
            const merged = [...new Set([...(localBook.profileIds || []), ...pIds])];
            if (merged.length !== (localBook.profileIds || []).length) {
              localBook.profileIds = merged;
              await updateBookMeta(localBook);
              changed = true;
            }
          }
        }
      }

      let stateChanged = false;
      if (remote.profileState && typeof remote.profileState === 'object') {
        for (const [pid, rState] of Object.entries(remote.profileState)) {
          if (!rState || typeof rState !== 'object') continue;
          if (!data.profileState[pid]) {
            data.profileState[pid] = { progress: {}, bookmarks: {}, lastBookId: null };
            stateChanged = true;
          }
          const lState = data.profileState[pid];

          for (const [bKey, rProg] of Object.entries(rState.progress || {})) {
            const localBook = bookByKey.get(bKey);
            if (!localBook || !rProg) continue;
            const lProg = lState.progress[localBook.id];
            const rTime = Date.parse(rProg.finishedAt || rProg.lastPlayedAt || 0) || 0;
            const lTime = Date.parse(lProg?.finishedAt || lProg?.lastPlayedAt || 0) || 0;
            if (!lProg || rTime > lTime) {
              lState.progress[localBook.id] = {
                chapterIndex: Number(rProg.chapterIndex) || 0,
                chunkIndex: Number(rProg.chunkIndex) || 0,
                percent: Number(rProg.percent) || 0,
                finished: Boolean(rProg.finished),
                ...(rProg.finishedAt ? { finishedAt: rProg.finishedAt } : {}),
                lastPlayedAt: rProg.lastPlayedAt || new Date().toISOString()
              };
              stateChanged = true;
            }
          }

          for (const [bKey, rBms] of Object.entries(rState.bookmarks || {})) {
            const localBook = bookByKey.get(bKey);
            if (!localBook || !Array.isArray(rBms)) continue;
            if (!lState.bookmarks[localBook.id]) lState.bookmarks[localBook.id] = [];
            const existing = new Set(lState.bookmarks[localBook.id].map(x => x.id));
            for (const bm of rBms) {
              if (bm?.id && !existing.has(bm.id)) {
                lState.bookmarks[localBook.id].push(bm);
                existing.add(bm.id);
                stateChanged = true;
              }
            }
          }

          if (rState.lastBookKey) {
            const lastLocal = bookByKey.get(rState.lastBookKey);
            if (lastLocal) {
              const rLastProg = rState.progress?.[rState.lastBookKey];
              const curLastProg = lState.lastBookId ? lState.progress?.[lState.lastBookId] : null;
              const rT = Date.parse(rLastProg?.lastPlayedAt || 0) || 0;
              const lT = Date.parse(curLastProg?.lastPlayedAt || 0) || 0;
              if (!lState.lastBookId || rT > lT) {
                lState.lastBookId = lastLocal.id;
                stateChanged = true;
              }
            }
          }
        }
      }
      if (stateChanged) {
        await saveProfileState(data.profileState);
        changed = true;
      }

      if (remote.settings?.googleDriveUrl && !data.settings?.googleDriveUrl) {
        data.settings.googleDriveUrl = String(remote.settings.googleDriveUrl).trim();
        await saveSettings(data.settings);
        changed = true;
      }

      if (changed) onMergedData?.();
      return changed;
    } finally {
      isApplyingRemote = false;
    }
  }

  async function pushNow() {
    if (!currentUser || isApplyingRemote) return;
    const data = getData();
    if (!data) return;
    try {
      const payload = buildPayload(data);
      lastPushedAt = payload.updatedAt;
      await setDoc(getSyncDocRef(currentUser.uid), payload);
      const t = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      setStatus(`Synced at ${t} • ${currentUser.email || 'Active'}`, true);
    } catch (err) {
      setStatus(`Sync retry pending (${err.code || err.message})`, true);
    }
  }

  function schedulePush() {
    if (!currentUser || isApplyingRemote) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushNow, 2000);
  }

  async function syncNow() {
    if (!currentUser) return;
    setStatus('Syncing with cloud...', true);
    try {
      const snap = await getDoc(getSyncDocRef(currentUser.uid));
      if (snap.exists()) {
        await applyRemoteAndMerge(snap.data());
      }
      await pushNow();
    } catch (err) {
      setStatus(`Sync error: ${err.message}`, true);
    }
  }

  function startListener(user) {
    if (unsubscribeSnapshot) {
      try { unsubscribeSnapshot(); } catch { /* ignore */ }
    }
    unsubscribeSnapshot = onSnapshot(getSyncDocRef(user.uid), async (snap) => {
      if (!snap.exists()) return;
      const docData = snap.data();
      if (docData?.updatedAt && docData.updatedAt === lastPushedAt) return;
      await applyRemoteAndMerge(docData);
      const t = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      setStatus(`Synced at ${t} • ${user.email || 'Active'}`, true);
    }, () => {});
  }

  getRedirectResult(auth).catch(() => {});

  onAuthStateChanged(auth, async (user) => {
    currentUser = user || null;
    updateAuthUI(currentUser);
    if (currentUser) {
      setStatus(`Connecting as ${currentUser.email || 'user'}...`, true);
      await syncNow();
      startListener(currentUser);
    } else {
      if (unsubscribeSnapshot) {
        try { unsubscribeSnapshot(); } catch { /* ignore */ }
        unsubscribeSnapshot = null;
      }
      setStatus(
        isNativeApp
          ? 'Sign in with Email & Password to sync across devices (or use audioread-sync-hub.web.app in Chrome for 1-tap Google Sign-In).'
          : 'Sign in to sync across Phone, iPad, PC, Mac & Desktop',
        false
      );
    }
  });

  // Wire UI buttons
  const googleBtn = document.getElementById('cloudSyncGoogleBtn');
  const emailBox = document.getElementById('cloudSyncEmailBox');
  const toggleBtn = document.getElementById('toggleEmailAuthBtn');
  const emailInput = document.getElementById('cloudSyncEmail');
  const passInput = document.getElementById('cloudSyncPassword');
  const errEl = document.getElementById('cloudSyncError');
  const infoEl = document.getElementById('cloudSyncInfo');

  if (isNativeApp) {
    googleBtn?.classList.add('hidden');
    toggleBtn?.classList.add('hidden');
    emailBox?.classList.remove('hidden');
  }

  const showErr = (msg) => {
    infoEl?.classList.add('hidden');
    if (!errEl) return;
    errEl.textContent = msg || '';
    errEl.classList.toggle('hidden', !msg);
  };
  const showInfo = (msg) => {
    errEl?.classList.add('hidden');
    if (!infoEl) return;
    infoEl.textContent = msg || '';
    infoEl.classList.toggle('hidden', !msg);
  };

  toggleBtn?.addEventListener('click', () => {
    const opening = emailBox?.classList.contains('hidden');
    emailBox?.classList.toggle('hidden', !opening);
    toggleBtn.textContent = opening
      ? 'Hide Email & Password ▴'
      : 'or sign in with Email & Password ▾';
  });

  document.getElementById('cloudSyncGoogleBtn')?.addEventListener('click', async () => {
    showErr('');
    if (isSameOriginAuth && window.navigator.standalone === true) {
      showInfo('Redirecting to Google Sign-In...');
      await signInWithRedirect(auth, googleProvider);
      return;
    }
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      if (err.code === 'auth/popup-blocked' || err.code === 'auth/cancelled-popup-request') {
        if (isSameOriginAuth) {
          showInfo('Opening Google Sign-In...');
          try {
            await signInWithRedirect(auth, googleProvider);
          } catch (redirErr) {
            showErr(redirErr.message.replace(/^Firebase:\s*/i, ''));
          }
        } else {
          emailBox?.classList.remove('hidden');
          showErr('Popups were blocked — allow popups, sign in via Email below, or open audioread-sync-hub.web.app for 1-tap Google Sign-In.');
        }
      } else if (err.code !== 'auth/popup-closed-by-user') {
        showErr(err.message.replace(/^Firebase:\s*/i, ''));
      }
    }
  });

  document.getElementById('cloudSyncSignInBtn')?.addEventListener('click', async () => {
    showErr('');
    const email = (emailInput?.value || '').trim();
    const pass = passInput?.value || '';
    if (!email || !pass) { showErr('Enter your email and password.'); return; }
    try {
      await signInWithEmailAndPassword(auth, email, pass);
    } catch (err) {
      showErr(err.message.replace(/^Firebase:\s*/i, ''));
    }
  });

  document.getElementById('cloudSyncSignUpBtn')?.addEventListener('click', async () => {
    showErr('');
    const email = (emailInput?.value || '').trim();
    const pass = passInput?.value || '';
    if (!email || pass.length < 6) { showErr('Enter an email and password (6+ characters).'); return; }
    try {
      await createUserWithEmailAndPassword(auth, email, pass);
      showToast?.('✅ Cloud Sync account created!');
    } catch (err) {
      showErr(err.message.replace(/^Firebase:\s*/i, ''));
    }
  });

  document.getElementById('cloudSyncResetPassBtn')?.addEventListener('click', async () => {
    const email = (emailInput?.value || '').trim();
    if (!email) { showErr('Enter your email above first, then tap Forgot password.'); return; }
    try {
      await sendPasswordResetEmail(auth, email);
      showInfo(`✅ Reset link sent to ${email}!`);
    } catch (err) {
      showErr(err.message.replace(/^Firebase:\s*/i, ''));
    }
  });

  document.getElementById('cloudSyncNowBtn')?.addEventListener('click', syncNow);

  document.getElementById('cloudSyncSignOutBtn')?.addEventListener('click', async () => {
    if (unsubscribeSnapshot) {
      try { unsubscribeSnapshot(); } catch { /* ignore */ }
      unsubscribeSnapshot = null;
    }
    await signOut(auth);
  });

  return {
    schedulePush,
    syncNow,
    isSignedIn: () => Boolean(currentUser)
  };
}
