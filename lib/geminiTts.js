const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PREBUILT_VOICES = [
  { id: 'Charon', name: 'Charon', trait: 'Informative', category: 'Audiobook Favorite' },
  { id: 'Sulafat', name: 'Sulafat', trait: 'Warm', category: 'Audiobook Favorite' },
  { id: 'Gacrux', name: 'Gacrux', trait: 'Mature', category: 'Audiobook Favorite' },
  { id: 'Schedar', name: 'Schedar', trait: 'Even', category: 'Audiobook Favorite' },
  { id: 'Kore', name: 'Kore', trait: 'Firm', category: 'Audiobook Favorite' },
  { id: 'Sadaltager', name: 'Sadaltager', trait: 'Knowledgeable', category: 'Audiobook Favorite' },
  { id: 'Vindemiatrix', name: 'Vindemiatrix', trait: 'Gentle', category: 'Audiobook Favorite' },
  { id: 'Algieba', name: 'Algieba', trait: 'Smooth', category: 'Audiobook Favorite' },
  { id: 'Despina', name: 'Despina', trait: 'Smooth', category: 'Studio' },
  { id: 'Orus', name: 'Orus', trait: 'Firm', category: 'Studio' },
  { id: 'Iapetus', name: 'Iapetus', trait: 'Clear', category: 'Studio' },
  { id: 'Erinome', name: 'Erinome', trait: 'Clear', category: 'Studio' },
  { id: 'Algenib', name: 'Algenib', trait: 'Gravelly', category: 'Studio' },
  { id: 'Rasalgethi', name: 'Rasalgethi', trait: 'Informative', category: 'Studio' },
  { id: 'Enceladus', name: 'Enceladus', trait: 'Breathy', category: 'Studio' },
  { id: 'Achernar', name: 'Achernar', trait: 'Soft', category: 'Studio' },
  { id: 'Alnilam', name: 'Alnilam', trait: 'Firm', category: 'Studio' },
  { id: 'Achird', name: 'Achird', trait: 'Friendly', category: 'Studio' },
  { id: 'Callirrhoe', name: 'Callirrhoe', trait: 'Easy-going', category: 'Studio' },
  { id: 'Umbriel', name: 'Umbriel', trait: 'Easy-going', category: 'Studio' },
  { id: 'Aoede', name: 'Aoede', trait: 'Breezy', category: 'Studio' },
  { id: 'Zephyr', name: 'Zephyr', trait: 'Bright', category: 'Studio' },
  { id: 'Autonoe', name: 'Autonoe', trait: 'Bright', category: 'Studio' },
  { id: 'Puck', name: 'Puck', trait: 'Upbeat', category: 'Studio' },
  { id: 'Laomedeia', name: 'Laomedeia', trait: 'Upbeat', category: 'Studio' },
  { id: 'Leda', name: 'Leda', trait: 'Youthful', category: 'Studio' },
  { id: 'Fenrir', name: 'Fenrir', trait: 'Excitable', category: 'Studio' },
  { id: 'Pulcherrima', name: 'Pulcherrima', trait: 'Forward', category: 'Studio' },
  { id: 'Zubenelgenubi', name: 'Zubenelgenubi', trait: 'Casual', category: 'Studio' },
  { id: 'Sadachbia', name: 'Sadachbia', trait: 'Lively', category: 'Studio' }
];

const TTS_MODELS = [
  {
    id: 'gemini-3.8-flash-tts',
    name: 'Gemini 3.8 Flash TTS',
    description: 'Expressive studio-quality narration, rich pacing & tone control'
  },
  {
    id: 'gemini-3.8-flash-lite-tts',
    name: 'Gemini 3.8 Flash-Lite TTS',
    description: 'Faster, lower-cost high-volume audiobook generation'
  }
];

const STYLE_PRESETS = [
  { id: 'audiobook', label: 'Warm Audiobook Narrator', style: 'warm, clear, steady audiobook narrator with natural pacing and expressive phrasing' },
  { id: 'contemplative', label: 'Calm & Contemplative', style: 'calm, warm, contemplative and measured reading pace' },
  { id: 'storyteller', label: 'Engaging Storyteller', style: 'engaging, expressive storyteller with rich warmth and subtle dramatic pauses' },
  { id: 'lecture', label: 'Clear Study / Teaching', style: 'clear, articulate, knowledgeable teacher with steady instructional cadence' },
  { id: 'relaxed', label: 'Late-Night Relaxed', style: 'soft, soothing, unhurried bedtime reading voice' }
];

const inFlight = new Map();
let genaiModulePromise = null;

async function getGenAI() {
  if (!genaiModulePromise) {
    genaiModulePromise = import('@google/genai');
  }
  return genaiModulePromise;
}

function getChunkCacheHash({ text, voice, model, style }) {
  return crypto
    .createHash('sha256')
    .update(`${model || 'gemini-3.8-flash-tts'}||${voice || 'Charon'}||${style || ''}||${text}`)
    .digest('hex')
    .slice(0, 24);
}

function getChunkCachePath(cacheDir, bookId, hash) {
  const safeBookId = String(bookId || 'preview').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(cacheDir, safeBookId, `${hash}.wav`);
}

function isChunkCached(cacheDir, bookId, opts) {
  const hash = getChunkCacheHash(opts);
  const filePath = getChunkCachePath(cacheDir, bookId, hash);
  try {
    const stat = fs.statSync(filePath);
    return stat.size > 44;
  } catch {
    return false;
  }
}

async function synthesizeWithGemini({ apiKey, text, voice, model, style }) {
  if (!apiKey || !apiKey.trim()) {
    const err = new Error('Gemini API key is not configured. Open Settings (gear icon) and add your Gemini API key.');
    err.code = 'NO_API_KEY';
    throw err;
  }

  const chosenModel = TTS_MODELS.some(m => m.id === model) ? model : 'gemini-3.8-flash-tts';
  const chosenVoice = voice || 'Charon';
  const chosenStyle = (style || STYLE_PRESETS[0].style).trim();

  const { GoogleGenAI } = await getGenAI();
  const client = new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: { apiVersion: 'v1beta' }
  });

  const textPart = {
    type: 'text',
    text: text.trim()
  };

  if (chosenStyle) {
    textPart.annotations = [
      {
        type: 'speech_metadata',
        style: chosenStyle
      }
    ];
  }

  const interaction = await client.interactions.create({
    model: chosenModel,
    input: [
      {
        type: 'user_input',
        content: [textPart]
      }
    ],
    response_format: { type: 'audio' },
    generation_config: {
      speech_config: [{ voice: chosenVoice }]
    }
  });

  let base64Audio = interaction?.output_audio?.data || null;
  if (!base64Audio && Array.isArray(interaction?.steps)) {
    for (let i = interaction.steps.length - 1; i >= 0; i--) {
      const step = interaction.steps[i];
      if (step?.type === 'model_output' && Array.isArray(step.content)) {
        const audioBlock = step.content.find(c => c.type === 'audio' && c.data);
        if (audioBlock) {
          base64Audio = audioBlock.data;
          break;
        }
      }
    }
  }

  if (!base64Audio) {
    throw new Error('Gemini TTS returned no audio data for this passage.');
  }

  return Buffer.from(base64Audio, 'base64');
}

async function getOrGenerateAudio({ apiKey, text, voice, model, style, bookId, cacheDir }) {
  const hash = getChunkCacheHash({ text, voice, model, style });
  const filePath = getChunkCachePath(cacheDir, bookId, hash);

  try {
    const stat = fs.statSync(filePath);
    if (stat.size > 44) {
      return { filePath, hash, cached: true, size: stat.size };
    }
  } catch {
    // not cached yet
  }

  if (inFlight.has(filePath)) {
    return inFlight.get(filePath);
  }

  const workPromise = (async () => {
    try {
      const audioBuffer = await synthesizeWithGemini({ apiKey, text, voice, model, style });
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, audioBuffer);
      fs.renameSync(tmpPath, filePath);
      return { filePath, hash, cached: false, size: audioBuffer.length };
    } finally {
      inFlight.delete(filePath);
    }
  })();

  inFlight.set(filePath, workPromise);
  return workPromise;
}

async function listExtendedVoices(apiKey) {
  if (!apiKey || !apiKey.trim()) {
    return [];
  }
  const url = 'https://generativelanguage.googleapis.com/v1beta/voices?context=Audiobook&page_size=60';
  const res = await fetch(url, {
    headers: { 'x-goog-api-key': apiKey.trim() }
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Failed to fetch extended voices (${res.status}): ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  const voices = Array.isArray(data.voices) ? data.voices : [];
  return voices.map(v => ({
    id: v.id || v.name,
    name: v.display_name || v.displayName || v.id,
    trait: [v.accent, v.gender, v.pitch].filter(Boolean).join(' • ') || v.description || 'Extended Library',
    description: v.description || '',
    category: 'Extended Audiobook Library'
  }));
}

function getCacheStats(cacheDir) {
  let fileCount = 0;
  let totalBytes = 0;
  const byBook = {};
  const byBookBytes = {};

  if (!fs.existsSync(cacheDir)) {
    return { fileCount: 0, totalBytes: 0, totalMB: '0.00', byBook: {}, byBookBytes: {} };
  }

  const walk = (dir, bookKey) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, bookKey || entry.name);
      } else if (entry.name.endsWith('.wav') || entry.name.endsWith('.mp3')) {
        try {
          const size = fs.statSync(full).size;
          fileCount++;
          totalBytes += size;
          if (bookKey) {
            byBook[bookKey] = (byBook[bookKey] || 0) + 1;
            byBookBytes[bookKey] = (byBookBytes[bookKey] || 0) + size;
          }
        } catch {
          // ignore
        }
      }
    }
  };

  walk(cacheDir, null);
  return {
    fileCount,
    totalBytes,
    totalMB: (totalBytes / (1024 * 1024)).toFixed(2),
    byBook,
    byBookBytes
  };
}

function clearAudioCache(cacheDir, bookId = null) {
  if (bookId) {
    const safeBookId = String(bookId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const target = path.join(cacheDir, safeBookId);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
  } else if (fs.existsSync(cacheDir)) {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(cacheDir, { recursive: true });
  }
}

module.exports = {
  PREBUILT_VOICES,
  TTS_MODELS,
  STYLE_PRESETS,
  getChunkCacheHash,
  getChunkCachePath,
  isChunkCached,
  getOrGenerateAudio,
  listExtendedVoices,
  getCacheStats,
  clearAudioCache
};
