const DB_NAME = 'audioread_mobile_v1';
const DB_VERSION = 1;

let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('bookContent')) db.createObjectStore('bookContent', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('audioCache')) db.createObjectStore('audioCache');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function txGet(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readonly').objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function txPut(store, value, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const os = db.transaction(store, 'readwrite').objectStore(store);
    const req = key !== undefined ? os.put(value, key) : os.put(value);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function txDelete(store, key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readwrite').objectStore(store).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function txGetAll(store) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readonly').objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function txClear(store) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readwrite').objectStore(store).clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export const DEFAULT_SETTINGS = {
  engine: 'device', // 'edge' (Free Edge Neural on Android), 'device' (Offline TTS), or 'gemini' (Gemini 3.8 TTS)
  edgeVoice: 'en-US-AndrewNeural',
  deviceVoiceIndex: -1,
  deviceVoiceLang: 'en-US',
  geminiApiKey: '',
  geminiModel: 'gemini-3.8-flash-tts',
  geminiVoice: 'Charon',
  geminiStyle: 'warm, clear, steady audiobook narrator with natural pacing and expressive phrasing',
  playbackRate: 1.0,
  autoScroll: true,
  googleDriveUrl: ''
};

export const DEFAULT_PROFILE = {
  id: 'main',
  name: 'Main Library',
  avatar: '🎧',
  createdAt: new Date().toISOString()
};

export async function loadAppData() {
  const settings = { ...DEFAULT_SETTINGS, ...((await txGet('kv', 'settings')) || {}) };
  let profiles = await txGet('kv', 'profiles');
  if (!Array.isArray(profiles) || profiles.length === 0) {
    profiles = [DEFAULT_PROFILE];
    await txPut('kv', profiles, 'profiles');
  }
  const profileState = (await txGet('kv', 'profileState')) || {
    [profiles[0].id]: { progress: {}, bookmarks: {}, lastBookId: null }
  };
  const books = (await txGetAll('books')).sort((a, b) => a.title.localeCompare(b.title));
  return { settings, profiles, profileState, books };
}

export async function saveSettings(settings) {
  await txPut('kv', settings, 'settings');
}

export async function saveProfiles(profiles) {
  await txPut('kv', profiles, 'profiles');
}

export async function saveProfileState(profileState) {
  await txPut('kv', profileState, 'profileState');
}

export async function saveBook(bookMeta, chapters, totalPages) {
  await txPut('books', bookMeta);
  await txPut('bookContent', { id: bookMeta.id, totalPages, chapters });
}

export async function getBookContent(bookId) {
  return txGet('bookContent', bookId);
}

export async function updateBookMeta(bookMeta) {
  await txPut('books', bookMeta);
}

export async function deleteBook(bookId) {
  await txDelete('books', bookId);
  await txDelete('bookContent', bookId);
}

export async function getCachedAudio(cacheKey) {
  return txGet('audioCache', cacheKey);
}

export async function putCachedAudio(cacheKey, blob) {
  await txPut('audioCache', blob, cacheKey);
}

export async function clearAudioCache() {
  await txClear('audioCache');
}

export async function getAudioCacheCount() {
  const db = await openDb();
  return new Promise((resolve) => {
    const req = db.transaction('audioCache', 'readonly').objectStore('audioCache').count();
    req.onsuccess = () => resolve(req.result || 0);
    req.onerror = () => resolve(0);
  });
}

export async function getCachedAudioKeys() {
  const db = await openDb();
  return new Promise((resolve) => {
    const req = db.transaction('audioCache', 'readonly').objectStore('audioCache').getAllKeys();
    req.onsuccess = () => resolve(new Set(req.result || []));
    req.onerror = () => resolve(new Set());
  });
}
