import { Capacitor } from '@capacitor/core';
import { TextToSpeech } from '@capacitor-community/text-to-speech';
import { getCachedAudio, putCachedAudio } from './db.js';

export const GEMINI_VOICES = [
  { id: 'Charon', name: 'Charon — Informative' },
  { id: 'Sulafat', name: 'Sulafat — Warm' },
  { id: 'Gacrux', name: 'Gacrux — Mature' },
  { id: 'Kore', name: 'Kore — Firm' },
  { id: 'Schedar', name: 'Schedar — Even' },
  { id: 'Vindemiatrix', name: 'Vindemiatrix — Gentle' },
  { id: 'Algieba', name: 'Algieba — Smooth' },
  { id: 'Sadaltager', name: 'Sadaltager — Knowledgeable' },
  { id: 'Algenib', name: 'Algenib — Gravelly' },
  { id: 'Puck', name: 'Puck — Upbeat' }
];

const isNative = Capacitor.isNativePlatform();
let activeAudioEl = null;
let stopRequested = false;

export async function getDeviceVoices() {
  if (isNative) {
    try {
      const { voices } = await TextToSpeech.getSupportedVoices();
      const mapped = (voices || [])
        .map((v, idx) => ({ index: idx, name: v.name || v.voiceURI || `Voice ${idx + 1}`, lang: v.lang || 'en-US' }))
        .filter(v => /^en/i.test(v.lang));
      return mapped.length > 0 ? mapped : [{ index: -1, name: 'System Default English Voice', lang: 'en-US' }];
    } catch {
      return [{ index: -1, name: 'System Default English Voice', lang: 'en-US' }];
    }
  }

  // Browser / iOS Safari Web Speech fallback
  if ('speechSynthesis' in window) {
    let list = window.speechSynthesis.getVoices();
    if (!list.length) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        const prev = window.speechSynthesis.onvoiceschanged;
        window.speechSynthesis.onvoiceschanged = () => {
          try { if (typeof prev === 'function') prev(); } catch { /* ignore */ }
          finish();
        };
        setTimeout(finish, 400);
      });
      list = window.speechSynthesis.getVoices();
    }
    const en = list
      .map((v, idx) => ({ index: idx, name: `${v.name} (${v.lang})`, lang: v.lang }))
      .filter(v => /^en/i.test(v.lang));
    return en.length > 0 ? en : [{ index: -1, name: 'Browser Default Voice', lang: 'en-US' }];
  }
  return [{ index: -1, name: 'Default Voice', lang: 'en-US' }];
}

export async function stopSpeaking() {
  stopRequested = true;
  if (activeAudioEl) {
    activeAudioEl.pause();
    activeAudioEl.src = '';
    activeAudioEl = null;
  }
  if (isNative) {
    try { await TextToSpeech.stop(); } catch { /* ignore */ }
  } else if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

function splitSpeechSegments(text, maxLen = 260) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const sentences = clean.match(/[^.!?]+[.!?]+["”’')\]]*|[^.!?]+$/g) || [clean];
  const segments = [];
  let cur = '';
  for (const s of sentences) {
    const part = s.trim();
    if (!part) continue;
    if (cur && (cur.length + part.length + 1) > maxLen) {
      segments.push(cur);
      cur = part;
    } else {
      cur = cur ? `${cur} ${part}` : part;
    }
  }
  if (cur) segments.push(cur);
  return segments.length > 0 ? segments : [clean];
}

function speakWebUtterance(segment, rate, voiceIndex) {
  return new Promise((resolve, reject) => {
    const utt = new SpeechSynthesisUtterance(segment);
    utt.rate = rate;
    const voices = window.speechSynthesis.getVoices();
    if (voiceIndex >= 0 && voices[voiceIndex]) {
      utt.voice = voices[voiceIndex];
    }
    utt.onend = () => resolve(!stopRequested);
    utt.onerror = (e) => {
      if (stopRequested || e.error === 'interrupted' || e.error === 'canceled') resolve(false);
      else reject(new Error(`Speech error: ${e.error}`));
    };
    window.speechSynthesis.speak(utt);
  });
}

async function speakWithDevice(text, settings) {
  stopRequested = false;
  const rate = Math.max(0.5, Math.min(2.0, settings.playbackRate || 1.0));

  if (isNative) {
    const opts = {
      text,
      lang: settings.deviceVoiceLang || 'en-US',
      rate,
      pitch: 1.0,
      volume: 1.0,
      category: 'playback'
    };
    if (typeof settings.deviceVoiceIndex === 'number' && settings.deviceVoiceIndex >= 0) {
      opts.voice = settings.deviceVoiceIndex;
    }
    await TextToSpeech.speak(opts);
    return !stopRequested;
  }

  // Browser / iOS Safari fallback: split >260 char passages so iOS never truncates speech
  if (!('speechSynthesis' in window)) {
    throw new Error('Speech synthesis not supported in this browser.');
  }
  window.speechSynthesis.cancel();
  const segments = splitSpeechSegments(text, 260);
  for (const seg of segments) {
    if (stopRequested) return false;
    const ok = await speakWebUtterance(seg, rate, settings.deviceVoiceIndex);
    if (!ok || stopRequested) return false;
  }
  return !stopRequested;
}

async function generateGeminiWavBlob(text, settings) {
  const apiKey = (settings.geminiApiKey || '').trim();
  if (!apiKey) throw new Error('Add your Gemini API key in Settings (or switch to Free Offline Device Voices).');

  const cacheKey = `gem|${settings.geminiModel}|${settings.geminiVoice}|${settings.geminiStyle}|${text.slice(0, 80)}|${text.length}`;
  const cached = await getCachedAudio(cacheKey);
  if (cached) return cached;

  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      model: settings.geminiModel || 'gemini-3.8-flash-tts',
      input: [{
        type: 'user_input',
        content: [{
          type: 'text',
          text: text.trim(),
          annotations: settings.geminiStyle ? [{ type: 'speech_metadata', style: settings.geminiStyle }] : undefined
        }]
      }],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [{ voice: settings.geminiVoice || 'Charon' }]
      }
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Gemini TTS error (${res.status}): ${errText.slice(0, 140)}`);
  }

  const data = await res.json();
  let b64 = data?.output_audio?.data;
  if (!b64 && Array.isArray(data?.steps)) {
    for (let i = data.steps.length - 1; i >= 0; i--) {
      const block = data.steps[i]?.content?.find(c => c.type === 'audio' && c.data);
      if (block) { b64 = block.data; break; }
    }
  }
  if (!b64) throw new Error('Gemini TTS returned no audio.');

  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const blob = new Blob([bytes], { type: 'audio/wav' });
  await putCachedAudio(cacheKey, blob);
  return blob;
}

async function speakWithGemini(text, settings) {
  stopRequested = false;
  const blob = await generateGeminiWavBlob(text, settings);
  if (stopRequested) return false;

  return new Promise((resolve, reject) => {
    const audio = new Audio(URL.createObjectURL(blob));
    audio.setAttribute('playsinline', '');
    audio.playbackRate = settings.playbackRate || 1.0;
    activeAudioEl = audio;
    audio.onended = () => {
      URL.revokeObjectURL(audio.src);
      activeAudioEl = null;
      resolve(!stopRequested);
    };
    audio.onerror = () => {
      activeAudioEl = null;
      reject(new Error('Audio playback failed.'));
    };
    audio.play().catch(reject);
  });
}

export async function speakPassage(text, settings) {
  if ((settings.engine || 'device') === 'gemini') {
    return speakWithGemini(text, settings);
  }
  return speakWithDevice(text, settings);
}
