/**
 * AudioRead Cross-Platform Cloud Sync Client (Firebase Auth + Cloud Firestore)
 * Syncs listening progress, finished books, bookmarks, study notes, profiles,
 * pronunciations, and Google Drive library links across Phone, iPad, PC, Mac & Pi.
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

const FIREBASE_CONFIG = {
  projectId: 'audioread-sync-hub',
  appId: '1:323808775108:web:51aac035c7d6796830b291',
  storageBucket: 'audioread-sync-hub.firebasestorage.app',
  apiKey: 'AIzaSyBZl9PyRql0dD3UA3vm6IF56flOI0SOmxk',
  authDomain: 'audioread-sync-hub.firebaseapp.com',
  messagingSenderId: '323808775108'
};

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
    const providerTag = user ? (isGoogle ? ' (Google)' : ' (Email)') : '';
    userEmailEl.textContent = user ? `${user.email || user.displayName || 'Signed In'}${providerTag}` : '';
  }
  if (typeof window.__audioreadApplyAuthSource === 'function') {
    window.__audioreadApplyAuthSource(isGoogle ? 'google' : 'local');
  }
}

function getSyncDocRef(uid) {
  return doc(fsDb, 'users', uid, 'sync', 'library');
}

async function pullAndMerge(remoteData) {
  if (!remoteData || typeof remoteData !== 'object') return false;
  if (remoteData.updatedAt && remoteData.updatedAt === lastPushedAt) return false;
  isApplyingRemote = true;
  try {
    const res = await fetch('/api/cloud-sync/merge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(remoteData)
    });
    if (!res.ok) return false;
    const data = await res.json();
    if (data.changed && typeof window.__audioreadReloadState === 'function') {
      await window.__audioreadReloadState();
    }
    return data;
  } finally {
    isApplyingRemote = false;
  }
}

async function pushToCloudNow() {
  if (!currentUser || isApplyingRemote) return;
  try {
    const expRes = await fetch('/api/cloud-sync/export');
    if (!expRes.ok) return;
    const payload = await expRes.json();
    lastPushedAt = payload.updatedAt;
    await setDoc(getSyncDocRef(currentUser.uid), payload);
    const timeStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    setStatus(`Synced at ${timeStr} • ${currentUser.email || 'Cloud Sync Active'}`, true);
  } catch (err) {
    console.warn('Cloud sync push failed:', err.message);
    setStatus(`Sync retry pending (${err.code || err.message})`, true);
  }
}

function schedulePush() {
  if (!currentUser || isApplyingRemote) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushToCloudNow();
  }, 2000);
}

async function syncNow() {
  if (!currentUser) return;
  setStatus('Syncing with cloud...', true);
  try {
    const snap = await getDoc(getSyncDocRef(currentUser.uid));
    if (snap.exists()) {
      const mergeRes = await pullAndMerge(snap.data());
      if (mergeRes && mergeRes.merged) {
        lastPushedAt = mergeRes.merged.updatedAt;
        await setDoc(getSyncDocRef(currentUser.uid), mergeRes.merged);
      }
    } else {
      await pushToCloudNow();
    }
    const timeStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    setStatus(`Synced at ${timeStr} • ${currentUser.email || 'Cloud Sync Active'}`, true);
  } catch (err) {
    console.warn('Cloud sync error:', err);
    setStatus(`Sync error: ${err.message}`, true);
  }
}

function startLiveListener(user) {
  stopLiveListener();
  unsubscribeSnapshot = onSnapshot(getSyncDocRef(user.uid), async (snap) => {
    if (!snap.exists()) return;
    const data = snap.data();
    if (data?.updatedAt && data.updatedAt === lastPushedAt) return;
    await pullAndMerge(data);
    const timeStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    setStatus(`Synced at ${timeStr} • ${user.email || 'Cloud Sync Active'}`, true);
  }, (err) => {
    console.warn('Cloud sync listener error:', err.message);
  });
}

function stopLiveListener() {
  if (unsubscribeSnapshot) {
    try { unsubscribeSnapshot(); } catch { /* ignore */ }
    unsubscribeSnapshot = null;
  }
}

// Complete any pending Google Sign-In redirect (used when popups are blocked on mobile/iPad/desktop)
getRedirectResult(auth).catch((err) => {
  if (err && err.code !== 'auth/popup-closed-by-user') {
    console.warn('Google redirect sign-in error:', err.message);
  }
});

onAuthStateChanged(auth, async (user) => {
  currentUser = user || null;
  updateAuthUI(currentUser);
  if (currentUser) {
    setStatus(`Connecting as ${currentUser.email}...`, true);
    await syncNow();
    startLiveListener(currentUser);
  } else {
    stopLiveListener();
    setStatus('Sign in to sync across Phone, iPad, PC, Mac & Pi', false);
  }
});

// Wire Settings UI controls (Google Sign-In + collapsible Email/Password & Forgot Password)
function wireCloudSyncControls() {
  const emailBox = document.getElementById('cloudSyncEmailBox');
  const toggleBtn = document.getElementById('toggleEmailAuthBtn');
  const emailInput = document.getElementById('cloudSyncEmail');
  const passInput = document.getElementById('cloudSyncPassword');
  const errEl = document.getElementById('cloudSyncError');
  const infoEl = document.getElementById('cloudSyncInfo');

  const showErr = (msg) => {
    if (infoEl) infoEl.classList.add('hidden');
    if (!errEl) return;
    errEl.textContent = msg || '';
    errEl.classList.toggle('hidden', !msg);
  };
  const showInfo = (msg) => {
    if (errEl) errEl.classList.add('hidden');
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
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      if (err.code === 'auth/popup-blocked' || err.code === 'auth/cancelled-popup-request') {
        showInfo('Popup blocked — redirecting to Google Sign-In...');
        try {
          await signInWithRedirect(auth, googleProvider);
        } catch (redirErr) {
          showErr(redirErr.message.replace(/^Firebase:\s*/i, ''));
        }
      } else if (err.code === 'auth/unauthorized-domain') {
        emailBox?.classList.remove('hidden');
        showErr('Google Sign-In requires localhost or an authorized domain. Use Email & Password below on custom LAN IPs.');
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
    } catch (err) {
      showErr(err.message.replace(/^Firebase:\s*/i, ''));
    }
  });

  document.getElementById('cloudSyncResetPassBtn')?.addEventListener('click', async () => {
    const email = (emailInput?.value || '').trim();
    if (!email) {
      showErr('Enter your email address above first, then click Forgot password.');
      emailInput?.focus();
      return;
    }
    try {
      await sendPasswordResetEmail(auth, email);
      showInfo(`✅ Password reset link sent to ${email}! Check your inbox (and spam folder).`);
    } catch (err) {
      showErr(err.message.replace(/^Firebase:\s*/i, ''));
    }
  });

  document.getElementById('cloudSyncNowBtn')?.addEventListener('click', syncNow);

  document.getElementById('cloudSyncSignOutBtn')?.addEventListener('click', async () => {
    stopLiveListener();
    await signOut(auth);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', wireCloudSyncControls);
} else {
  wireCloudSyncControls();
}

// Expose hook for app.js to trigger debounced cloud pushes on progress/bookmark/note/finished updates
window.AudioReadCloudSync = {
  schedulePush,
  syncNow,
  isSignedIn: () => Boolean(currentUser)
};
