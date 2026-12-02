const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const CURATED_EDGE_VOICES = [
  { id: 'en-US-AndrewMultilingualNeural', name: 'Andrew (US)', trait: 'Male • Warm, Confident, Authentic', category: 'Audiobook Favorites (Free)' },
  { id: 'en-US-BrianMultilingualNeural', name: 'Brian (US)', trait: 'Male • Approachable, Casual, Sincere', category: 'Audiobook Favorites (Free)' },
  { id: 'en-US-AvaMultilingualNeural', name: 'Ava (US)', trait: 'Female • Expressive, Caring, Pleasant', category: 'Audiobook Favorites (Free)' },
  { id: 'en-US-EmmaMultilingualNeural', name: 'Emma (US)', trait: 'Female • Cheerful, Clear, Conversational', category: 'Audiobook Favorites (Free)' },
  { id: 'en-US-ChristopherNeural', name: 'Christopher (US)', trait: 'Male • Reliable, Authority, Deep', category: 'Audiobook Favorites (Free)' },
  { id: 'en-US-SteffanNeural', name: 'Steffan (US)', trait: 'Male • Mature, Rational, Steady', category: 'Audiobook Favorites (Free)' },
  { id: 'en-US-GuyNeural', name: 'Guy (US)', trait: 'Male • Passion, Natural Narrator', category: 'US English (Free)' },
  { id: 'en-US-EricNeural', name: 'Eric (US)', trait: 'Male • Rational, Clear', category: 'US English (Free)' },
  { id: 'en-US-RogerNeural', name: 'Roger (US)', trait: 'Male • Lively, Warm', category: 'US English (Free)' },
  { id: 'en-US-JennyNeural', name: 'Jenny (US)', trait: 'Female • Friendly, Considerate', category: 'US English (Free)' },
  { id: 'en-US-AriaNeural', name: 'Aria (US)', trait: 'Female • Positive, Confident', category: 'US English (Free)' },
  { id: 'en-US-MichelleNeural', name: 'Michelle (US)', trait: 'Female • Friendly, Pleasant', category: 'US English (Free)' },
  { id: 'en-GB-RyanNeural', name: 'Ryan (UK)', trait: 'Male • British, Clear, Engaging', category: 'UK / AU / CA English (Free)' },
  { id: 'en-GB-ThomasNeural', name: 'Thomas (UK)', trait: 'Male • British, Friendly, Warm', category: 'UK / AU / CA English (Free)' },
  { id: 'en-GB-SoniaNeural', name: 'Sonia (UK)', trait: 'Female • British, Crisp, Warm', category: 'UK / AU / CA English (Free)' },
  { id: 'en-GB-LibbyNeural', name: 'Libby (UK)', trait: 'Female • British, Friendly', category: 'UK / AU / CA English (Free)' },
  { id: 'en-AU-WilliamNeural', name: 'William (AU)', trait: 'Male • Australian, Friendly', category: 'UK / AU / CA English (Free)' },
  { id: 'en-AU-NatashaNeural', name: 'Natasha (AU)', trait: 'Female • Australian, Smooth', category: 'UK / AU / CA English (Free)' },
  { id: 'en-CA-LiamNeural', name: 'Liam (CA)', trait: 'Male • Canadian, Clear', category: 'UK / AU / CA English (Free)' },
  { id: 'en-CA-ClaraNeural', name: 'Clara (CA)', trait: 'Female • Canadian, Warm', category: 'UK / AU / CA English (Free)' }
];

const inFlight = new Map();
let cachedAllEdgeVoices = null;

// Global concurrency limiter with Live Playback Priority Queue
// Live playback ('high') always jumps ahead of background pre-generation ('low')
const MAX_CONCURRENT_EDGE = 3;
let activeEdgeJobs = 0;
const highPriorityQueue = [];
const lowPriorityQueue = [];

function acquireEdgeSlot(priority = 'low') {
  if (activeEdgeJobs < MAX_CONCURRENT_EDGE) {
    activeEdgeJobs++;
    return Promise.resolve();
  }
  return new Promise(resolve => {
    if (priority === 'high') highPriorityQueue.push(resolve);
    else lowPriorityQueue.push(resolve);
  });
}

function releaseEdgeSlot() {
  activeEdgeJobs = Math.max(0, activeEdgeJobs - 1);
  if (activeEdgeJobs < MAX_CONCURRENT_EDGE) {
    const next = highPriorityQueue.shift() || lowPriorityQueue.shift();
    if (next) {
      activeEdgeJobs++;
      next();
    }
  }
}

/**
 * Aggressively strips special characters, XML/SSML breakers, URLs, symbols,
 * and decorative dividers so Microsoft Edge TTS never chokes or reads garbage.
 */
function sanitizeForEdgeTts(rawText) {
  let t = String(rawText || '')
    // Remove URLs and email addresses
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\S+@\S+\.\S+/g, ' ')
    // Decode common HTML entities if any leaked through
    .replace(/&amp;/gi, ' and ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;|&gt;/gi, ' ')
    // Normalize smart punctuation & dashes
    .replace(/[“”„‟]/g, '"')
    .replace(/[‘’‚‛`´]/g, "'")
    .replace(/[—–―]/g, ', ')
    .replace(/…/g, '. ')
    // Replace ampersands cleanly
    .replace(/&/g, ' and ')
    // Strip ALL remaining special symbols, control chars, brackets, math, emojis, bullets, copyright, etc.
    // Keep only Unicode letters, numbers, spaces, and basic spoken punctuation (. , ! ? ; : ' - )
    .replace(/[^\p{L}\p{N}\s.,!?;:'"-]/gu, ' ')
    // Collapse repeated punctuation like "---", "...", "!!!"
    .replace(/([.,!?;:'"-])\1{2,}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  // If no actual letters or numbers remain (e.g. "* * *" or "———"), skip cleanly with a brief pause
  if (!/[\p{L}\p{N}]/u.test(t)) {
    return ' ';
  }
  return t;
}

function getEdgeCacheHash({ text, voice }) {
  return crypto
    .createHash('sha256')
    .update(`edge||${voice || 'en-US-AndrewMultilingualNeural'}||${text}`)
    .digest('hex')
    .slice(0, 24);
}

function getEdgeCachePath(cacheDir, bookId, hash) {
  const safeBookId = String(bookId || 'preview').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(cacheDir, safeBookId, `${hash}.mp3`);
}

function isEdgeChunkCached(cacheDir, bookId, opts) {
  const hash = getEdgeCacheHash(opts);
  const filePath = getEdgeCachePath(cacheDir, bookId, hash);
  try {
    return fs.statSync(filePath).size > 128;
  } catch {
    return false;
  }
}

// Tiny valid 100ms silent MP3 frame for symbol-only / empty decorative lines so playback skips smoothly
const SILENT_MP3_BASE64 = 'SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjU4Ljc2LjEwMAAAAAAAAAAAAAAA//tQxAAAAAAAAAAAAAAAAAAAAAAASW5mbwAAAA8AAAABAAABIADAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMD//////////////////////////////////////////////////////////////////wAAAAxMYXZjNTguMTM0AAAAAAAAAAAAAAAAJAIAAAAAAAAgS0c3/wAAAP/7kMQAAAAAAB+AAAB4AAAAC4AA';

async function synthesizeOnce({ text, voice }) {
  const chosenVoice = voice || 'en-US-AndrewMultilingualNeural';
  const cleanText = sanitizeForEdgeTts(text);
  if (!cleanText || !cleanText.trim()) {
    return Buffer.from(SILENT_MP3_BASE64, 'base64');
  }
  const tts = new MsEdgeTTS();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { tts.close(); } catch { /* ignore */ }
      reject(new Error('Microsoft Edge TTS timed out after 30s'));
    }, 30000);
  });

  const synthPromise = (async () => {
    await tts.setMetadata(chosenVoice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(cleanText);

    const chunks = [];
    for await (const chunk of audioStream) {
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks);
    if (buffer.length < 128) {
      throw new Error('Microsoft Edge TTS returned empty audio for this passage.');
    }
    return buffer;
  })();

  try {
    return await Promise.race([synthPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
    try { tts.close(); } catch { /* ignore */ }
  }
}

function splitForEdgeFallback(text, maxLen = 420) {
  const clean = sanitizeForEdgeTts(text);
  if (clean.length <= maxLen) return [clean];
  const sentences = clean.split(/(?<=[.!?])\s+/);
  const parts = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && (cur.length + s.length + 1) > maxLen) {
      parts.push(cur.trim());
      cur = s;
    } else {
      cur = cur ? `${cur} ${s}` : s;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.length > 0 ? parts : [clean];
}

async function synthesizeWithEdge({ text, voice, priority = 'low' }) {
  const primaryVoice = voice || 'en-US-AndrewMultilingualNeural';
  // Microsoft's free Edge *MultilingualNeural endpoint frequently drops streams mid-turn;
  // route directly to the identical non-Multilingual *Neural twin for rock-solid synthesis.
  const reliableVoice = primaryVoice.includes('MultilingualNeural')
    ? primaryVoice.replace('MultilingualNeural', 'Neural')
    : primaryVoice;

  const maxAttempts = 3;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await acquireEdgeSlot(priority);
    try {
      return await synthesizeOnce({ text, voice: reliableVoice });
    } catch (err) {
      lastErr = err;
      console.warn(`⚠️ Edge TTS attempt ${attempt}/${maxAttempts} (${reliableVoice}) failed: ${err.message}`);
      if (attempt < maxAttempts) {
        const delayMs = attempt * 600;
        await new Promise(r => setTimeout(r, delayMs));
      }
    } finally {
      releaseEdgeSlot();
    }
  }

  // Final rescue: split long passage into <=420-char sentences and concatenate raw MP3 frames
  const parts = splitForEdgeFallback(text, 420);
  if (parts.length > 1) {
    const buffers = [];
    for (const part of parts) {
      await acquireEdgeSlot(priority);
      try {
        buffers.push(await synthesizeOnce({ text: part, voice: reliableVoice }));
      } finally {
        releaseEdgeSlot();
      }
    }
    return Buffer.concat(buffers);
  }

  throw lastErr || new Error('Microsoft Edge TTS failed after retries.');
}

async function getOrGenerateEdgeAudio({ text, voice, bookId, cacheDir, priority = 'low' }) {
  const hash = getEdgeCacheHash({ text, voice });
  const filePath = getEdgeCachePath(cacheDir, bookId, hash);

  try {
    const stat = fs.statSync(filePath);
    if (stat.size > 128) {
      return { filePath, hash, cached: true, size: stat.size, contentType: 'audio/mpeg' };
    }
  } catch {
    // not cached yet
  }

  if (inFlight.has(filePath)) {
    return inFlight.get(filePath);
  }

  const workPromise = (async () => {
    try {
      const audioBuffer = await synthesizeWithEdge({ text, voice, priority });
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, audioBuffer);
      fs.renameSync(tmpPath, filePath);
      return { filePath, hash, cached: false, size: audioBuffer.length, contentType: 'audio/mpeg' };
    } finally {
      inFlight.delete(filePath);
    }
  })();

  inFlight.set(filePath, workPromise);
  return workPromise;
}

async function listAllEdgeVoices() {
  if (cachedAllEdgeVoices) return cachedAllEdgeVoices;
  const tts = new MsEdgeTTS();
  const raw = await tts.getVoices();
  const mapped = (raw || []).map(v => {
    const personalities = v.VoiceTag?.VoicePersonalities?.join(', ');
    const shortLabel = (v.FriendlyName || v.ShortName)
      .replace(/^Microsoft\s+/i, '')
      .replace(/\s+Online\s+\(Natural\)\s*-\s*/i, ' — ');
    return {
      id: v.ShortName,
      name: shortLabel,
      trait: [v.Gender, personalities || v.Locale].filter(Boolean).join(' • '),
      category: v.Locale?.startsWith('en-') ? 'All English Edge Voices (Free)' : `International (${v.Locale})`
    };
  });
  mapped.sort((a, b) => {
    const aEn = a.id.startsWith('en-') ? 0 : 1;
    const bEn = b.id.startsWith('en-') ? 0 : 1;
    if (aEn !== bEn) return aEn - bEn;
    return a.name.localeCompare(b.name);
  });
  cachedAllEdgeVoices = mapped;
  return mapped;
}

module.exports = {
  CURATED_EDGE_VOICES,
  sanitizeForEdgeTts,
  isEdgeChunkCached,
  getOrGenerateEdgeAudio,
  listAllEdgeVoices
};
