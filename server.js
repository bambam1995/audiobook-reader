const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const multer = require('multer');

const { parseBookFile, syncCalibreDirectory } = require('./lib/bookParser');
const { syncGoogleDriveFolder } = require('./lib/cloudSync');
const {
  PREBUILT_VOICES,
  TTS_MODELS,
  STYLE_PRESETS,
  isChunkCached,
  getOrGenerateAudio,
  listExtendedVoices,
  getCacheStats,
  clearAudioCache
} = require('./lib/geminiTts');
const {
  CURATED_EDGE_VOICES,
  isEdgeChunkCached,
  getOrGenerateEdgeAudio,
  listAllEdgeVoices
} = require('./lib/edgeTts');
const {
  KOKORO_VOICES,
  isKokoroChunkCached,
  getOrGenerateKokoroAudio
} = require('./lib/kokoroTts');

// --- Process Crash Guards ---
process.on('uncaughtException', (err) => console.error('⚠️ [uncaughtException]:', err));
process.on('unhandledRejection', (reason) => console.error('⚠️ [unhandledRejection]:', reason));

const PORT = process.env.PORT || 9090;
const APP_VERSION = require('./package.json').version || '1.1.0';
const app = express();

// --- Storage Paths ---
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'audiobook-reader.json');
const BACKUP_FILE = path.join(DATA_DIR, 'audiobook-reader.backup.json');
const BOOKS_CONTENT_DIR = path.join(DATA_DIR, 'books');
const COVERS_DIR = path.join(DATA_DIR, 'covers');
const AUDIO_CACHE_DIR = path.join(DATA_DIR, 'audio-cache');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

for (const dir of [DATA_DIR, BOOKS_CONTENT_DIR, COVERS_DIR, AUDIO_CACHE_DIR, UPLOADS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function detectDefaultCalibreDir() {
  if (process.env.CALIBRE_DIR) return process.env.CALIBRE_DIR;
  const candidates = process.platform === 'win32'
    ? [
        'D:\\Calibre ebook',
        path.join(os.homedir(), 'Calibre Library'),
        path.join(os.homedir(), 'Documents', 'Calibre Library')
      ]
    : [
        path.join(os.homedir(), 'Calibre Library'),
        path.join(os.homedir(), 'calibre-ebooks')
      ];
  return candidates.find(dir => fs.existsSync(dir)) || candidates[0];
}

const DEFAULT_CALIBRE_DIR = detectDefaultCalibreDir();

function getDefaultProfile() {
  return {
    id: 'main',
    name: 'Main Library',
    avatar: '🎧',
    color: '#f59e0b',
    createdAt: new Date().toISOString()
  };
}

function getInitialSeedState() {
  return {
    appName: 'AudioRead',
    version: 3,
    settings: {
      engine: 'edge', // 'edge' (Free Cloud), 'kokoro' (Local Offline AI), or 'gemini' (Google Gemini 3.8 TTS)
      edgeVoice: 'en-US-AndrewMultilingualNeural',
      kokoroVoice: 'am_michael',
      apiKey: process.env.GEMINI_API_KEY || '',
      model: 'gemini-3.8-flash-tts',
      voice: 'Charon',
      style: STYLE_PRESETS[0].style,
      playbackRate: 1.0,
      autoScroll: true,
      calibreDir: DEFAULT_CALIBRE_DIR,
      googleDriveUrl: '',
      cloudAutoSync: false,
      autoPregenOnImport: true,
      pronunciations: [] // [{ find: 'Nicaea', replace: 'Nye-see-uh' }]
    },
    profiles: [getDefaultProfile()],
    profileState: {
      main: { progress: {}, bookmarks: {}, lastBookId: null }
    },
    books: []
  };
}

function ensureProfileState(state, profileId) {
  const pid = profileId || state.profiles?.[0]?.id || 'main';
  if (!state.profileState) state.profileState = {};
  if (!state.profileState[pid]) {
    state.profileState[pid] = { progress: {}, bookmarks: {}, lastBookId: null };
  }
  return state.profileState[pid];
}

let db = loadDb();

function loadDb() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      const seed = getInitialSeedState();
      const mergedSettings = { ...seed.settings, ...(parsed.settings || {}) };
      if (!parsed.settings?.engine) mergedSettings.engine = 'edge';
      if (!mergedSettings.edgeVoice) mergedSettings.edgeVoice = 'en-US-AndrewMultilingualNeural';

      const profiles = Array.isArray(parsed.profiles) && parsed.profiles.length > 0
        ? parsed.profiles
        : [getDefaultProfile()];
      const primaryId = profiles[0].id;

      // Migrate legacy v1/v2 progress & bookmarks into primary profile
      const profileState = parsed.profileState || {};
      if (!profileState[primaryId]) {
        profileState[primaryId] = {
          progress: parsed.progress || {},
          bookmarks: parsed.bookmarks || {},
          lastBookId: parsed.lastBookId || null
        };
      }

      // Ensure every book has a profileIds array
      const books = (Array.isArray(parsed.books) ? parsed.books : []).map(b => ({
        ...b,
        profileIds: Array.isArray(b.profileIds) ? b.profileIds : [primaryId]
      }));

      return {
        ...seed,
        ...parsed,
        version: 3,
        settings: mergedSettings,
        profiles,
        profileState,
        books
      };
    }
  } catch (err) {
    console.error('⚠️ Failed to load DB, trying backup:', err.message);
    try {
      if (fs.existsSync(BACKUP_FILE)) {
        return JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf8'));
      }
    } catch {
      // fall through
    }
  }
  const initial = getInitialSeedState();
  saveDb(initial);
  return initial;
}

function saveDb(state = db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DB_FILE)) {
    try {
      fs.copyFileSync(DB_FILE, BACKUP_FILE);
    } catch {
      // ignore backup copy error
    }
  }
  const tmpFile = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpFile, DB_FILE);
}

function getEffectiveApiKey() {
  return (db.settings?.apiKey || process.env.GEMINI_API_KEY || '').trim();
}

function getBookContent(bookId) {
  const filePath = path.join(BOOKS_CONTENT_DIR, `${bookId}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function applyPronunciations(rawText) {
  let out = String(rawText || '');
  const list = Array.isArray(db.settings?.pronunciations) ? db.settings.pronunciations : [];
  for (const rule of list) {
    if (!rule?.find || !rule?.replace) continue;
    try {
      const escaped = String(rule.find).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`\\b${escaped}\\b`, 'gi');
      out = out.replace(re, String(rule.replace));
    } catch { /* ignore bad regex */ }
  }
  return out;
}

function getEffectiveVoiceForBook(bookId, overrides = {}) {
  const book = db.books.find(b => b.id === bookId);
  const bv = book?.voiceOverride || null;
  const engine = overrides.engine || bv?.engine || db.settings.engine || 'edge';
  const edgeVoice = overrides.edgeVoice || (bv?.engine === 'edge' ? bv.voice : null) || db.settings.edgeVoice || 'en-US-AndrewMultilingualNeural';
  const kokoroVoice = overrides.kokoroVoice || (bv?.engine === 'kokoro' ? bv.voice : null) || db.settings.kokoroVoice || 'am_michael';
  const voice = overrides.voice || (bv?.engine === 'gemini' ? bv.voice : null) || db.settings.voice || 'Charon';
  const model = overrides.model || db.settings.model || 'gemini-3.8-flash-tts';
  const style = overrides.style !== undefined ? overrides.style : (db.settings.style || STYLE_PRESETS[0].style);
  return { engine, edgeVoice, kokoroVoice, voice, model, style };
}

function checkChunkCached(bookId, text, opts = {}) {
  const v = getEffectiveVoiceForBook(bookId, opts);
  const spokenText = applyPronunciations(text);
  if (v.engine === 'edge') {
    return isEdgeChunkCached(AUDIO_CACHE_DIR, bookId, { text: spokenText, voice: v.edgeVoice });
  }
  if (v.engine === 'kokoro') {
    return isKokoroChunkCached(AUDIO_CACHE_DIR, bookId, { text: spokenText, voice: v.kokoroVoice });
  }
  return isChunkCached(AUDIO_CACHE_DIR, bookId, { text: spokenText, voice: v.voice, model: v.model, style: v.style });
}

async function generateAudioForEngine({ bookId, text, engine, voice, edgeVoice, kokoroVoice, model, style, apiKey, priority = 'low' }) {
  const v = getEffectiveVoiceForBook(bookId, { engine, voice, edgeVoice, kokoroVoice, model, style });
  const spokenText = applyPronunciations(text);
  if (v.engine === 'edge') {
    return getOrGenerateEdgeAudio({
      text: spokenText,
      voice: v.edgeVoice,
      bookId,
      cacheDir: AUDIO_CACHE_DIR,
      priority
    });
  }
  if (v.engine === 'kokoro') {
    return getOrGenerateKokoroAudio({
      text: spokenText,
      voice: v.kokoroVoice,
      bookId,
      cacheDir: AUDIO_CACHE_DIR,
      priority
    });
  }
  const res = await getOrGenerateAudio({
    apiKey: apiKey !== undefined ? apiKey : getEffectiveApiKey(),
    text: spokenText,
    voice: v.voice,
    model: v.model,
    style: v.style,
    bookId,
    cacheDir: AUDIO_CACHE_DIR
  });
  return { ...res, contentType: 'audio/wav' };
}

function getNetworkInfo(port) {
  const hostname = os.hostname().toLowerCase();
  const nets = os.networkInterfaces();
  let tailscaleIp = null;
  let lanIp = null;

  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        if (name.toLowerCase().includes('tailscale') || net.address.startsWith('100.')) {
          tailscaleIp = net.address;
        } else if (!lanIp) {
          lanIp = net.address;
        }
      }
    }
  }

  return {
    hostname,
    port,
    localUrl: `http://localhost:${port}`,
    lanUrl: lanIp ? `http://${lanIp}:${port}` : null,
    tailscaleUrl: tailscaleIp ? `http://${tailscaleIp}:${port}` : null,
    hostUrl: `http://${hostname}:${port}`
  };
}

// --- Middleware ---
app.use(express.json({ limit: '25mb' }));
app.use('/covers', express.static(COVERS_DIR, { maxAge: '7d' }));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  dest: UPLOADS_DIR,
  limits: { fileSize: 100 * 1024 * 1024 }
});

const pregenJobs = new Map();

// --- Background Auto-Generate Audio Queue (Audible-Ready Books) ---
const audioQueueState = {
  running: false,
  cancelRequested: false,
  queue: [], // array of bookIds
  activeBookId: null,
  activeBookTitle: '',
  completed: 0,
  total: 0
};

function persistPendingAudioQueue() {
  const ids = [];
  if (audioQueueState.activeBookId && !audioQueueState.cancelRequested) {
    ids.push(audioQueueState.activeBookId);
  }
  for (const bid of audioQueueState.queue) {
    if (bid && !ids.includes(bid)) ids.push(bid);
  }
  for (const job of pregenJobs.values()) {
    if (job.scope === 'book' && job.status === 'running' && !job.cancelled && !ids.includes(job.bookId)) {
      ids.push(job.bookId);
    }
  }
  db.pendingAudioQueue = ids;
  saveDb();
}

function getAudioQueueStatus() {
  if (audioQueueState.running) {
    return {
      running: true,
      activeBookId: audioQueueState.activeBookId,
      activeBookTitle: audioQueueState.activeBookTitle,
      completed: audioQueueState.completed,
      total: audioQueueState.total,
      percent: audioQueueState.total > 0 ? Math.min(100, Math.round((audioQueueState.completed / audioQueueState.total) * 100)) : 0,
      queuedCount: audioQueueState.queue.length
    };
  }
  for (const job of pregenJobs.values()) {
    if (job.scope === 'book' && job.status === 'running' && !job.cancelled) {
      const book = db.books.find(b => b.id === job.bookId);
      return {
        running: true,
        activeBookId: job.bookId,
        activeBookTitle: book?.title || '',
        completed: job.completed,
        total: job.total,
        percent: job.total > 0 ? Math.min(100, Math.round((job.completed / job.total) * 100)) : 0,
        queuedCount: 0
      };
    }
  }
  return {
    running: false,
    activeBookId: null,
    activeBookTitle: '',
    completed: 0,
    total: 0,
    percent: 0,
    queuedCount: 0
  };
}

function enqueueBooksForAudio(bookIds, force = false) {
  if (!force && (!db.settings.autoPregenOnImport || (db.settings.engine || 'edge') !== 'edge')) {
    return 0;
  }
  let added = 0;
  for (const bid of bookIds) {
    if (!bid) continue;
    if (bid === audioQueueState.activeBookId || audioQueueState.queue.includes(bid)) continue;
    audioQueueState.queue.push(bid);
    added++;
  }
  if (added > 0) {
    persistPendingAudioQueue();
    if (!audioQueueState.running) {
      processAudioQueue();
    }
  }
  return added;
}

async function processAudioQueue() {
  if (audioQueueState.running) return;
  audioQueueState.running = true;
  audioQueueState.cancelRequested = false;

  try {
    while (audioQueueState.queue.length > 0 && !audioQueueState.cancelRequested) {
      const bookId = audioQueueState.queue.shift();
      const book = db.books.find(b => b.id === bookId);
      const content = getBookContent(bookId);
      if (!book || !content || !Array.isArray(content.chapters)) {
        persistPendingAudioQueue();
        continue;
      }

      const engine = db.settings.engine || 'edge';
      if (engine === 'gemini' && !getEffectiveApiKey()) break;

      const allTasks = [];
      content.chapters.forEach((ch, chIdx) => {
        (ch.chunks || []).forEach((rawCh) => {
          const text = typeof rawCh === 'string' ? rawCh : rawCh?.text;
          if (text && text.trim()) allTasks.push({ chIdx, text });
        });
      });

      const voiceOpts = {
        engine,
        edgeVoice: db.settings.edgeVoice,
        kokoroVoice: db.settings.kokoroVoice,
        voice: db.settings.voice,
        model: db.settings.model,
        style: db.settings.style
      };
      const pendingTasks = [];
      let alreadyCached = 0;
      for (const item of allTasks) {
        if (checkChunkCached(bookId, item.text, voiceOpts)) {
          alreadyCached++;
        } else {
          pendingTasks.push(item);
        }
      }

      audioQueueState.activeBookId = bookId;
      audioQueueState.activeBookTitle = book.title;
      audioQueueState.completed = alreadyCached;
      audioQueueState.total = allTasks.length;
      persistPendingAudioQueue();

      if (pendingTasks.length === 0) {
        console.log(`✅ "${book.title}" is already 100% cached (${alreadyCached}/${allTasks.length})!`);
        audioQueueState.activeBookId = null;
        persistPendingAudioQueue();
        continue;
      }

      console.log(`🎧 Generating audio for "${book.title}" (${alreadyCached}/${allTasks.length} cached, ${pendingTasks.length} remaining)...`);
      let cursor = 0;
      const failedItems = [];
      const concurrency = engine === 'edge' ? 3 : 1;

      const worker = async () => {
        while (cursor < pendingTasks.length && !audioQueueState.cancelRequested) {
          const item = pendingTasks[cursor++];
          try {
            await generateAudioForEngine({
              bookId,
              text: item.text,
              ...voiceOpts
            });
          } catch {
            failedItems.push(item);
          }
          audioQueueState.completed++;
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));

      if (!audioQueueState.cancelRequested && failedItems.length > 0) {
        await new Promise(r => setTimeout(r, 2000));
        for (const item of failedItems) {
          if (audioQueueState.cancelRequested) break;
          try {
            await generateAudioForEngine({
              bookId,
              text: item.text,
              ...voiceOpts
            });
          } catch { /* ignore */ }
        }
      }

      if (!audioQueueState.cancelRequested) {
        console.log(`✅ Finished pre-generating "${book.title}"!`);
      }
      audioQueueState.activeBookId = null;
      persistPendingAudioQueue();
    }
  } finally {
    audioQueueState.running = false;
    audioQueueState.activeBookId = null;
    audioQueueState.activeBookTitle = '';
    audioQueueState.completed = 0;
    audioQueueState.total = 0;
    persistPendingAudioQueue();
  }
}

// --- API Routes ---

app.get('/api/network', (req, res) => {
  res.json(getNetworkInfo(PORT));
});

app.get('/api/state', (req, res) => {
  const apiKey = getEffectiveApiKey();
  const maskedKey = apiKey ? `${apiKey.slice(0, 6)}••••${apiKey.slice(-4)}` : '';
  const cacheStats = getCacheStats(AUDIO_CACHE_DIR);
  const requestedProfile = req.query.profileId;
  const activeProfileId = (requestedProfile === 'all' || db.profiles.some(p => p.id === requestedProfile))
    ? requestedProfile
    : (db.profiles[0]?.id || 'main');
  const stateKey = activeProfileId === 'all' ? (db.profiles[0]?.id || 'main') : activeProfileId;
  const pState = ensureProfileState(db, stateKey);

  res.json({
    appName: db.appName,
    appVersion: APP_VERSION,
    profiles: db.profiles,
    activeProfileId,
    books: db.books,
    progress: pState.progress || {},
    bookmarks: pState.bookmarks || {},
    notes: pState.notes || {},
    lastBookId: pState.lastBookId || null,
    audioQueue: getAudioQueueStatus(),
    settings: {
      ...db.settings,
      apiKey: undefined,
      hasApiKey: Boolean(apiKey),
      maskedApiKey: maskedKey,
      envKeyActive: Boolean(process.env.GEMINI_API_KEY && !db.settings.apiKey)
    },
    edgeVoices: CURATED_EDGE_VOICES,
    kokoroVoices: KOKORO_VOICES,
    voices: PREBUILT_VOICES,
    models: TTS_MODELS,
    stylePresets: STYLE_PRESETS,
    cacheStats,
    network: getNetworkInfo(PORT)
  });
});

// --- Custom Profiles Management ---
app.post('/api/profiles', (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: 'Profile name is required.' });
  const avatar = String(req.body?.avatar || '📚').trim().slice(0, 4);
  const color = String(req.body?.color || '#38bdf8').trim();
  const copyAllBooks = Boolean(req.body?.copyAllBooks);

  const id = `prof-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  const profile = { id, name, avatar, color, createdAt: new Date().toISOString() };
  db.profiles.push(profile);
  ensureProfileState(db, id);

  if (copyAllBooks) {
    for (const b of db.books) {
      if (!Array.isArray(b.profileIds)) b.profileIds = [];
      if (!b.profileIds.includes(id)) b.profileIds.push(id);
    }
  }

  saveDb();
  res.json({ ok: true, profile, profiles: db.profiles });
});

app.patch('/api/profiles/:profileId', (req, res) => {
  const profile = db.profiles.find(p => p.id === req.params.profileId);
  if (!profile) return res.status(404).json({ error: 'Profile not found.' });
  if (typeof req.body?.name === 'string' && req.body.name.trim()) {
    profile.name = req.body.name.trim().slice(0, 40);
  }
  if (typeof req.body?.avatar === 'string' && req.body.avatar.trim()) {
    profile.avatar = req.body.avatar.trim().slice(0, 4);
  }
  if (typeof req.body?.color === 'string' && req.body.color.trim()) {
    profile.color = req.body.color.trim();
  }
  saveDb();
  res.json({ ok: true, profile, profiles: db.profiles });
});

app.delete('/api/profiles/:profileId', (req, res) => {
  const { profileId } = req.params;
  if (db.profiles.length <= 1) {
    return res.status(400).json({ error: 'You must keep at least one profile.' });
  }
  db.profiles = db.profiles.filter(p => p.id !== profileId);
  delete db.profileState[profileId];
  for (const b of db.books) {
    if (Array.isArray(b.profileIds)) {
      b.profileIds = b.profileIds.filter(id => id !== profileId);
    }
  }
  saveDb();
  res.json({ ok: true, profiles: db.profiles });
});

app.post('/api/books/:bookId/profiles', (req, res) => {
  const book = db.books.find(b => b.id === req.params.bookId);
  if (!book) return res.status(404).json({ error: 'Book not found.' });
  const validIds = new Set(db.profiles.map(p => p.id));
  const nextIds = Array.isArray(req.body?.profileIds)
    ? [...new Set(req.body.profileIds.filter(id => validIds.has(id)))]
    : [];
  book.profileIds = nextIds;
  saveDb();
  res.json({ ok: true, bookId: book.id, profileIds: book.profileIds });
});

app.post('/api/settings', (req, res) => {
  const body = req.body || {};
  if (body.engine === 'edge' || body.engine === 'kokoro' || body.engine === 'gemini') {
    db.settings.engine = body.engine;
  }
  if (typeof body.edgeVoice === 'string' && body.edgeVoice.trim()) {
    db.settings.edgeVoice = body.edgeVoice.trim();
  }
  if (typeof body.kokoroVoice === 'string' && body.kokoroVoice.trim()) {
    db.settings.kokoroVoice = body.kokoroVoice.trim();
  }
  if (typeof body.apiKey === 'string') {
    db.settings.apiKey = body.apiKey.trim();
  }
  if (typeof body.model === 'string' && TTS_MODELS.some(m => m.id === body.model)) {
    db.settings.model = body.model;
  }
  if (typeof body.voice === 'string' && body.voice.trim()) {
    db.settings.voice = body.voice.trim();
  }
  if (typeof body.style === 'string') {
    db.settings.style = body.style.trim();
  }
  if (typeof body.playbackRate === 'number' && body.playbackRate >= 0.5 && body.playbackRate <= 2.5) {
    db.settings.playbackRate = body.playbackRate;
  }
  if (typeof body.autoScroll === 'boolean') {
    db.settings.autoScroll = body.autoScroll;
  }
  if (typeof body.calibreDir === 'string' && body.calibreDir.trim()) {
    db.settings.calibreDir = body.calibreDir.trim();
  }
  if (typeof body.googleDriveUrl === 'string') {
    db.settings.googleDriveUrl = body.googleDriveUrl.trim();
  }
  if (typeof body.cloudAutoSync === 'boolean') {
    db.settings.cloudAutoSync = body.cloudAutoSync;
  }
  if (typeof body.autoPregenOnImport === 'boolean') {
    db.settings.autoPregenOnImport = body.autoPregenOnImport;
  }
  if (Array.isArray(body.pronunciations)) {
    db.settings.pronunciations = body.pronunciations
      .filter(r => r && typeof r.find === 'string' && typeof r.replace === 'string' && r.find.trim() && r.replace.trim())
      .map(r => ({ find: r.find.trim().slice(0, 60), replace: r.replace.trim().slice(0, 80) }))
      .slice(0, 200);
  }
  saveDb();

  const apiKey = getEffectiveApiKey();
  res.json({
    ok: true,
    hasApiKey: Boolean(apiKey),
    maskedApiKey: apiKey ? `${apiKey.slice(0, 6)}••••${apiKey.slice(-4)}` : '',
    settings: { ...db.settings, apiKey: undefined }
  });
});

app.get('/api/voices/edge-all', async (req, res) => {
  try {
    const voices = await listAllEdgeVoices();
    res.json({ voices });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/voices/extended', async (req, res) => {
  try {
    const apiKey = getEffectiveApiKey();
    if (!apiKey) {
      return res.status(400).json({ error: 'Add your Gemini API key in Settings first to browse the Gemini Extended Voice Library.' });
    }
    const voices = await listExtendedVoices(apiKey);
    res.json({ voices });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tts/test', async (req, res) => {
  try {
    const engine = req.body?.engine || db.settings.engine || 'edge';
    const voiceLabel = engine === 'edge'
      ? (req.body?.edgeVoice || db.settings.edgeVoice)
      : (req.body?.voice || db.settings.voice);
    const shortName = String(voiceLabel).replace(/^en-[A-Z]{2}-/, '').replace(/(Multilingual)?Neural$/, '');
    const text = req.body?.text || `Hello! This is ${shortName} speaking. Your remote audiobook library is ready for listening.`;

    const result = await generateAudioForEngine({
      bookId: '_voice-preview',
      text,
      engine,
      edgeVoice: req.body?.edgeVoice || db.settings.edgeVoice,
      kokoroVoice: req.body?.kokoroVoice || db.settings.kokoroVoice,
      voice: req.body?.voice || db.settings.voice,
      model: req.body?.model || db.settings.model,
      style: req.body?.style ?? db.settings.style,
      apiKey: req.body?.apiKey ? req.body.apiKey.trim() : getEffectiveApiKey(),
      priority: 'high'
    });

    res.setHeader('Content-Type', result.contentType || 'audio/mpeg');
    res.setHeader('X-TTS-Cached', result.cached ? 'true' : 'false');
    fs.createReadStream(result.filePath).pipe(res);
  } catch (err) {
    console.error('TTS Test error:', err.message);
    res.status(err.code === 'NO_API_KEY' ? 400 : 500).json({ error: err.message });
  }
});

// --- Books & Chapters ---

function normalizeChunk(rawChunk) {
  if (typeof rawChunk === 'string') {
    return { text: rawChunk, html: null, kind: 'paragraph', page: 1, chapterPage: 1 };
  }
  return {
    text: rawChunk.text || '',
    html: rawChunk.html || null,
    kind: rawChunk.kind || 'paragraph',
    page: rawChunk.page || 1,
    chapterPage: rawChunk.chapterPage || 1,
    continued: Boolean(rawChunk.continued)
  };
}

app.get('/api/books/:bookId/chapters/:chapterIndex', (req, res) => {
  const { bookId } = req.params;
  const chapterIndex = parseInt(req.params.chapterIndex, 10);
  const book = db.books.find(b => b.id === bookId);
  if (!book) return res.status(404).json({ error: 'Book not found' });

  const content = getBookContent(bookId);
  if (!content || !content.chapters[chapterIndex]) {
    return res.status(404).json({ error: 'Chapter not found' });
  }

  const chapter = content.chapters[chapterIndex];
  const opts = {
    engine: req.query.engine || db.settings.engine,
    edgeVoice: req.query.edgeVoice || db.settings.edgeVoice,
    voice: req.query.voice || db.settings.voice,
    model: req.query.model || db.settings.model,
    style: req.query.style !== undefined ? req.query.style : db.settings.style
  };

  const chunks = chapter.chunks.map((raw, idx) => {
    const c = normalizeChunk(raw);
    return {
      index: idx,
      text: c.text,
      html: c.html,
      kind: c.kind,
      page: c.page,
      chapterPage: c.chapterPage,
      continued: c.continued,
      cached: checkChunkCached(bookId, c.text, opts)
    };
  });

  res.json({
    bookId,
    chapterIndex,
    title: chapter.title,
    startPage: chapter.startPage || 1,
    endPage: chapter.endPage || 1,
    pageCount: chapter.pageCount || 1,
    totalBookPages: content.totalPages || book.totalPages || 1,
    estimatedMinutes: chapter.estimatedMinutes,
    cachedCount: chunks.filter(c => c.cached).length,
    totalChunks: chunks.length,
    chunks
  });
});

app.get('/api/books/:bookId/chapters/:chapterIndex/chunks/:chunkIndex/audio', async (req, res) => {
  try {
    const { bookId } = req.params;
    const chapterIndex = parseInt(req.params.chapterIndex, 10);
    const chunkIndex = parseInt(req.params.chunkIndex, 10);

    const content = getBookContent(bookId);
    const chapter = content?.chapters?.[chapterIndex];
    const rawChunk = chapter?.chunks?.[chunkIndex];
    const chunkText = typeof rawChunk === 'string' ? rawChunk : rawChunk?.text;
    if (!chunkText) {
      return res.status(404).json({ error: 'Passage not found' });
    }

    const result = await generateAudioForEngine({
      bookId,
      text: chunkText,
      engine: req.query.engine || db.settings.engine,
      edgeVoice: req.query.edgeVoice || db.settings.edgeVoice,
      kokoroVoice: req.query.kokoroVoice || db.settings.kokoroVoice,
      voice: req.query.voice || db.settings.voice,
      model: req.query.model || db.settings.model,
      style: req.query.style !== undefined ? req.query.style : db.settings.style,
      priority: 'high'
    });

    const stat = fs.statSync(result.filePath);
    const fileSize = stat.size;
    const range = req.headers.range;

    res.setHeader('Content-Type', result.contentType || 'audio/mpeg');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-TTS-Cached', result.cached ? 'true' : 'false');
    res.setHeader('Cache-Control', 'public, max-age=86400');

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      const chunksize = (end - start) + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Content-Length': chunksize
      });
      fs.createReadStream(result.filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Length': fileSize });
      fs.createReadStream(result.filePath).pipe(res);
    }
  } catch (err) {
    console.error('Audio generation error:', err.message);
    if (!res.headersSent) {
      res.status(err.code === 'NO_API_KEY' ? 400 : 500).json({ error: err.message });
    }
  }
});

// Background whole-book pre-generation (runs on server even if browser/phone closes!)
app.post('/api/books/:bookId/pregenerate', (req, res) => {
  const { bookId } = req.params;
  const engine = req.body?.engine || db.settings.engine || 'edge';

  if (engine === 'gemini' && !getEffectiveApiKey()) {
    return res.status(400).json({ error: 'Gemini API key is not configured. Switch to Free Edge Neural TTS or add a Gemini key in Settings.' });
  }

  // Reuse existing running book job if one is already active for this book
  for (const existing of pregenJobs.values()) {
    if (existing.bookId === bookId && existing.scope === 'book' && existing.status === 'running') {
      return res.json({ jobId: existing.id, total: existing.total, resumed: true });
    }
  }

  const content = getBookContent(bookId);
  if (!content || !Array.isArray(content.chapters) || content.chapters.length === 0) {
    return res.status(404).json({ error: 'Book content not found' });
  }

  const tasks = [];
  content.chapters.forEach((ch, chIdx) => {
    (ch.chunks || []).forEach((rawCh, ckIdx) => {
      const text = typeof rawCh === 'string' ? rawCh : rawCh?.text;
      if (text && text.trim()) {
        tasks.push({ chIdx, ckIdx, chapterTitle: ch.title, text });
      }
    });
  });

  const edgeVoice = req.body?.edgeVoice || db.settings.edgeVoice;
  const kokoroVoice = req.body?.kokoroVoice || db.settings.kokoroVoice;
  const voice = req.body?.voice || db.settings.voice;
  const model = req.body?.model || db.settings.model;
  const style = req.body?.style !== undefined ? req.body.style : db.settings.style;
  const voiceOpts = { engine, edgeVoice, kokoroVoice, voice, model, style };

  const pendingTasks = [];
  let alreadyCached = 0;
  for (const item of tasks) {
    if (checkChunkCached(bookId, item.text, voiceOpts)) {
      alreadyCached++;
    } else {
      pendingTasks.push(item);
    }
  }

  const jobId = `bookjob-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const job = {
    id: jobId,
    scope: 'book',
    bookId,
    chapterCount: content.chapters.length,
    currentChapter: (pendingTasks[0]?.chIdx ?? (content.chapters.length - 1)) + 1,
    currentChapterTitle: pendingTasks[0]?.chapterTitle || content.chapters[0]?.title || '',
    total: tasks.length,
    completed: alreadyCached,
    cachedHits: alreadyCached,
    failedCount: 0,
    status: pendingTasks.length === 0 ? 'done' : 'running',
    error: null,
    cancelled: false
  };
  pregenJobs.set(jobId, job);
  if (job.status === 'running') persistPendingAudioQueue();

  const concurrency = engine === 'edge' ? 3 : 1;

  if (pendingTasks.length > 0) (async () => {
    let cursor = 0;
    const failedItems = [];

    const worker = async () => {
      while (cursor < pendingTasks.length) {
        if (job.cancelled) return;
        const idx = cursor++;
        const item = pendingTasks[idx];
        job.currentChapter = item.chIdx + 1;
        job.currentChapterTitle = item.chapterTitle || `Chapter ${item.chIdx + 1}`;

        try {
          const r = await generateAudioForEngine({
            bookId,
            text: item.text,
            ...voiceOpts
          });
          if (r.cached) job.cachedHits++;
        } catch (err) {
          failedItems.push(item);
          console.warn(`Pre-gen pass 1 miss (${bookId} ch${item.chIdx}#${item.ckIdx}):`, err.message);
        }
        job.completed++;
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));

      // Automatic second-pass cleanup sweep for any missed passages (1 at a time)
      if (!job.cancelled && failedItems.length > 0) {
        await new Promise(r => setTimeout(r, 2000));
        let stillFailed = 0;
        for (const item of failedItems) {
          if (job.cancelled) break;
          job.currentChapter = item.chIdx + 1;
          try {
            await generateAudioForEngine({
              bookId,
              text: item.text,
              ...voiceOpts
            });
          } catch (err) {
            stillFailed++;
            console.warn(`Pre-gen cleanup miss (${bookId} ch${item.chIdx}#${item.ckIdx}):`, err.message);
          }
        }
        job.failedCount = stillFailed;
      }

      job.status = job.cancelled ? 'cancelled' : 'done';
    } catch (err) {
      job.status = 'error';
      job.error = err.message;
    } finally {
      persistPendingAudioQueue();
    }
  })();

  res.json({ jobId, total: job.total, alreadyCached });
});

app.get('/api/books/:bookId/pregenerate/active', (req, res) => {
  const { bookId } = req.params;
  for (const job of pregenJobs.values()) {
    if (job.bookId === bookId && job.status === 'running') {
      return res.json({ active: true, job });
    }
  }
  if (audioQueueState.running && audioQueueState.activeBookId === bookId) {
    const book = db.books.find(b => b.id === bookId);
    return res.json({
      active: true,
      job: {
        id: 'audio-queue',
        scope: 'book',
        bookId,
        chapterCount: book?.chapterCount || 1,
        currentChapter: 1,
        total: audioQueueState.total,
        completed: audioQueueState.completed,
        status: 'running'
      }
    });
  }
  res.json({ active: false, job: null });
});

// Background chapter pre-generation
app.post('/api/books/:bookId/chapters/:chapterIndex/pregenerate', (req, res) => {
  const { bookId } = req.params;
  const chapterIndex = parseInt(req.params.chapterIndex, 10);
  const engine = req.body?.engine || db.settings.engine || 'edge';

  if (engine === 'gemini' && !getEffectiveApiKey()) {
    return res.status(400).json({ error: 'Gemini API key is not configured. Switch to Free Edge Neural TTS or add a Gemini key in Settings.' });
  }

  const content = getBookContent(bookId);
  const chapter = content?.chapters?.[chapterIndex];
  if (!chapter) {
    return res.status(404).json({ error: 'Chapter not found' });
  }

  const jobId = `job-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const job = {
    id: jobId,
    bookId,
    chapterIndex,
    total: chapter.chunks.length,
    completed: 0,
    cachedHits: 0,
    status: 'running',
    error: null,
    cancelled: false
  };
  pregenJobs.set(jobId, job);

  (async () => {
    try {
      for (let i = 0; i < chapter.chunks.length; i++) {
        if (job.cancelled) {
          job.status = 'cancelled';
          return;
        }
        const rawCh = chapter.chunks[i];
        const text = typeof rawCh === 'string' ? rawCh : rawCh?.text;
        const r = await generateAudioForEngine({
          bookId,
          text,
          engine,
          edgeVoice: req.body?.edgeVoice || db.settings.edgeVoice,
          voice: req.body?.voice || db.settings.voice,
          model: req.body?.model || db.settings.model,
          style: req.body?.style !== undefined ? req.body.style : db.settings.style
        });
        job.completed++;
        if (r.cached) job.cachedHits++;
      }
      job.status = 'done';
    } catch (err) {
      job.status = 'error';
      job.error = err.message;
    }
  })();

  res.json({ jobId, total: job.total });
});

app.get('/api/pregenerate/:jobId', (req, res) => {
  if (req.params.jobId === 'audio-queue') {
    const book = db.books.find(b => b.id === audioQueueState.activeBookId);
    return res.json({
      id: 'audio-queue',
      scope: 'book',
      bookId: audioQueueState.activeBookId,
      chapterCount: book?.chapterCount || 1,
      currentChapter: 1,
      total: audioQueueState.total,
      completed: audioQueueState.completed,
      status: audioQueueState.running ? 'running' : (audioQueueState.cancelRequested ? 'cancelled' : 'done')
    });
  }
  const job = pregenJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

app.post('/api/pregenerate/:jobId/cancel', (req, res) => {
  if (req.params.jobId === 'audio-queue') {
    audioQueueState.cancelRequested = true;
    audioQueueState.queue = [];
    persistPendingAudioQueue();
    return res.json({ ok: true });
  }
  const job = pregenJobs.get(req.params.jobId);
  if (job) {
    job.cancelled = true;
    persistPendingAudioQueue();
  }
  res.json({ ok: true });
});

// Progress & Bookmarks (per-profile!)
app.post('/api/books/:bookId/progress', (req, res) => {
  const { bookId } = req.params;
  const book = db.books.find(b => b.id === bookId);
  if (!book) return res.status(404).json({ error: 'Book not found' });

  const { chapterIndex = 0, chunkIndex = 0, timeOffset = 0, profileId } = req.body || {};
  const stateKey = (profileId && profileId !== 'all' && db.profiles.some(p => p.id === profileId))
    ? profileId
    : (db.profiles[0]?.id || 'main');
  const pState = ensureProfileState(db, stateKey);

  let chunksBefore = 0;
  for (let i = 0; i < chapterIndex && i < book.chaptersMeta.length; i++) {
    chunksBefore += book.chaptersMeta[i].chunkCount || 0;
  }
  const overallChunk = chunksBefore + chunkIndex;
  const percent = book.totalChunks > 0 ? Math.min(100, Math.round((overallChunk / book.totalChunks) * 100)) : 0;

  const prev = pState.progress[bookId] || {};
  const isFinished = req.body?.finished !== undefined
    ? Boolean(req.body.finished)
    : Boolean(prev.finished);

  pState.progress[bookId] = {
    chapterIndex,
    chunkIndex,
    timeOffset,
    percent: isFinished ? 100 : percent,
    finished: isFinished,
    ...(isFinished ? { finishedAt: prev.finishedAt || new Date().toISOString() } : {}),
    lastPlayedAt: new Date().toISOString()
  };
  pState.lastBookId = bookId;
  saveDb();

  res.json({ ok: true, progress: pState.progress[bookId] });
});

app.post('/api/books/:bookId/finished', (req, res) => {
  const { bookId } = req.params;
  const book = db.books.find(b => b.id === bookId);
  if (!book) return res.status(404).json({ error: 'Book not found' });

  const { finished = true, profileId } = req.body || {};
  const stateKey = (profileId && profileId !== 'all' && db.profiles.some(p => p.id === profileId))
    ? profileId
    : (db.profiles[0]?.id || 'main');
  const pState = ensureProfileState(db, stateKey);
  const prev = pState.progress[bookId] || { chapterIndex: 0, chunkIndex: 0, timeOffset: 0, percent: 0 };

  if (finished) {
    pState.progress[bookId] = {
      ...prev,
      percent: 100,
      finished: true,
      finishedAt: new Date().toISOString(),
      lastPlayedAt: prev.lastPlayedAt || new Date().toISOString()
    };
  } else {
    let chunksBefore = 0;
    const chIdx = prev.chapterIndex || 0;
    const ckIdx = prev.chunkIndex || 0;
    for (let i = 0; i < chIdx && i < book.chaptersMeta.length; i++) {
      chunksBefore += book.chaptersMeta[i].chunkCount || 0;
    }
    const rawPct = book.totalChunks > 0 ? Math.min(99, Math.round(((chunksBefore + ckIdx) / book.totalChunks) * 100)) : 0;
    pState.progress[bookId] = {
      chapterIndex: chIdx,
      chunkIndex: ckIdx,
      timeOffset: prev.timeOffset || 0,
      percent: rawPct,
      finished: false,
      lastPlayedAt: prev.lastPlayedAt || new Date().toISOString()
    };
  }

  saveDb();
  res.json({ ok: true, progress: pState.progress[bookId] });
});

app.post('/api/books/:bookId/bookmarks', (req, res) => {
  const { bookId } = req.params;
  const { chapterIndex = 0, chunkIndex = 0, chapterTitle = '', snippet = '', note = '', profileId } = req.body || {};
  const stateKey = (profileId && profileId !== 'all' && db.profiles.some(p => p.id === profileId))
    ? profileId
    : (db.profiles[0]?.id || 'main');
  const pState = ensureProfileState(db, stateKey);
  if (!pState.bookmarks[bookId]) pState.bookmarks[bookId] = [];

  const bookmark = {
    id: `bm-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    chapterIndex,
    chunkIndex,
    chapterTitle,
    snippet: String(snippet).slice(0, 140),
    note: String(note).slice(0, 300),
    createdAt: new Date().toISOString()
  };
  pState.bookmarks[bookId].unshift(bookmark);
  saveDb();
  res.json({ ok: true, bookmark, bookmarks: pState.bookmarks[bookId] });
});

app.delete('/api/books/:bookId/bookmarks/:bookmarkId', (req, res) => {
  const { bookId, bookmarkId } = req.params;
  const profileId = req.query.profileId;
  const stateKey = (profileId && profileId !== 'all' && db.profiles.some(p => p.id === profileId))
    ? profileId
    : (db.profiles[0]?.id || 'main');
  const pState = ensureProfileState(db, stateKey);
  if (pState.bookmarks[bookId]) {
    pState.bookmarks[bookId] = pState.bookmarks[bookId].filter(b => b.id !== bookmarkId);
    saveDb();
  }
  res.json({ ok: true, bookmarks: pState.bookmarks[bookId] || [] });
});

// Upload & Delete Books
app.post('/api/books/upload', upload.single('ebook'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }
  const origName = req.file.originalname || 'book.epub';
  const ext = path.extname(origName).toLowerCase();
  const tempWithExt = `${req.file.path}${ext}`;

  try {
    fs.renameSync(req.file.path, tempWithExt);
    const bookId = `book-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const parsed = await parseBookFile(tempWithExt, COVERS_DIR, bookId);

    const contentPath = path.join(BOOKS_CONTENT_DIR, `${bookId}.json`);
    fs.writeFileSync(contentPath, JSON.stringify({ id: bookId, totalPages: parsed.totalPages, chapters: parsed.chapters }, null, 2));

    const targetProfile = req.body?.profileId;
    const assignProfiles = (targetProfile && targetProfile !== 'all' && db.profiles.some(p => p.id === targetProfile))
      ? [targetProfile]
      : [db.profiles[0]?.id || 'main'];

    const bookMeta = {
      id: bookId,
      sourceHash: null,
      profileIds: assignProfiles,
      title: parsed.title,
      author: parsed.author,
      description: parsed.description,
      coverUrl: parsed.coverUrl,
      format: parsed.format,
      chapterCount: parsed.chapterCount,
      totalPages: parsed.totalPages,
      totalChunks: parsed.totalChunks,
      estimatedMinutes: parsed.estimatedMinutes,
      chaptersMeta: parsed.chapters.map(ch => ({
        index: ch.index,
        title: ch.title,
        chunkCount: ch.chunks.length,
        startPage: ch.startPage,
        endPage: ch.endPage,
        pageCount: ch.pageCount,
        estimatedMinutes: ch.estimatedMinutes
      })),
      addedAt: new Date().toISOString(),
      source: 'upload'
    };

    db.books.unshift(bookMeta);
    saveDb();
    enqueueBooksForAudio([bookMeta.id]);

    res.json({ ok: true, book: bookMeta, autoQueued: Boolean(db.settings.autoPregenOnImport && (db.settings.engine || 'edge') === 'edge') });
  } catch (err) {
    res.status(400).json({ error: err.message });
  } finally {
    try { fs.unlinkSync(tempWithExt); } catch { /* ignore */ }
    try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
  }
});

app.delete('/api/books/:bookId', (req, res) => {
  const { bookId } = req.params;
  db.books = db.books.filter(b => b.id !== bookId);
  for (const pid of Object.keys(db.profileState || {})) {
    delete db.profileState[pid].progress?.[bookId];
    delete db.profileState[pid].bookmarks?.[bookId];
    if (db.profileState[pid].lastBookId === bookId) db.profileState[pid].lastBookId = null;
  }

  try { fs.unlinkSync(path.join(BOOKS_CONTENT_DIR, `${bookId}.json`)); } catch { /* ignore */ }
  clearAudioCache(AUDIO_CACHE_DIR, bookId);
  saveDb();

  res.json({ ok: true });
});

// Calibre Library Sync (supports forceReindex: true to refresh chapter/page data)
app.post('/api/calibre/sync', async (req, res) => {
  try {
    const targetDir = (req.body?.calibreDir || db.settings.calibreDir || DEFAULT_CALIBRE_DIR).trim();
    if (req.body?.calibreDir && req.body.calibreDir.trim() !== db.settings.calibreDir) {
      db.settings.calibreDir = req.body.calibreDir.trim();
      saveDb();
    }
    const forceReindex = Boolean(req.body?.forceReindex);
    const targetProfile = req.body?.profileId;
    const defaultProfileId = (targetProfile && targetProfile !== 'all' && db.profiles.some(p => p.id === targetProfile))
      ? targetProfile
      : (db.profiles[0]?.id || 'main');
    const result = await syncCalibreDirectory(targetDir, {
      booksContentDir: BOOKS_CONTENT_DIR,
      coversDir: COVERS_DIR,
      existingBooks: db.books,
      forceReindex
    });

    if (result.books.length > 0) {
      const byId = new Map(db.books.map(b => [b.id, b]));
      for (const b of result.books) {
        const existing = byId.get(b.id);
        b.profileIds = Array.isArray(existing?.profileIds) ? existing.profileIds : [defaultProfileId];
        byId.set(b.id, b);
      }
      db.books = [...byId.values()].sort((a, b) => a.title.localeCompare(b.title));
      saveDb();
    }

    res.json({
      ok: true,
      calibreDir: targetDir,
      added: result.added,
      updated: result.updated,
      skipped: result.skipped,
      errors: result.errors,
      totalBooks: db.books.length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Direct Cloud Sync: Google Drive Folder
app.post('/api/cloud/sync-gdrive', async (req, res) => {
  try {
    const folderUrl = (req.body?.folderUrl || db.settings.googleDriveUrl || '').trim();
    if (!folderUrl) {
      return res.status(400).json({ error: 'Enter a Google Drive folder URL first.' });
    }
    if (req.body?.folderUrl && req.body.folderUrl.trim() !== db.settings.googleDriveUrl) {
      db.settings.googleDriveUrl = req.body.folderUrl.trim();
      saveDb();
    }

    const targetProfile = req.body?.profileId;
    const defaultProfileId = (targetProfile && targetProfile !== 'all' && db.profiles.some(p => p.id === targetProfile))
      ? targetProfile
      : (db.profiles[0]?.id || 'main');

    const result = await syncGoogleDriveFolder({
      folderUrl,
      apiKey: getEffectiveApiKey(),
      booksContentDir: BOOKS_CONTENT_DIR,
      coversDir: COVERS_DIR,
      tempDir: UPLOADS_DIR,
      existingBooks: db.books,
      defaultProfileId
    });

    if (result.books.length > 0) {
      db.books.push(...result.books);
      db.books.sort((a, b) => a.title.localeCompare(b.title));
      saveDb();
      enqueueBooksForAudio(result.books.map(b => b.id));
    }

    res.json({
      ok: true,
      found: result.found,
      added: result.added,
      skipped: result.skipped,
      errors: result.errors,
      totalBooks: db.books.length
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Background auto-sync scheduler (checks Google Drive & local/iCloud folder every 10 min if enabled)
async function runScheduledCloudSync() {
  if (!db.settings.cloudAutoSync) return;
  const primaryProfile = db.profiles[0]?.id || 'main';
  try {
    if (db.settings.googleDriveUrl) {
      const r = await syncGoogleDriveFolder({
        folderUrl: db.settings.googleDriveUrl,
        apiKey: getEffectiveApiKey(),
        booksContentDir: BOOKS_CONTENT_DIR,
        coversDir: COVERS_DIR,
        tempDir: UPLOADS_DIR,
        existingBooks: db.books,
        defaultProfileId: primaryProfile
      });
      if (r.books.length > 0) {
        db.books.push(...r.books);
        db.books.sort((a, b) => a.title.localeCompare(b.title));
        saveDb();
        console.log(`☁️ Auto-synced ${r.added} new book(s) from Google Drive.`);
      }
    }
    if (db.settings.calibreDir && fs.existsSync(db.settings.calibreDir)) {
      const r = await syncCalibreDirectory(db.settings.calibreDir, {
        booksContentDir: BOOKS_CONTENT_DIR,
        coversDir: COVERS_DIR,
        existingBooks: db.books
      });
      if (r.books.length > 0) {
        for (const b of r.books) b.profileIds = [primaryProfile];
        db.books.push(...r.books);
        db.books.sort((a, b) => a.title.localeCompare(b.title));
        saveDb();
        console.log(`📁 Auto-synced ${r.added} new book(s) from local/iCloud folder.`);
      }
    }
  } catch (err) {
    console.warn('⚠️ Scheduled cloud sync warning:', err.message);
  }
}
setInterval(runScheduledCloudSync, 10 * 60 * 1000);

// Deduplicate books by normalized title + author (merges profileIds, preserves progress & covers)
app.post('/api/books/deduplicate', (req, res) => {
  const normKey = (t, a) => `${String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '')}||${String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  const byKey = new Map();
  const removedIds = [];

  // Prefer keeping books that already have progress, cover art, or were added earlier
  const hasAnyProgress = (bookId) => Object.values(db.profileState || {}).some(ps => ps.progress?.[bookId]);

  for (const book of db.books) {
    const key = normKey(book.title, book.author);
    if (!byKey.has(key)) {
      byKey.set(key, book);
    } else {
      const existing = byKey.get(key);
      const existingScore = (hasAnyProgress(existing.id) ? 4 : 0) + (existing.coverUrl ? 2 : 0) + (existing.source === 'calibre' ? 1 : 0);
      const newScore = (hasAnyProgress(book.id) ? 4 : 0) + (book.coverUrl ? 2 : 0) + (book.source === 'calibre' ? 1 : 0);

      const keep = newScore > existingScore ? book : existing;
      const drop = newScore > existingScore ? existing : book;

      // Merge profileIds so no profile loses access
      keep.profileIds = [...new Set([...(keep.profileIds || []), ...(drop.profileIds || [])])];
      byKey.set(key, keep);
      removedIds.push(drop.id);
    }
  }

  for (const dropId of removedIds) {
    try { fs.unlinkSync(path.join(BOOKS_CONTENT_DIR, `${dropId}.json`)); } catch { /* ignore */ }
    clearAudioCache(AUDIO_CACHE_DIR, dropId);
    for (const pid of Object.keys(db.profileState || {})) {
      delete db.profileState[pid].progress?.[dropId];
      delete db.profileState[pid].bookmarks?.[dropId];
      if (db.profileState[pid].lastBookId === dropId) db.profileState[pid].lastBookId = null;
    }
  }

  db.books = [...byKey.values()].sort((a, b) => a.title.localeCompare(b.title));
  saveDb();

  res.json({ ok: true, removed: removedIds.length, totalBooks: db.books.length });
});

// Per-Book Narrator Voice Override
app.post('/api/books/:bookId/voice', (req, res) => {
  const book = db.books.find(b => b.id === req.params.bookId);
  if (!book) return res.status(404).json({ error: 'Book not found' });
  const { engine, voice } = req.body || {};
  if (!engine || engine === 'default') {
    delete book.voiceOverride;
  } else if (['edge', 'kokoro', 'gemini'].includes(engine) && voice) {
    book.voiceOverride = { engine, voice: String(voice).trim() };
  }
  saveDb();
  res.json({ ok: true, voiceOverride: book.voiceOverride || null });
});

// Highlights & Study Notes (per-profile!)
app.post('/api/books/:bookId/notes', (req, res) => {
  const { bookId } = req.params;
  const { chapterIndex = 0, chunkIndex = 0, chapterTitle = '', page = 1, snippet = '', note = '', profileId } = req.body || {};
  const stateKey = (profileId && profileId !== 'all' && db.profiles.some(p => p.id === profileId))
    ? profileId
    : (db.profiles[0]?.id || 'main');
  const pState = ensureProfileState(db, stateKey);
  if (!pState.notes) pState.notes = {};
  if (!pState.notes[bookId]) pState.notes[bookId] = [];

  const entry = {
    id: `note-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    chapterIndex,
    chunkIndex,
    chapterTitle,
    page,
    snippet: String(snippet).slice(0, 350),
    note: String(note).slice(0, 1000),
    createdAt: new Date().toISOString()
  };
  pState.notes[bookId].unshift(entry);
  saveDb();
  res.json({ ok: true, entry, notes: pState.notes[bookId] });
});

app.delete('/api/books/:bookId/notes/:noteId', (req, res) => {
  const { bookId, noteId } = req.params;
  const profileId = req.query.profileId;
  const stateKey = (profileId && profileId !== 'all' && db.profiles.some(p => p.id === profileId))
    ? profileId
    : (db.profiles[0]?.id || 'main');
  const pState = ensureProfileState(db, stateKey);
  if (pState.notes?.[bookId]) {
    pState.notes[bookId] = pState.notes[bookId].filter(n => n.id !== noteId);
    saveDb();
  }
  res.json({ ok: true, notes: pState.notes?.[bookId] || [] });
});

app.get('/api/books/:bookId/notes/export', (req, res) => {
  const { bookId } = req.params;
  const book = db.books.find(b => b.id === bookId);
  if (!book) return res.status(404).send('Book not found');
  const profileId = req.query.profileId;
  const stateKey = (profileId && profileId !== 'all' && db.profiles.some(p => p.id === profileId))
    ? profileId
    : (db.profiles[0]?.id || 'main');
  const pState = ensureProfileState(db, stateKey);
  const notes = (pState.notes?.[bookId] || []).slice().reverse();

  const lines = [
    `# ${book.title}`,
    `**Author:** ${book.author}`,
    `**Exported:** ${new Date().toISOString().slice(0, 10)}`,
    '',
    '---',
    ''
  ];
  if (notes.length === 0) {
    lines.push('_No highlights or notes saved yet._');
  } else {
    for (const n of notes) {
      lines.push(`### ${n.chapterTitle} (Page ${n.page || 1})`);
      lines.push(`> ${n.snippet}`);
      if (n.note) lines.push(`\n**Note:** ${n.note}`);
      lines.push('');
    }
  }
  const safeName = book.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 50);
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}_Notes.md"`);
  res.send(lines.join('\n'));
});

// Export Cached Book as a Single Downloadable MP3 Audiobook (via ffmpeg)
app.get('/api/books/:bookId/export-audiobook', (req, res) => {
  const { bookId } = req.params;
  const book = db.books.find(b => b.id === bookId);
  const content = getBookContent(bookId);
  if (!book || !content) return res.status(404).json({ error: 'Book not found' });

  const v = getEffectiveVoiceForBook(bookId);
  const safeBookId = String(bookId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const bookCacheDir = path.join(AUDIO_CACHE_DIR, safeBookId);
  const files = [];

  for (const ch of content.chapters || []) {
    for (const rawCh of ch.chunks || []) {
      const text = typeof rawCh === 'string' ? rawCh : rawCh?.text;
      if (!text) continue;
      const spoken = applyPronunciations(text);
      let hash;
      if (v.engine === 'edge') {
        hash = crypto.createHash('sha256').update(`edge||${v.edgeVoice}||${spoken}`).digest('hex').slice(0, 24);
      } else if (v.engine === 'kokoro') {
        hash = crypto.createHash('sha256').update(`kokoro||${v.kokoroVoice}||${spoken}`).digest('hex').slice(0, 24);
      } else {
        hash = crypto.createHash('sha256').update(`${v.model}||${v.voice}||${v.style}||${spoken}`).digest('hex').slice(0, 24);
      }
      const mp3 = path.join(bookCacheDir, `${hash}.mp3`);
      const wav = path.join(bookCacheDir, `${hash}.wav`);
      if (fs.existsSync(mp3)) files.push(mp3);
      else if (fs.existsSync(wav)) files.push(wav);
    }
  }

  if (files.length === 0) {
    return res.status(400).json({ error: 'No cached audio found for this book yet. Run "Pre-generate Entire Book" first.' });
  }

  const listPath = path.join(UPLOADS_DIR, `concat-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.txt`);
  const listContent = files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n');
  fs.writeFileSync(listPath, listContent, 'utf8');

  const safeTitle = book.title.replace(/[^a-zA-Z0-9 _-]+/g, '').trim().slice(0, 60) || 'Audiobook';
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.mp3"`);

  const ff = spawn('ffmpeg', [
    '-loglevel', 'error',
    '-f', 'concat', '-safe', '0', '-i', listPath,
    '-c:a', 'libmp3lame', '-b:a', '96k', '-f', 'mp3', 'pipe:1'
  ]);

  ff.stdout.pipe(res);
  ff.on('error', () => {
    if (!res.headersSent) res.status(500).json({ error: 'ffmpeg is not available on this server.' });
  });
  ff.on('close', () => {
    try { fs.unlinkSync(listPath); } catch { /* ignore */ }
  });
});

// Library-wide background pre-generation controls
app.post('/api/library/pregenerate', (req, res) => {
  const engine = db.settings.engine || 'edge';
  if (engine === 'gemini' && !getEffectiveApiKey()) {
    return res.status(400).json({ error: 'Add a Gemini API key or switch to Free Edge Neural TTS first.' });
  }
  const cacheStats = getCacheStats(AUDIO_CACHE_DIR);
  const needsAudio = db.books
    .filter(b => (cacheStats.byBook[b.id] || 0) < (b.totalChunks || 1))
    .map(b => b.id);
  const queued = enqueueBooksForAudio(needsAudio, true);
  res.json({ ok: true, queued, status: getAudioQueueStatus() });
});

app.post('/api/library/pregenerate/stop', (req, res) => {
  audioQueueState.cancelRequested = true;
  audioQueueState.queue = [];
  for (const job of pregenJobs.values()) {
    if (job.status === 'running') job.cancelled = true;
  }
  persistPendingAudioQueue();
  res.json({ ok: true, status: getAudioQueueStatus() });
});

app.get('/api/library/pregenerate/status', (req, res) => {
  res.json(getAudioQueueStatus());
});

// Audio Cache Management
app.post('/api/cache/clear', (req, res) => {
  const bookId = req.body?.bookId || null;
  clearAudioCache(AUDIO_CACHE_DIR, bookId);
  res.json({ ok: true, cacheStats: getCacheStats(AUDIO_CACHE_DIR) });
});

// --- Cross-Platform Cloud Sync (Firebase Firestore Export & Timestamp-Aware Merge) ---
function normBookSyncKey(title, author) {
  const t = String(title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const a = String(author || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return `${t}||${a}`;
}

function buildCloudSyncPayload() {
  const bookById = new Map(db.books.map(b => [b.id, b]));
  const bookProfiles = {};
  for (const b of db.books) {
    const key = normBookSyncKey(b.title, b.author);
    if (key !== '||' && Array.isArray(b.profileIds)) {
      bookProfiles[key] = [...b.profileIds];
    }
  }

  const profileState = {};
  for (const [pid, ps] of Object.entries(db.profileState || {})) {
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

  // Strictly non-secret settings (NEVER sync apiKey or local OS calibreDir!)
  const settings = {
    engine: db.settings.engine || 'edge',
    edgeVoice: db.settings.edgeVoice || 'en-US-AndrewMultilingualNeural',
    kokoroVoice: db.settings.kokoroVoice || 'am_michael',
    voice: db.settings.voice || 'Charon',
    playbackRate: db.settings.playbackRate || 1.0,
    autoScroll: db.settings.autoScroll !== false,
    googleDriveUrl: db.settings.googleDriveUrl || '',
    pronunciations: Array.isArray(db.settings.pronunciations) ? db.settings.pronunciations.slice(0, 100) : []
  };

  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    deviceName: os.hostname().slice(0, 80),
    profiles: (db.profiles || []).slice(0, 25),
    profileState,
    bookProfiles,
    settings
  };
}

app.get('/api/cloud-sync/export', (req, res) => {
  res.json(buildCloudSyncPayload());
});

app.post('/api/cloud-sync/merge', (req, res) => {
  const remote = req.body;
  if (!remote || typeof remote !== 'object') {
    return res.status(400).json({ error: 'Invalid cloud sync payload.' });
  }

  let changed = false;
  const bookByKey = new Map();
  for (const b of db.books) {
    bookByKey.set(normBookSyncKey(b.title, b.author), b);
  }

  // 1. Merge profiles (union by id)
  if (Array.isArray(remote.profiles)) {
    const existingIds = new Set(db.profiles.map(p => p.id));
    for (const rp of remote.profiles) {
      if (rp?.id && rp?.name && !existingIds.has(rp.id) && db.profiles.length < 25) {
        db.profiles.push({
          id: String(rp.id).slice(0, 40),
          name: String(rp.name).slice(0, 40),
          avatar: String(rp.avatar || '🎧').slice(0, 8),
          color: String(rp.color || '#f59e0b').slice(0, 16),
          createdAt: rp.createdAt || new Date().toISOString()
        });
        existingIds.add(rp.id);
        changed = true;
      }
    }
  }

  // 2. Merge book profile assignments
  if (remote.bookProfiles && typeof remote.bookProfiles === 'object') {
    for (const [bKey, pIds] of Object.entries(remote.bookProfiles)) {
      const localBook = bookByKey.get(bKey);
      if (localBook && Array.isArray(pIds) && pIds.length > 0) {
        const merged = [...new Set([...(localBook.profileIds || []), ...pIds])];
        if (merged.length !== (localBook.profileIds || []).length) {
          localBook.profileIds = merged;
          changed = true;
        }
      }
    }
  }

  // 3. Merge per-profile progress, bookmarks, notes & lastBook
  if (remote.profileState && typeof remote.profileState === 'object') {
    for (const [pid, rState] of Object.entries(remote.profileState)) {
      if (!rState || typeof rState !== 'object') continue;
      const lState = ensureProfileState(db, pid);

      // Progress: newest timestamp wins per book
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
            timeOffset: Number(rProg.timeOffset) || 0,
            percent: Number(rProg.percent) || 0,
            finished: Boolean(rProg.finished),
            ...(rProg.finishedAt ? { finishedAt: rProg.finishedAt } : {}),
            lastPlayedAt: rProg.lastPlayedAt || new Date().toISOString()
          };
          changed = true;
        }
      }

      // Bookmarks: union by id
      for (const [bKey, rBms] of Object.entries(rState.bookmarks || {})) {
        const localBook = bookByKey.get(bKey);
        if (!localBook || !Array.isArray(rBms)) continue;
        if (!lState.bookmarks[localBook.id]) lState.bookmarks[localBook.id] = [];
        const existing = new Set(lState.bookmarks[localBook.id].map(x => x.id));
        for (const bm of rBms) {
          if (bm?.id && !existing.has(bm.id)) {
            lState.bookmarks[localBook.id].push(bm);
            existing.add(bm.id);
            changed = true;
          }
        }
      }

      // Notes: union by id
      if (!lState.notes) lState.notes = {};
      for (const [bKey, rNotes] of Object.entries(rState.notes || {})) {
        const localBook = bookByKey.get(bKey);
        if (!localBook || !Array.isArray(rNotes)) continue;
        if (!lState.notes[localBook.id]) lState.notes[localBook.id] = [];
        const existing = new Set(lState.notes[localBook.id].map(x => x.id));
        for (const nt of rNotes) {
          if (nt?.id && !existing.has(nt.id)) {
            lState.notes[localBook.id].push(nt);
            existing.add(nt.id);
            changed = true;
          }
        }
      }

      // Last book played
      if (rState.lastBookKey) {
        const lastLocal = bookByKey.get(rState.lastBookKey);
        if (lastLocal) {
          const rLastProg = rState.progress?.[rState.lastBookKey];
          const curLastProg = lState.lastBookId ? lState.progress?.[lState.lastBookId] : null;
          const rT = Date.parse(rLastProg?.lastPlayedAt || 0) || 0;
          const lT = Date.parse(curLastProg?.lastPlayedAt || 0) || 0;
          if (!lState.lastBookId || rT > lT) {
            lState.lastBookId = lastLocal.id;
            changed = true;
          }
        }
      }
    }
  }

  // 4. Merge non-secret settings (Google Drive URL, pronunciations, playbackRate)
  if (remote.settings && typeof remote.settings === 'object') {
    if (remote.settings.googleDriveUrl && !db.settings.googleDriveUrl) {
      db.settings.googleDriveUrl = String(remote.settings.googleDriveUrl).trim();
      changed = true;
    }
    if (Array.isArray(remote.settings.pronunciations)) {
      const localProns = Array.isArray(db.settings.pronunciations) ? db.settings.pronunciations : [];
      const seen = new Set(localProns.map(p => `${p.find}||${p.replace}`.toLowerCase()));
      for (const rp of remote.settings.pronunciations) {
        if (rp?.find && rp?.replace) {
          const k = `${rp.find}||${rp.replace}`.toLowerCase();
          if (!seen.has(k)) {
            localProns.push({ find: String(rp.find), replace: String(rp.replace) });
            seen.add(k);
            changed = true;
          }
        }
      }
      db.settings.pronunciations = localProns;
    }
  }

  if (changed) saveDb();
  res.json({ ok: true, changed, merged: buildCloudSyncPayload() });
});

// Fleet Standard Backup / Restore / Reset
app.get('/api/export-backup', (req, res) => {
  const dateStr = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="audiobook-reader_backup_${dateStr}.json"`);
  res.send(JSON.stringify(db, null, 2));
});

app.post('/api/import-backup', (req, res) => {
  const data = req.body;
  if (!data || typeof data !== 'object' || !Array.isArray(data.books)) {
    return res.status(400).json({ error: 'Invalid backup JSON format (missing books array).' });
  }
  const seed = getInitialSeedState();
  db = {
    ...seed,
    ...data,
    settings: { ...seed.settings, ...(data.settings || {}) }
  };
  saveDb();
  res.json({ ok: true, bookCount: db.books.length });
});

app.post('/api/reset', (req, res) => {
  const profileId = req.body?.profileId;
  if (profileId && profileId !== 'all' && db.profileState[profileId]) {
    db.profileState[profileId] = { progress: {}, bookmarks: {}, lastBookId: null };
  } else {
    for (const p of db.profiles) {
      db.profileState[p.id] = { progress: {}, bookmarks: {}, lastBookId: null };
    }
  }
  saveDb();
  res.json({ ok: true });
});

// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

async function startServer(options = {}) {
  const listenPort = options.port !== undefined ? options.port : PORT;
  const listenHost = options.host || '0.0.0.0';

  if (db.books.length === 0 && fs.existsSync(db.settings.calibreDir)) {
    console.log(`📚 First launch: syncing Calibre library from ${db.settings.calibreDir}...`);
    const result = await syncCalibreDirectory(db.settings.calibreDir, {
      booksContentDir: BOOKS_CONTENT_DIR,
      coversDir: COVERS_DIR,
      existingBooks: db.books
    });
    if (result.books.length > 0) {
      db.books.push(...result.books);
      db.books.sort((a, b) => a.title.localeCompare(b.title));
      saveDb();
      console.log(`✅ Imported ${result.added} books from Calibre!`);
    }
  }

  return new Promise((resolve, reject) => {
    const server = app.listen(listenPort, listenHost, () => {
      const actualPort = server.address().port;
      const net = getNetworkInfo(actualPort);
      console.log('\n============================================================');
      console.log('   🎧 AudioRead — Remote AI Audiobook Hub');
      console.log('============================================================');
      console.log(`   Local Access:        ${net.localUrl}`);
      if (net.lanUrl) {
        console.log(`   Home Wi-Fi LAN:      ${net.lanUrl}`);
      }
      if (net.tailscaleUrl) {
        console.log(`   Tailscale Remote:    ${net.tailscaleUrl} (${net.hostUrl})`);
      }
      console.log(`   Active Engine:       ${db.settings.engine} (${db.settings.engine === 'edge' ? db.settings.edgeVoice : db.settings.voice})`);
      console.log(`   Library Loaded:      ${db.books.length} books`);
      console.log('============================================================\n');
      if (Array.isArray(db.pendingAudioQueue) && db.pendingAudioQueue.length > 0) {
        const resumeIds = [...db.pendingAudioQueue];
        console.log(`🔄 Auto-resuming ${resumeIds.length} interrupted book audio job(s) in 3s...`);
        setTimeout(() => enqueueBooksForAudio(resumeIds, true), 3000);
      }
      resolve({ server, port: actualPort, url: `http://127.0.0.1:${actualPort}` });
    });
    server.on('error', reject);
  });
}

if (require.main === module) {
  startServer();
}

module.exports = { app, startServer };
