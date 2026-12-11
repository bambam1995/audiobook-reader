/**
 * Direct On-Phone Microsoft Edge Neural TTS (Android Native Capacitor Plugin + Web Crypto)
 * Connects straight from the user's Android device to Microsoft Edge TTS with zero external server.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { getCachedAudio, putCachedAudio } from './db.js';

const EdgeTtsNative = registerPlugin('EdgeTts');

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const WSS_URL = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const EDGE_ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold';
const EDGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0';

// Sec-MS-GEC v2 checksum constants (matches msedge-tts@2.1.1)
const EDGE_COPYRIGHT = 'Copyright (C) Microsoft Corporation. All rights reserved.';
const SWAP_FIRST_WORD = { swappedWord: 0xEF0569FB, swappedSum: 0x76F50F34, swappedProduct: 0xC3EFEA97 };
const SWAP_SECOND_WORD = { swappedWord: 0xC31713DB, swappedSum: 0x1881CE3C, swappedProduct: 0x35BD1EC9 };
const MIX_FIRST_WORD = [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83];
const MIX_SECOND_WORD = [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69];

export const EDGE_VOICES = [
  { id: 'en-US-AndrewNeural', name: 'Andrew (US) — Warm, Rich Narrator' },
  { id: 'en-US-AvaNeural', name: 'Ava (US) — Expressive, Clear' },
  { id: 'en-US-BrianNeural', name: 'Brian (US) — Smooth Storytelling' },
  { id: 'en-US-EmmaNeural', name: 'Emma (US) — Friendly, Crisp' },
  { id: 'en-US-GuyNeural', name: 'Guy (US) — Classic Deep Narrator' },
  { id: 'en-US-JennyNeural', name: 'Jenny (US) — Conversational, Warm' },
  { id: 'en-US-ChristopherNeural', name: 'Christopher (US) — Authoritative' },
  { id: 'en-US-EricNeural', name: 'Eric (US) — Calm, Measured' },
  { id: 'en-US-SteffanNeural', name: 'Steffan (US) — Mature, Steady' },
  { id: 'en-US-AriaNeural', name: 'Aria (US) — Crisp, Confident' },
  { id: 'en-GB-RyanNeural', name: 'Ryan (UK) — Polished British' },
  { id: 'en-GB-SoniaNeural', name: 'Sonia (UK) — Clear British' },
  { id: 'en-GB-LibbyNeural', name: 'Libby (UK) — Youthful British' },
  { id: 'en-GB-ThomasNeural', name: 'Thomas (UK) — Soft, Gentle' },
  { id: 'en-AU-WilliamNeural', name: 'William (AU) — Relaxed, Engaging' },
  { id: 'en-AU-NatashaNeural', name: 'Natasha (AU) — Bright, Expressive' }
];

export function isNativeEdgeAvailable() {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('EdgeTts');
}

function swapHalves(value) {
  return ((value << 16) | (value >>> 16)) >>> 0;
}

function swapTerm(word, key, multipliers) {
  const sum = Math.imul(word, key) + Math.imul(swapHalves(word), multipliers.swappedWord);
  const product = Math.imul(swapHalves(sum), multipliers.swappedSum) >>> 0;
  return (Math.imul(swapHalves(product), multipliers.swappedProduct) + product) >>> 0;
}

function swapAndMultiply(value, multipliers) {
  for (const multiplier of multipliers) {
    value = Math.imul(swapHalves(value), multiplier) >>> 0;
  }
  return value;
}

function cs64(message, digest) {
  const digestView = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const firstKey = (digestView.getUint32(0, true) | 1) >>> 0;
  const secondKey = (digestView.getUint32(4, true) | 1) >>> 0;
  const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
  padded.set(message);
  const words = new DataView(padded.buffer);
  let swapSum = 0;
  let lastSwap = 0;
  let mix = 0;
  let mixSum = 0;

  for (let offset = 0; offset < padded.length; offset += 8) {
    const firstWord = words.getUint32(offset, true);
    const secondWord = words.getUint32(offset + 4, true);
    const firstSwap = swapTerm(firstWord, firstKey, SWAP_FIRST_WORD);
    lastSwap = swapTerm(secondWord, secondKey, SWAP_SECOND_WORD);
    swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + firstWord, firstKey), MIX_FIRST_WORD);
    mixSum = (mixSum + mix) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + secondWord, secondKey), MIX_SECOND_WORD);
    mixSum = (mixSum + mix) >>> 0;
  }

  const checksum = new Uint8Array(8);
  const checksumView = new DataView(checksum.buffer);
  checksumView.setUint32(0, lastSwap ^ mix, true);
  checksumView.setUint32(4, swapSum ^ mixSum, true);
  return checksum;
}

function toUpperHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

async function generateSecMsGec() {
  const ticks = Math.floor(Date.now() / 1000) + 11644473600;
  const rounded = ticks - (ticks % 300);
  const windowsTicks = rounded * 10000000;
  const message = new TextEncoder().encode(EDGE_COPYRIGHT + `${windowsTicks}${TRUSTED_CLIENT_TOKEN}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', message));
  return `${toUpperHex(cs64(message, digest))}-${toUpperHex(digest)}`;
}

function randomHex(bytesLen = 16) {
  const arr = new Uint8Array(bytesLen);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

function generateUUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : ((r & 0x3) | 0x8);
    return v.toString(16);
  });
}

function sanitizeForEdge(text) {
  const t = String(text || '')
    .replace(/[\u2018\u2019\u2032\u0060\u00B4]/g, "'")
    .replace(/[\u201C\u201D\u2033\u00AB\u00BB]/g, '"')
    .replace(/[\u2013\u2014\u2015\u2212]/g, ', ')
    .replace(/…/g, '. ')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\s.,!?;:'"-]/gu, ' ')
    .replace(/([.,!?;:'"-])\1{2,}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return /[\p{L}\p{N}]/u.test(t) ? t : ' ';
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function computeCacheKey(voice, text) {
  const data = new TextEncoder().encode(`edge|${voice}|${text}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return `edge|${voice}|${toUpperHex(digest).slice(0, 24)}`;
}

export async function getEdgeCacheKey(rawText, voice = 'en-US-AndrewNeural') {
  const cleanText = sanitizeForEdge(rawText);
  const chosenVoice = String(voice || 'en-US-AndrewNeural').replace('MultilingualNeural', 'Neural');
  return computeCacheKey(chosenVoice, cleanText);
}

export async function synthesizeEdgeNativeBlob(rawText, voice = 'en-US-AndrewNeural') {
  if (!isNativeEdgeAvailable()) {
    throw new Error('Microsoft Edge Neural native plugin is only available in the Android app.');
  }
  const cleanText = sanitizeForEdge(rawText);
  const chosenVoice = String(voice || 'en-US-AndrewNeural').replace('MultilingualNeural', 'Neural');
  const cacheKey = await getEdgeCacheKey(rawText, voice);

  const cached = await getCachedAudio(cacheKey);
  if (cached) return cached;

  const langMatch = chosenVoice.match(/^[a-z]{2,}-[A-Z]{2}/);
  const voiceLocale = langMatch ? langMatch[0] : 'en-US';
  const configMessage =
    'Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n' +
    JSON.stringify({
      context: {
        synthesis: {
          audio: {
            metadataoptions: {
              sentenceBoundaryEnabled: 'false',
              wordBoundaryEnabled: 'false'
            },
            outputFormat: 'audio-24khz-96kbitrate-mono-mp3'
          }
        }
      }
    });

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const secMsGec = await generateSecMsGec();
      const url = `${WSS_URL}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=2-143.0.3650.96&ConnectionId=${generateUUID()}`;
      const reqId = randomHex(16);
      const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${voiceLocale}"><voice name="${chosenVoice}"><prosody pitch="+0Hz" rate="+0%" volume="+0%">${escapeXml(cleanText)}</prosody></voice></speak>`;
      const ssmlMessage = `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n${ssml}`;

      const res = await EdgeTtsNative.synthesize({
        url,
        origin: EDGE_ORIGIN,
        userAgent: EDGE_UA,
        configMessage,
        ssmlMessage
      });

      const b64 = res?.audioBase64;
      if (!b64) throw new Error('No audio data returned.');
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'audio/mpeg' });
      await putCachedAudio(cacheKey, blob);
      return blob;
    } catch (err) {
      lastErr = err;
      if (attempt < 2) {
        await new Promise(r => setTimeout(r, 600));
      }
    }
  }
  throw lastErr || new Error('Microsoft Edge Neural TTS failed.');
}
