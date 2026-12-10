import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { parseArrayBufferByName } from './parser.js';

const SUPPORTED_EXTS = ['epub', 'azw3', 'kf8', 'mobi', 'azw', 'prc', 'docx', 'rtf', 'html', 'htm', 'txt', 'md'];

export function extractDriveFolderId(input) {
  const str = String(input || '').trim();
  const m1 = str.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (m1) return m1[1];
  const m2 = str.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m2) return m2[1];
  if (/^[a-zA-Z0-9_-]{15,}$/.test(str)) return str;
  return null;
}

async function listAndDownloadViaDriveApi(folderId, apiKey, existingBooks, activeProfileId, onProgress) {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const fields = encodeURIComponent('files(id,name,mimeType)');
  const listUrl = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&pageSize=200&key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(listUrl);
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg = errBody?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Google Drive API error: ${msg}`);
  }
  const json = await res.json();
  const files = (json.files || []).filter(f => {
    const ext = (String(f.name || '').split('.').pop() || '').toLowerCase();
    return SUPPORTED_EXTS.includes(ext);
  });

  const existingHashes = new Set(existingBooks.map(b => b.sourceHash).filter(Boolean));
  const normKey = (t, a) => `${String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '')}||${String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  const existingTA = new Set(existingBooks.map(b => normKey(b.title, b.author)));

  const imported = [];
  let skipped = 0;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const sourceHash = `gdrive-${f.id}`;
    if (existingHashes.has(sourceHash)) {
      skipped++;
      continue;
    }
    onProgress?.(`Downloading ${i + 1}/${files.length}: ${f.name}...`);
    try {
      const dlUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}?alt=media&key=${encodeURIComponent(apiKey)}`;
      const dlRes = await fetch(dlUrl);
      if (!dlRes.ok) continue;
      const buf = await dlRes.arrayBuffer();
      const parsed = await parseArrayBufferByName(buf, f.name);
      const key = normKey(parsed.title, parsed.author);
      if (existingTA.has(key)) {
        skipped++;
        continue;
      }
      existingTA.add(key);

      const bookId = `book-gd-${f.id.slice(0, 12)}`;
      const totalChunks = parsed.chapters.reduce((s, c) => s + c.chunks.length, 0);
      const estimatedMinutes = parsed.chapters.reduce((s, c) => s + c.estimatedMinutes, 0);
      imported.push({
        meta: {
          id: bookId,
          sourceHash,
          profileIds: [activeProfileId === 'all' ? 'main' : activeProfileId],
          title: parsed.title,
          author: parsed.author,
          coverUrl: parsed.coverUrl,
          format: parsed.format,
          chapterCount: parsed.chapters.length,
          totalPages: parsed.totalPages,
          totalChunks,
          estimatedMinutes,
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
          source: 'gdrive'
        },
        chapters: parsed.chapters,
        totalPages: parsed.totalPages
      });
    } catch {
      // skip unreadable file
    }
  }

  return { found: files.length, imported, skipped };
}

export async function syncGoogleDriveOnPhone(folderUrl, existingBooks, activeProfileId, onProgress, apiKey = '') {
  const folderId = extractDriveFolderId(folderUrl);
  if (!folderId) throw new Error('Enter a valid Google Drive folder URL (https://drive.google.com/drive/folders/...).');

  // 1. Official Google Drive v3 REST API works in ALL browsers & PWAs (CORS-enabled!)
  if (apiKey && apiKey.trim()) {
    return listAndDownloadViaDriveApi(folderId, apiKey.trim(), existingBooks, activeProfileId, onProgress);
  }

  // 2. Keyless folder scraping only works inside the Native Android APK (browsers block drive.google.com via CORS)
  if (!Capacitor.isNativePlatform()) {
    throw new Error(
      'Web browsers block keyless Google Drive folder links (CORS). Two easy fixes: (1) Tap ＋ Import at the top and choose Google Drive directly in your phone\'s file picker, OR (2) Add a free Google Drive API key in Settings.'
    );
  }

  const listUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`;
  const resp = await CapacitorHttp.get({ url: listUrl, responseType: 'text' });
  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(`Could not read Google Drive folder (HTTP ${resp.status}). Set sharing to "Anyone with the link (Viewer)".`);
  }

  const doc = new DOMParser().parseFromString(String(resp.data || ''), 'text/html');
  const files = [];
  doc.querySelectorAll('.flip-entry').forEach(el => {
    const id = (el.getAttribute('id') || '').replace(/^entry-/, '').trim();
    const name = el.querySelector('.flip-entry-title')?.textContent?.trim() || '';
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (id && name && SUPPORTED_EXTS.includes(ext)) files.push({ id, name });
  });

  const existingHashes = new Set(existingBooks.map(b => b.sourceHash).filter(Boolean));
  const normKey = (t, a) => `${String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '')}||${String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  const existingTA = new Set(existingBooks.map(b => normKey(b.title, b.author)));

  const imported = [];
  let skipped = 0;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const sourceHash = `gdrive-${f.id}`;
    if (existingHashes.has(sourceHash)) {
      skipped++;
      continue;
    }
    onProgress?.(`Downloading ${i + 1}/${files.length}: ${f.name}...`);
    try {
      const dlUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(f.id)}&export=download&confirm=t`;
      const dlResp = await CapacitorHttp.get({ url: dlUrl, responseType: 'arraybuffer' });
      let buf;
      if (dlResp.data instanceof ArrayBuffer) {
        buf = dlResp.data;
      } else if (typeof dlResp.data === 'string') {
        const bin = atob(dlResp.data);
        const bytes = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
        buf = bytes.buffer;
      } else {
        continue;
      }

      const parsed = await parseArrayBufferByName(buf, f.name);
      const key = normKey(parsed.title, parsed.author);
      if (existingTA.has(key)) {
        skipped++;
        continue;
      }
      existingTA.add(key);

      const bookId = `book-gd-${f.id.slice(0, 12)}`;
      const totalChunks = parsed.chapters.reduce((s, c) => s + c.chunks.length, 0);
      const estimatedMinutes = parsed.chapters.reduce((s, c) => s + c.estimatedMinutes, 0);
      imported.push({
        meta: {
          id: bookId,
          sourceHash,
          profileIds: [activeProfileId === 'all' ? 'main' : activeProfileId],
          title: parsed.title,
          author: parsed.author,
          coverUrl: parsed.coverUrl,
          format: parsed.format,
          chapterCount: parsed.chapters.length,
          totalPages: parsed.totalPages,
          totalChunks,
          estimatedMinutes,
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
          source: 'gdrive'
        },
        chapters: parsed.chapters,
        totalPages: parsed.totalPages
      });
    } catch {
      // skip unreadable file
    }
  }

  return { found: files.length, imported, skipped };
}
