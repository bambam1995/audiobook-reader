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

async function synthesizeWithEdge({ text, voice }) {
  const chosenVoice = voice || 'en-US-AndrewMultilingualNeural';
  const tts = new MsEdgeTTS();
  await tts.setMetadata(chosenVoice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(text.trim());

  const chunks = [];
  for await (const chunk of audioStream) {
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks);
  if (buffer.length < 128) {
    throw new Error('Microsoft Edge TTS returned empty audio for this passage.');
  }
  return buffer;
}

async function getOrGenerateEdgeAudio({ text, voice, bookId, cacheDir }) {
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
      const audioBuffer = await synthesizeWithEdge({ text, voice });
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
  // Put English voices first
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
  isEdgeChunkCached,
  getOrGenerateEdgeAudio,
  listAllEdgeVoices
};
