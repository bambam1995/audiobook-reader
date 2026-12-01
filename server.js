const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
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
      engine: 'edge', // 'edge' (Free Forever $0) or 'gemini' (Google Gemini 3.8 TTS)
      edgeVoice: 'en-US-AndrewMultilingualNeural',
      apiKey: process.env.GEMINI_API_KEY || '',
      model: 'gemini-3.8-flash-tts',
      voice: 'Charon',
      style: STYLE_PRESETS[0].style,
      playbackRate: 1.0,
      autoScroll: true,
      calibreDir: DEFAULT_CALIBRE_DIR,
      googleDriveUrl: '',
      cloudAutoSync: false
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

function checkChunkCached(bookId, text, opts) {
  const engine = opts.engine || db.settings.engine || 'edge';
  if (engine === 'edge') {
    return isEdgeChunkCached(AUDIO_CACHE_DIR, bookId, {
      text,
      voice: opts.edgeVoice || opts.voice || db.settings.edgeVoice
    });
  }
  return isChunkCached(AUDIO_CACHE_DIR, bookId, {
    text,
    voice: opts.voice || db.settings.voice,
    model: opts.model || db.settings.model,
    style: opts.style !== undefined ? opts.style : db.settings.style
  });
}

async function generateAudioForEngine({ bookId, text, engine, voice, edgeVoice, model, style, apiKey }) {
  const activeEngine = engine || db.settings.engine || 'edge';
  if (activeEngine === 'edge') {
    return getOrGenerateEdgeAudio({
      text,
      voice: edgeVoice || voice || db.settings.edgeVoice || 'en-US-AndrewMultilingualNeural',
      bookId,
      cacheDir: AUDIO_CACHE_DIR
    });
  }
  const res = await getOrGenerateAudio({
    apiKey: apiKey !== undefined ? apiKey : getEffectiveApiKey(),
    text,
    voice: voice || db.settings.voice || 'Charon',
    model: model || db.settings.model || 'gemini-3.8-flash-tts',
    style: style !== undefined ? style : (db.settings.style || STYLE_PRESETS[0].style),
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
    lastBookId: pState.lastBookId || null,
    settings: {
      ...db.settings,
      apiKey: undefined,
      hasApiKey: Boolean(apiKey),
      maskedApiKey: maskedKey,
      envKeyActive: Boolean(process.env.GEMINI_API_KEY && !db.settings.apiKey)
    },
    edgeVoices: CURATED_EDGE_VOICES,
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
  if (body.engine === 'edge' || body.engine === 'gemini') {
    db.settings.engine = body.engine;
  }
  if (typeof body.edgeVoice === 'string' && body.edgeVoice.trim()) {
    db.settings.edgeVoice = body.edgeVoice.trim();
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
      voice: req.body?.voice || db.settings.voice,
      model: req.body?.model || db.settings.model,
      style: req.body?.style ?? db.settings.style,
      apiKey: req.body?.apiKey ? req.body.apiKey.trim() : getEffectiveApiKey()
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
      voice: req.query.voice || db.settings.voice,
      model: req.query.model || db.settings.model,
      style: req.query.style !== undefined ? req.query.style : db.settings.style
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

  const jobId = `bookjob-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const job = {
    id: jobId,
    scope: 'book',
    bookId,
    chapterCount: content.chapters.length,
    currentChapter: 1,
    currentChapterTitle: content.chapters[0]?.title || '',
    total: tasks.length,
    completed: 0,
    cachedHits: 0,
    failedCount: 0,
    status: 'running',
    error: null,
    cancelled: false
  };
  pregenJobs.set(jobId, job);

  const edgeVoice = req.body?.edgeVoice || db.settings.edgeVoice;
  const voice = req.body?.voice || db.settings.voice;
  const model = req.body?.model || db.settings.model;
  const style = req.body?.style !== undefined ? req.body.style : db.settings.style;
  const concurrency = engine === 'edge' ? 3 : 1;

  (async () => {
    let cursor = 0;
    const worker = async () => {
      while (cursor < tasks.length) {
        if (job.cancelled) return;
        const idx = cursor++;
        const item = tasks[idx];
        job.currentChapter = item.chIdx + 1;
        job.currentChapterTitle = item.chapterTitle || `Chapter ${item.chIdx + 1}`;

        let attempt = 0;
        let ok = false;
        while (attempt < 2 && !ok && !job.cancelled) {
          attempt++;
          try {
            const r = await generateAudioForEngine({
              bookId,
              text: item.text,
              engine,
              edgeVoice,
              voice,
              model,
              style
            });
            if (r.cached) job.cachedHits++;
            ok = true;
          } catch (err) {
            if (attempt >= 2) {
              job.failedCount++;
              console.warn(`Pre-gen warning (${bookId} ch${item.chIdx}#${item.ckIdx}):`, err.message);
            } else {
              await new Promise(r => setTimeout(r, 800));
            }
          }
        }
        job.completed++;
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      job.status = job.cancelled ? 'cancelled' : 'done';
    } catch (err) {
      job.status = 'error';
      job.error = err.message;
    }
  })();

  res.json({ jobId, total: job.total });
});

app.get('/api/books/:bookId/pregenerate/active', (req, res) => {
  const { bookId } = req.params;
  for (const job of pregenJobs.values()) {
    if (job.bookId === bookId && job.status === 'running') {
      return res.json({ active: true, job });
    }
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
  const job = pregenJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

app.post('/api/pregenerate/:jobId/cancel', (req, res) => {
  const job = pregenJobs.get(req.params.jobId);
  if (job) job.cancelled = true;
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

  pState.progress[bookId] = {
    chapterIndex,
    chunkIndex,
    timeOffset,
    percent,
    lastPlayedAt: new Date().toISOString()
  };
  pState.lastBookId = bookId;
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

    res.json({ ok: true, book: bookMeta });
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

// Audio Cache Management
app.post('/api/cache/clear', (req, res) => {
  const bookId = req.body?.bookId || null;
  clearAudioCache(AUDIO_CACHE_DIR, bookId);
  res.json({ ok: true, cacheStats: getCacheStats(AUDIO_CACHE_DIR) });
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
      resolve({ server, port: actualPort, url: `http://127.0.0.1:${actualPort}` });
    });
    server.on('error', reject);
  });
}

if (require.main === module) {
  startServer();
}

module.exports = { app, startServer };
