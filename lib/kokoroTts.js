const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { sanitizeForEdgeTts } = require('./edgeTts');

const KOKORO_VOICES = [
  { id: 'am_michael', name: 'Michael (US)', trait: 'Male • Warm, Clear Audiobook Narrator', category: 'US Favorites (Offline)' },
  { id: 'af_heart', name: 'Heart (US)', trait: 'Female • Expressive, Natural, #1 Rated', category: 'US Favorites (Offline)' },
  { id: 'am_fenrir', name: 'Fenrir (US)', trait: 'Male • Deep, Rich Storyteller', category: 'US Favorites (Offline)' },
  { id: 'af_bella', name: 'Bella (US)', trait: 'Female • Warm, Smooth, Engaging', category: 'US Favorites (Offline)' },
  { id: 'am_adam', name: 'Adam (US)', trait: 'Male • Authoritative, Deep', category: 'US English (Offline)' },
  { id: 'am_eric', name: 'Eric (US)', trait: 'Male • Calm, Steady, Clear', category: 'US English (Offline)' },
  { id: 'am_liam', name: 'Liam (US)', trait: 'Male • Friendly, Conversational', category: 'US English (Offline)' },
  { id: 'am_onyx', name: 'Onyx (US)', trait: 'Male • Deep, Serious', category: 'US English (Offline)' },
  { id: 'am_echo', name: 'Echo (US)', trait: 'Male • Smooth, Even', category: 'US English (Offline)' },
  { id: 'am_puck', name: 'Puck (US)', trait: 'Male • Lively, Upbeat', category: 'US English (Offline)' },
  { id: 'af_nicole', name: 'Nicole (US)', trait: 'Female • Soft, Whisper-Warm', category: 'US English (Offline)' },
  { id: 'af_sarah', name: 'Sarah (US)', trait: 'Female • Crisp, Clear', category: 'US English (Offline)' },
  { id: 'af_nova', name: 'Nova (US)', trait: 'Female • Bright, Modern', category: 'US English (Offline)' },
  { id: 'af_sky', name: 'Sky (US)', trait: 'Female • Light, Pleasant', category: 'US English (Offline)' },
  { id: 'af_aoede', name: 'Aoede (US)', trait: 'Female • Warm, Expressive', category: 'US English (Offline)' },
  { id: 'af_river', name: 'River (US)', trait: 'Female • Calm, Measured', category: 'US English (Offline)' },
  { id: 'bm_george', name: 'George (UK)', trait: 'Male • British, Classic Audiobook', category: 'UK English (Offline)' },
  { id: 'bm_daniel', name: 'Daniel (UK)', trait: 'Male • British, Clear, Refined', category: 'UK English (Offline)' },
  { id: 'bm_lewis', name: 'Lewis (UK)', trait: 'Male • British, Warm, Deep', category: 'UK English (Offline)' },
  { id: 'bm_fable', name: 'Fable (UK)', trait: 'Male • British, Storyteller', category: 'UK English (Offline)' },
  { id: 'bf_emma', name: 'Emma (UK)', trait: 'Female • British, Smooth, Crisp', category: 'UK English (Offline)' },
  { id: 'bf_isabella', name: 'Isabella (UK)', trait: 'Female • British, Gentle', category: 'UK English (Offline)' },
  { id: 'bf_alice', name: 'Alice (UK)', trait: 'Female • British, Clear', category: 'UK English (Offline)' },
  { id: 'bf_lily', name: 'Lily (UK)', trait: 'Female • British, Warm', category: 'UK English (Offline)' }
];

let kokoroInstancePromise = null;
const inFlight = new Map();

// Single-slot priority queue so local CPU never thrashes and live playback goes first
let kokoroBusy = false;
const highQ = [];
const lowQ = [];

function acquireKokoroSlot(priority = 'low') {
  if (!kokoroBusy) {
    kokoroBusy = true;
    return Promise.resolve();
  }
  return new Promise(resolve => {
    if (priority === 'high') highQ.push(resolve);
    else lowQ.push(resolve);
  });
}

function releaseKokoroSlot() {
  const next = highQ.shift() || lowQ.shift();
  if (next) {
    next();
  } else {
    kokoroBusy = false;
  }
}

async function getKokoroModel() {
  if (!kokoroInstancePromise) {
    kokoroInstancePromise = (async () => {
      let KokoroTTS;
      try {
        ({ KokoroTTS } = require('kokoro-js'));
      } catch {
        throw new Error('Kokoro-82M is not installed on this machine. Run "npm install kokoro-js" in the app folder to enable local offline AI voices.');
      }
      console.log('🧠 Loading local Kokoro-82M (q8) neural voice model...');
      const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
        dtype: 'q8',
        device: 'cpu'
      });
      console.log('✅ Kokoro-82M loaded and ready!');
      return tts;
    })().catch(err => {
      kokoroInstancePromise = null;
      throw err;
    });
  }
  return kokoroInstancePromise;
}

function encodeFloat32ToWavBuffer(float32, sampleRate = 24000) {
  const numSamples = float32.length;
  const buffer = Buffer.alloc(44 + numSamples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + numSamples * 2, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(numSamples * 2, 40);

  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    buffer.writeInt16LE(s < 0 ? s * 0x8000 : s * 0x7fff, 44 + i * 2);
  }
  return buffer;
}

function wavToMp3Buffer(wavBuffer) {
  return new Promise((resolve) => {
    const ff = spawn('ffmpeg', [
      '-loglevel', 'error',
      '-f', 'wav', '-i', 'pipe:0',
      '-b:a', '96k', '-f', 'mp3', 'pipe:1'
    ]);
    const chunks = [];
    ff.stdout.on('data', d => chunks.push(d));
    ff.on('error', () => resolve(null));
    ff.on('close', (code) => {
      if (code === 0 && chunks.length > 0) resolve(Buffer.concat(chunks));
      else resolve(null);
    });
    ff.stdin.end(wavBuffer);
  });
}

function getKokoroCacheHash({ text, voice }) {
  return crypto
    .createHash('sha256')
    .update(`kokoro||${voice || 'am_michael'}||${text}`)
    .digest('hex')
    .slice(0, 24);
}

function getKokoroCachePaths(cacheDir, bookId, hash) {
  const safeBookId = String(bookId || 'preview').replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = path.join(cacheDir, safeBookId);
  return {
    mp3: path.join(dir, `${hash}.mp3`),
    wav: path.join(dir, `${hash}.wav`)
  };
}

function isKokoroChunkCached(cacheDir, bookId, opts) {
  const hash = getKokoroCacheHash(opts);
  const paths = getKokoroCachePaths(cacheDir, bookId, hash);
  for (const p of [paths.mp3, paths.wav]) {
    try {
      if (fs.statSync(p).size > 128) return true;
    } catch { /* ignore */ }
  }
  return false;
}

async function getOrGenerateKokoroAudio({ text, voice, bookId, cacheDir, priority = 'low' }) {
  const chosenVoice = voice || 'am_michael';
  const hash = getKokoroCacheHash({ text, voice: chosenVoice });
  const paths = getKokoroCachePaths(cacheDir, bookId, hash);

  try {
    const stat = fs.statSync(paths.mp3);
    if (stat.size > 128) return { filePath: paths.mp3, hash, cached: true, size: stat.size, contentType: 'audio/mpeg' };
  } catch { /* ignore */ }
  try {
    const stat = fs.statSync(paths.wav);
    if (stat.size > 128) return { filePath: paths.wav, hash, cached: true, size: stat.size, contentType: 'audio/wav' };
  } catch { /* ignore */ }

  if (inFlight.has(hash)) return inFlight.get(hash);

  const work = (async () => {
    await acquireKokoroSlot(priority);
    try {
      const tts = await getKokoroModel();
      const cleaned = sanitizeForEdgeTts(text);
      const speakText = cleaned && cleaned.trim() ? cleaned : ' ';
      const audio = await tts.generate(speakText, { voice: chosenVoice });
      const wavBuf = encodeFloat32ToWavBuffer(audio.audio, audio.sampling_rate || 24000);
      const mp3Buf = await wavToMp3Buffer(wavBuf);

      const finalBuf = mp3Buf || wavBuf;
      const finalPath = mp3Buf ? paths.mp3 : paths.wav;
      const contentType = mp3Buf ? 'audio/mpeg' : 'audio/wav';

      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      const tmp = `${finalPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, finalBuf);
      fs.renameSync(tmp, finalPath);
      return { filePath: finalPath, hash, cached: false, size: finalBuf.length, contentType };
    } finally {
      releaseKokoroSlot();
      inFlight.delete(hash);
    }
  })();

  inFlight.set(hash, work);
  return work;
}

module.exports = {
  KOKORO_VOICES,
  isKokoroChunkCached,
  getOrGenerateKokoroAudio
};
