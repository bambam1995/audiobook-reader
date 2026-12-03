const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cheerio = require('cheerio');
const { parseBookFile, SUPPORTED_EBOOK_EXTS } = require('./bookParser');

const SUPPORTED_EXTS = SUPPORTED_EBOOK_EXTS;

function extractDriveFolderId(input) {
  const str = String(input || '').trim();
  if (!str) return null;
  // Match /folders/<ID> or ?id=<ID>
  const m1 = str.match(/\/folders\/([a-zA-Z0-9_-]{10,})/);
  if (m1) return m1[1];
  const m2 = str.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  if (m2) return m2[1];
  // Raw folder ID
  if (/^[a-zA-Z0-9_-]{15,}$/.test(str)) return str;
  return null;
}

async function listViaDriveApi(folderId, apiKey) {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const fields = encodeURIComponent('files(id,name,mimeType,size)');
  const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&pageSize=200&key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const data = await res.json();
  if (!Array.isArray(data.files)) return null;
  return data.files.map(f => ({ id: f.id, name: f.name, mimeType: f.mimeType || '' }));
}

async function listViaEmbeddedView(folderId) {
  const url = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
    }
  });
  if (!res.ok) {
    throw new Error(`Could not access Google Drive folder (HTTP ${res.status}). Make sure sharing is set to "Anyone with the link (Viewer)".`);
  }
  const html = await res.text();
  if (/ServiceLogin|accounts\.google\.com/i.test(res.url || '')) {
    throw new Error('Google Drive folder is private. Set sharing to "Anyone with the link (Viewer)" so AudioRead can sync it.');
  }

  const $ = cheerio.load(html);
  const files = [];
  $('.flip-entry').each((_, el) => {
    const rawId = $(el).attr('id') || '';
    const fileId = rawId.replace(/^entry-/, '').trim();
    const title = $(el).find('.flip-entry-title').text().trim();
    if (fileId && title) {
      files.push({ id: fileId, name: title, mimeType: '' });
    }
  });

  // Fallback regex for href="/file/d/<ID>/view"
  if (files.length === 0) {
    $('a[href*="/file/d/"]').each((_, a) => {
      const href = $(a).attr('href') || '';
      const m = href.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/);
      const title = $(a).text().trim();
      if (m && title && !files.some(f => f.id === m[1])) {
        files.push({ id: m[1], name: title, mimeType: '' });
      }
    });
  }

  return files;
}

async function listGoogleDriveFolder(folderId, apiKey = '') {
  if (apiKey) {
    try {
      const apiFiles = await listViaDriveApi(folderId, apiKey);
      if (apiFiles && apiFiles.length > 0) return apiFiles;
    } catch {
      // fall through to embeddedfolderview
    }
  }
  return listViaEmbeddedView(folderId);
}

async function downloadGoogleDriveFile(fileId, destPath) {
  const urls = [
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
    `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}&confirm=t`
  ];

  let lastErr = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      if (!res.ok) {
        lastErr = new Error(`Download failed (HTTP ${res.status})`);
        continue;
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      const buf = Buffer.from(await res.arrayBuffer());
      // Guard against HTML login/error pages
      if (ct.includes('text/html') && buf.length < 100000 && /<html|<!doctype html/i.test(buf.toString('utf8', 0, 500))) {
        lastErr = new Error('Google Drive returned an HTML page instead of the file. Ensure the folder is shared as "Anyone with the link (Viewer)".');
        continue;
      }
      fs.writeFileSync(destPath, buf);
      return destPath;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to download file from Google Drive.');
}

async function syncGoogleDriveFolder({
  folderUrl,
  apiKey = '',
  booksContentDir,
  coversDir,
  tempDir,
  existingBooks = [],
  defaultProfileId = 'main'
}) {
  const folderId = extractDriveFolderId(folderUrl);
  if (!folderId) {
    throw new Error('Please enter a valid Google Drive folder URL (e.g. https://drive.google.com/drive/folders/...).');
  }

  const allFiles = await listGoogleDriveFolder(folderId, apiKey);
  const ebookFiles = allFiles.filter(f => {
    const ext = path.extname(f.name || '').toLowerCase();
    return SUPPORTED_EXTS.includes(ext);
  });

  const existingHashes = new Set(existingBooks.map(b => b.sourceHash).filter(Boolean));
  const normKey = (t, a) => `${String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '')}||${String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  const existingByTitleAuthor = new Set(existingBooks.map(b => normKey(b.title, b.author)));
  const addedBooks = [];
  const errors = [];
  let skipped = 0;

  fs.mkdirSync(booksContentDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });

  for (const file of ebookFiles) {
    const sourceHash = `gdrive-${file.id}`;
    if (existingHashes.has(sourceHash)) {
      skipped++;
      continue;
    }

    const ext = path.extname(file.name).toLowerCase();
    const tmpPath = path.join(tempDir, `gd-${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`);
    try {
      await downloadGoogleDriveFile(file.id, tmpPath);
      const bookId = `book-${crypto.createHash('md5').update(sourceHash).digest('hex').slice(0, 12)}`;
      const parsed = await parseBookFile(tmpPath, coversDir, bookId);

      const taKey = normKey(parsed.title, parsed.author);
      if (existingByTitleAuthor.has(taKey)) {
        skipped++;
        continue;
      }
      existingByTitleAuthor.add(taKey);

      const contentPath = path.join(booksContentDir, `${bookId}.json`);
      fs.writeFileSync(contentPath, JSON.stringify({ id: bookId, totalPages: parsed.totalPages, chapters: parsed.chapters }, null, 2));

      addedBooks.push({
        id: bookId,
        sourceHash,
        profileIds: [defaultProfileId],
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
        source: 'gdrive'
      });
    } catch (err) {
      errors.push(`${file.name}: ${err.message}`);
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }

  return {
    folderId,
    found: ebookFiles.length,
    added: addedBooks.length,
    skipped,
    errors,
    books: addedBooks
  };
}

module.exports = {
  extractDriveFolderId,
  listGoogleDriveFolder,
  syncGoogleDriveFolder
};
