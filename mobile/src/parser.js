import JSZip from 'jszip';
import { initMobiFile, initKf8File } from '@lingo-reader/mobi-parser';

function cleanText(text) {
  return String(text || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\r\t]+/g, ' ')
    .replace(/[ ]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizePath(baseDir, href) {
  const [rawPath, rawHash] = String(href || '').split('#');
  const cleanHref = decodeURIComponent(rawPath || '');
  const anchor = rawHash ? decodeURIComponent(rawHash) : null;
  const parts = (baseDir ? `${baseDir}/${cleanHref}` : cleanHref).split('/');
  const resolved = [];
  for (const p of parts) {
    if (!p || p === '.') continue;
    if (p === '..') resolved.pop();
    else resolved.push(p);
  }
  return { filePath: resolved.join('/'), anchor };
}

function dirName(p) {
  const idx = p.lastIndexOf('/');
  return idx === -1 ? '' : p.slice(0, idx);
}

function sanitizeInlineHtml(el) {
  const clone = el.cloneNode(true);
  clone.querySelectorAll('script, style, svg, img, audio, video, iframe').forEach(n => n.remove());
  let raw = clone.innerHTML || '';
  raw = raw
    .replace(/<\s*i(\s[^>]*)?>/gi, '<em>')
    .replace(/<\s*\/\s*i\s*>/gi, '</em>')
    .replace(/<\s*b(\s[^>]*)?>/gi, '<strong>')
    .replace(/<\s*\/\s*b\s*>/gi, '</strong>')
    .replace(/<(?!\/?(?:em|strong|sup|sub|br)\b)[^>]+>/gi, '')
    .replace(/<(em|strong|sup|sub)\s+[^>]*>/gi, '<$1>');
  return raw.replace(/\u00a0/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
}

function blocksToChunks(blocks, maxChars = 600) {
  const chunks = [];
  for (const blk of blocks) {
    const text = cleanText(blk.text);
    if (!text || text.length < 2) continue;
    if (blk.kind === 'heading' || blk.kind === 'subheading') {
      chunks.push({ text, html: blk.html || escapeHtml(text), kind: blk.kind });
      continue;
    }
    if (text.length <= maxChars) {
      chunks.push({ text, html: blk.html || escapeHtml(text), kind: blk.kind || 'paragraph' });
    } else {
      const sentences = text.match(/[^.!?]+[.!?]+["”’')\]]*|[^.!?]+$/g) || [text];
      let sBuf = '';
      for (const s of sentences) {
        const sentence = s.trim();
        if (!sentence) continue;
        if (sBuf && (sBuf.length + sentence.length + 1) > maxChars) {
          chunks.push({ text: sBuf.trim(), html: escapeHtml(sBuf.trim()), kind: blk.kind || 'paragraph', continued: true });
          sBuf = sentence;
        } else {
          sBuf = sBuf ? `${sBuf} ${sentence}` : sentence;
        }
      }
      if (sBuf.trim()) {
        chunks.push({ text: sBuf.trim(), html: escapeHtml(sBuf.trim()), kind: blk.kind || 'paragraph' });
      }
    }
  }
  return chunks;
}

function paginateChapters(chapters, charsPerPage = 1350) {
  let globalPage = 1;
  for (const ch of chapters) {
    ch.startPage = globalPage;
    let pageChars = 0;
    let chPage = 0;
    for (const chunk of ch.chunks) {
      const len = chunk.text.length;
      if (pageChars > 0 && ((pageChars + len > charsPerPage) || (chunk.kind === 'heading' && pageChars > charsPerPage * 0.65))) {
        globalPage++;
        chPage++;
        pageChars = 0;
      }
      chunk.page = globalPage;
      chunk.chapterPage = chPage + 1;
      pageChars += len + (chunk.kind === 'heading' ? 180 : 60);
    }
    ch.endPage = globalPage;
    ch.pageCount = (ch.endPage - ch.startPage) + 1;
    globalPage++;
  }
  return chapters.length > 0 ? chapters[chapters.length - 1].endPage : 1;
}

function extractBlocksFromNodes(nodes) {
  const blocks = [];
  const process = (el) => {
    if (!el || el.nodeType !== 1) return;
    const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'svg', 'nav'].includes(tag)) return;

    if (['h1', 'h2', 'h3', 'h4', 'h5'].includes(tag)) {
      const text = cleanText(el.textContent);
      if (text) blocks.push({ text, html: sanitizeInlineHtml(el), kind: (tag === 'h1' || tag === 'h2') ? 'heading' : 'subheading' });
      return;
    }
    if (tag === 'blockquote') {
      const ps = el.querySelectorAll('p');
      if (ps.length > 0) {
        ps.forEach(p => {
          const text = cleanText(p.textContent);
          if (text.length > 1) blocks.push({ text, html: sanitizeInlineHtml(p), kind: 'quote' });
        });
      } else {
        const text = cleanText(el.textContent);
        if (text.length > 1) blocks.push({ text, html: sanitizeInlineHtml(el), kind: 'quote' });
      }
      return;
    }
    if (tag === 'p' || tag === 'li') {
      if (el.querySelector('p, blockquote')) {
        Array.from(el.children).forEach(process);
        return;
      }
      const text = cleanText(el.textContent);
      if (text.length > 1) {
        const cls = (el.getAttribute('class') || '').toLowerCase();
        const isQuote = /quote|blockquote|scripture|verse|epigraph/.test(cls);
        const isHeading = /chapter|title|heading|head|subtitle/.test(cls) && text.length < 110;
        blocks.push({ text, html: sanitizeInlineHtml(el), kind: isHeading ? 'subheading' : (isQuote ? 'quote' : 'paragraph') });
      }
      return;
    }
    if (el.children && el.children.length > 0) {
      Array.from(el.children).forEach(process);
    } else if (['div', 'section', 'article'].includes(tag)) {
      const text = cleanText(el.textContent);
      if (text.length > 1) blocks.push({ text, html: sanitizeInlineHtml(el), kind: 'paragraph' });
    }
  };
  nodes.forEach(process);
  return blocks;
}

async function parseEpubBuffer(arrayBuffer, fileName) {
  const zip = await JSZip.loadAsync(arrayBuffer);
  const parser = new DOMParser();

  let opfPath = null;
  const containerEntry = zip.file('META-INF/container.xml');
  if (containerEntry) {
    const cDoc = parser.parseFromString(await containerEntry.async('string'), 'application/xml');
    opfPath = cDoc.querySelector('rootfile')?.getAttribute('full-path');
  }
  if (!opfPath) {
    opfPath = Object.keys(zip.files).find(k => k.toLowerCase().endsWith('.opf')) || null;
  }
  if (!opfPath || !zip.file(opfPath)) throw new Error('Invalid EPUB: missing content.opf');

  const opfBase = dirName(opfPath);
  const opfDoc = parser.parseFromString(await zip.file(opfPath).async('string'), 'application/xml');

  const getMeta = (name) => {
    const el = opfDoc.getElementsByTagNameNS('*', name)[0] || opfDoc.querySelector(name);
    return cleanText(el?.textContent || '');
  };
  const title = getMeta('title') || fileName.replace(/\.epub$/i, '');
  const author = getMeta('creator') || 'Unknown Author';

  const manifest = {};
  let coverId = opfDoc.querySelector('meta[name="cover"]')?.getAttribute('content') || null;
  const ncxId = opfDoc.querySelector('spine')?.getAttribute('toc') || null;
  let navHref = null;

  opfDoc.querySelectorAll('manifest item').forEach(item => {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    const mediaType = item.getAttribute('media-type') || '';
    const props = item.getAttribute('properties') || '';
    if (id && href) {
      manifest[id] = { id, href, mediaType, props };
      if (!coverId && props.includes('cover-image')) coverId = id;
      if (props.includes('nav')) navHref = href;
    }
  });

  // Cover as base64 Data URL for offline IndexedDB storage
  let coverUrl = null;
  let coverItem = coverId ? manifest[coverId] : null;
  if (!coverItem) {
    coverItem = Object.values(manifest).find(m => m.mediaType.startsWith('image/') && /cover/i.test(`${m.id} ${m.href}`));
  }
  if (coverItem) {
    const { filePath } = normalizePath(opfBase, coverItem.href);
    const entry = zip.file(filePath);
    if (entry) {
      const b64 = await entry.async('base64');
      coverUrl = `data:${coverItem.mediaType || 'image/jpeg'};base64,${b64}`;
    }
  }

  // Parse TOC (EPUB3 nav or EPUB2 NCX)
  const tocByFile = new Map();
  const addToc = (fp, anchor, label) => {
    const cleanLabel = cleanText(label);
    if (!fp || !cleanLabel) return;
    if (!tocByFile.has(fp)) tocByFile.set(fp, []);
    const arr = tocByFile.get(fp);
    if (!arr.some(e => e.anchor === anchor && e.label === cleanLabel)) {
      arr.push({ anchor, label: cleanLabel });
    }
  };

  if (navHref) {
    const { filePath: navPath } = normalizePath(opfBase, navHref);
    const navEntry = zip.file(navPath);
    if (navEntry) {
      const navDoc = parser.parseFromString(await navEntry.async('string'), 'text/html');
      const navBase = dirName(navPath);
      navDoc.querySelectorAll('nav a[href]').forEach(a => {
        const { filePath: fp, anchor } = normalizePath(navBase, a.getAttribute('href'));
        addToc(fp, anchor, a.textContent);
      });
    }
  }
  if (tocByFile.size === 0) {
    let ncxPath = ncxId && manifest[ncxId] ? normalizePath(opfBase, manifest[ncxId].href).filePath : null;
    if (!ncxPath) ncxPath = Object.keys(zip.files).find(k => k.toLowerCase().endsWith('.ncx')) || null;
    if (ncxPath && zip.file(ncxPath)) {
      const ncxDoc = parser.parseFromString(await zip.file(ncxPath).async('string'), 'application/xml');
      const ncxBase = dirName(ncxPath);
      ncxDoc.querySelectorAll('navPoint').forEach(np => {
        const label = np.querySelector('navLabel text')?.textContent || '';
        const src = np.querySelector('content')?.getAttribute('src') || '';
        if (src && label) {
          const { filePath: fp, anchor } = normalizePath(ncxBase, src);
          addToc(fp, anchor, label);
        }
      });
    }
  }

  const chapters = [];
  const spineRefs = Array.from(opfDoc.querySelectorAll('spine itemref')).map(r => r.getAttribute('idref'));

  for (const idref of spineRefs) {
    const item = manifest[idref];
    if (!item || !/html|xml/i.test(item.mediaType)) continue;
    if (item.props && item.props.includes('nav')) continue;
    const { filePath } = normalizePath(opfBase, item.href);
    const baseName = filePath.split('/').pop().toLowerCase();
    if (/^(cover|halftitle|half_title|toc|nav)\./i.test(baseName)) continue;

    const entry = zip.file(filePath);
    if (!entry) continue;
    const htmlDoc = parser.parseFromString(await entry.async('string'), 'text/html');
    const body = htmlDoc.body;
    if (!body) continue;

    const tocEntries = tocByFile.get(filePath) || [];
    const anchored = tocEntries.filter(t => t.anchor && htmlDoc.getElementById(t.anchor));

    if (anchored.length >= 2) {
      const anchorMap = new Map();
      anchored.forEach(a => { if (!anchorMap.has(a.anchor)) anchorMap.set(a.anchor, a.label); });

      const flowNodes = [];
      const collect = (parent) => {
        Array.from(parent.children).forEach(el => {
          const id = el.getAttribute('id');
          const hasNested = anchored.some(a => a.anchor !== id && el.querySelector(`[id="${CSS.escape(a.anchor)}"]`));
          if (hasNested) collect(el);
          else flowNodes.push(el);
        });
      };
      collect(body);

      let curTitle = tocEntries[0]?.label || title;
      let curNodes = [];
      const flush = () => {
        if (curNodes.length === 0) return;
        const chunks = blocksToChunks(extractBlocksFromNodes(curNodes));
        const charCount = chunks.reduce((s, c) => s + c.text.length, 0);
        if (chunks.length > 0 && charCount >= 20) {
          chapters.push({ index: chapters.length, title: curTitle.slice(0, 120), chunks, charCount, estimatedMinutes: Math.max(1, Math.round(charCount / 900)) });
        }
      };

      for (const el of flowNodes) {
        let matched = null;
        const ownId = el.getAttribute('id');
        if (ownId && anchorMap.has(ownId)) matched = ownId;
        else {
          for (const [aid] of anchorMap) {
            if (el.querySelector(`[id="${CSS.escape(aid)}"]`)) { matched = aid; break; }
          }
        }
        if (matched) {
          flush();
          curTitle = anchorMap.get(matched);
          curNodes = [el];
        } else {
          curNodes.push(el);
        }
      }
      flush();
    } else {
      const blocks = extractBlocksFromNodes(Array.from(body.children));
      const chunks = blocksToChunks(blocks);
      const charCount = chunks.reduce((s, c) => s + c.text.length, 0);
      if (chunks.length === 0 || charCount < 20) continue;
      const heading = body.querySelector('h1, h2, h3')?.textContent?.trim();
      const chTitle = tocEntries[0]?.label || heading || `Chapter ${chapters.length + 1}`;
      if (/^(table of )?contents$/i.test(chTitle.trim()) && charCount < 3500) continue;
      chapters.push({ index: chapters.length, title: chTitle.slice(0, 120), chunks, charCount, estimatedMinutes: Math.max(1, Math.round(charCount / 900)) });
    }
  }

  if (chapters.length === 0) throw new Error('No readable text chapters found in EPUB.');
  const totalPages = paginateChapters(chapters);
  return { title, author, coverUrl, format: 'epub', chapters, totalPages };
}

async function parseDocxBuffer(arrayBuffer, fileName) {
  const zip = await JSZip.loadAsync(arrayBuffer);
  const docEntry = zip.file('word/document.xml');
  if (!docEntry) throw new Error('Invalid .docx file.');
  const parser = new DOMParser();

  let title = fileName.replace(/\.docx$/i, '');
  let author = 'Word Document';
  const coreEntry = zip.file('docProps/core.xml');
  if (coreEntry) {
    try {
      const coreDoc = parser.parseFromString(await coreEntry.async('string'), 'application/xml');
      const t = cleanText(coreDoc.getElementsByTagNameNS('*', 'title')[0]?.textContent || '');
      const a = cleanText(coreDoc.getElementsByTagNameNS('*', 'creator')[0]?.textContent || '');
      if (t) title = t;
      if (a) author = a;
    } catch { /* ignore */ }
  }

  const doc = parser.parseFromString(await docEntry.async('string'), 'application/xml');
  const paragraphs = Array.from(doc.getElementsByTagNameNS('*', 'p'));
  const sections = [];
  let curSec = { title, blocks: [] };

  for (const p of paragraphs) {
    const pStyle = p.getElementsByTagNameNS('*', 'pStyle')[0];
    const styleVal = (pStyle?.getAttribute('w:val') || pStyle?.getAttribute('val') || '').toLowerCase();
    const isH1 = /^heading\s*1$|^title$/.test(styleVal);
    const isH2 = /^heading\s*[2-4]$|^subtitle$/.test(styleVal);
    const isQuote = /quote|blockquote/.test(styleVal);

    let plain = '';
    const htmlParts = [];
    const runs = Array.from(p.getElementsByTagNameNS('*', 'r'));
    for (const r of runs) {
      let rt = '';
      Array.from(r.childNodes).forEach(n => {
        if (n.localName === 't') rt += n.textContent || '';
        else if (n.localName === 'tab') rt += ' ';
        else if (n.localName === 'br') rt += '\n';
      });
      if (!rt) continue;
      plain += rt;
      const rPr = r.getElementsByTagNameNS('*', 'rPr')[0];
      const bEl = rPr?.getElementsByTagNameNS('*', 'b')[0];
      const iEl = rPr?.getElementsByTagNameNS('*', 'i')[0];
      const bold = bEl && bEl.getAttribute('w:val') !== '0' && bEl.getAttribute('w:val') !== 'false';
      const italic = iEl && iEl.getAttribute('w:val') !== '0' && iEl.getAttribute('w:val') !== 'false';
      let esc = escapeHtml(rt).replace(/\n/g, '<br>');
      if (bold) esc = `<strong>${esc}</strong>`;
      if (italic) esc = `<em>${esc}</em>`;
      htmlParts.push(esc);
    }

    const cleaned = cleanText(plain);
    if (!cleaned) continue;
    const html = htmlParts.join('').trim() || escapeHtml(cleaned);
    if (isH1) {
      if (curSec.blocks.length > 0) sections.push(curSec);
      curSec = { title: cleaned.slice(0, 120), blocks: [{ text: cleaned, html, kind: 'heading' }] };
    } else if (isH2) {
      curSec.blocks.push({ text: cleaned, html, kind: 'subheading' });
    } else if (isQuote) {
      curSec.blocks.push({ text: cleaned, html, kind: 'quote' });
    } else {
      curSec.blocks.push({ text: cleaned, html, kind: 'paragraph' });
    }
  }
  if (curSec.blocks.length > 0) sections.push(curSec);

  const chapters = [];
  if (sections.length >= 2) {
    for (const sec of sections) {
      const chunks = blocksToChunks(sec.blocks);
      const charCount = chunks.reduce((s, c) => s + c.text.length, 0);
      if (chunks.length > 0) {
        chapters.push({ index: chapters.length, title: sec.title, chunks, charCount, estimatedMinutes: Math.max(1, Math.round(charCount / 900)) });
      }
    }
  } else if (sections.length === 1) {
    const allChunks = blocksToChunks(sections[0].blocks);
    for (let i = 0; i < allChunks.length; i += 25) {
      const slice = allChunks.slice(i, i + 25);
      const charCount = slice.reduce((s, c) => s + c.text.length, 0);
      chapters.push({ index: chapters.length, title: allChunks.length <= 25 ? title : `Section ${chapters.length + 1}`, chunks: slice, charCount, estimatedMinutes: Math.max(1, Math.round(charCount / 900)) });
    }
  }

  if (chapters.length === 0) throw new Error('No readable text found in .docx.');
  const totalPages = paginateChapters(chapters);
  return { title, author, coverUrl: null, format: 'docx', chapters, totalPages };
}

function parseTxtString(text, fileName) {
  const cleaned = cleanText(text);
  if (!cleaned) throw new Error('Text file is empty.');
  const blocks = cleaned.split(/\n{2,}/).map(p => ({ text: p.replace(/\n/g, ' ').trim(), kind: 'paragraph' })).filter(b => b.text);
  const allChunks = blocksToChunks(blocks);
  const chapters = [];
  for (let i = 0; i < allChunks.length; i += 25) {
    const slice = allChunks.slice(i, i + 25);
    const charCount = slice.reduce((s, c) => s + c.text.length, 0);
    chapters.push({ index: chapters.length, title: `Part ${chapters.length + 1}`, chunks: slice, charCount, estimatedMinutes: Math.max(1, Math.round(charCount / 900)) });
  }
  const totalPages = paginateChapters(chapters);
  return { title: fileName.replace(/\.(txt|md)$/i, ''), author: 'Local Document', coverUrl: null, format: 'txt', chapters, totalPages };
}

async function blobUrlToDataUrl(url) {
  if (!url) return null;
  if (url.startsWith('data:')) return url;
  try {
    const resp = await fetch(url);
    const blob = await resp.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

async function parseMobiOrKf8Buffer(arrayBuffer, fileName) {
  const ext = (fileName.split('.').pop() || 'mobi').toLowerCase();
  const bytes = new Uint8Array(arrayBuffer);
  const preferKf8 = ext === 'azw3' || ext === 'kf8';
  let parser = null;

  try {
    try {
      parser = preferKf8 ? await initKf8File(bytes) : await initMobiFile(bytes);
    } catch (firstErr) {
      try {
        parser = preferKf8 ? await initMobiFile(bytes) : await initKf8File(bytes);
      } catch {
        const msg = String(firstErr?.message || '');
        if (/drm|encrypt/i.test(msg)) {
          throw new Error(`This .${ext} file is DRM-protected and cannot be read directly.`);
        }
        throw new Error(`Could not parse .${ext} file (${msg || 'file may be DRM-protected or corrupted'}).`);
      }
    }

    const meta = parser.getMetadata?.() || {};
    const title = cleanText(meta.title) || fileName.replace(/\.[^.]+$/, '');
    const authorArr = Array.isArray(meta.author) ? meta.author : (meta.author ? [meta.author] : []);
    const author = cleanText(authorArr.filter(Boolean).join(', ')) || 'Unknown Author';

    let coverUrl = null;
    try {
      const rawCover = parser.getCoverImage?.();
      if (rawCover) coverUrl = await blobUrlToDataUrl(rawCover);
    } catch { /* ignore cover errors */ }

    const tocLabelById = new Map();
    const walkToc = (items) => {
      for (const item of (items || [])) {
        if (item?.href && item?.label) {
          try {
            const resolved = parser.resolveHref?.(item.href);
            if (resolved?.id && !tocLabelById.has(resolved.id)) {
              tocLabelById.set(resolved.id, cleanText(item.label));
            }
          } catch { /* ignore */ }
        }
        if (item?.children?.length) walkToc(item.children);
      }
    };
    try { walkToc(parser.getToc?.()); } catch { /* ignore */ }

    const spine = parser.getSpine?.() || [];
    const domParser = new DOMParser();
    const chapters = [];

    for (let i = 0; i < spine.length; i++) {
      const sp = spine[i];
      let loaded;
      try {
        loaded = await parser.loadChapter(sp.id);
      } catch {
        continue;
      }
      const html = loaded?.html || '';
      if (!html.trim()) continue;

      const doc = domParser.parseFromString(html, 'text/html');
      const rootNodes = doc.body ? Array.from(doc.body.children) : Array.from(doc.children);
      const blocks = extractBlocksFromNodes(rootNodes);
      const chunks = blocksToChunks(blocks);
      if (!chunks.length) continue;

      const firstHeading = blocks.find(b => b.kind === 'heading' || b.kind === 'subheading')?.text;
      const chTitle = tocLabelById.get(sp.id) || firstHeading || `Chapter ${chapters.length + 1}`;
      const charCount = chunks.reduce((s, c) => s + c.text.length, 0);
      chapters.push({
        index: chapters.length,
        title: chTitle.slice(0, 120),
        chunks,
        charCount,
        estimatedMinutes: Math.max(1, Math.round(charCount / 900))
      });
    }

    if (chapters.length === 0) {
      throw new Error(`No readable text found in .${ext} (it may be DRM-protected).`);
    }
    const totalPages = paginateChapters(chapters);
    return { title, author, coverUrl, format: ext, chapters, totalPages };
  } finally {
    try { parser?.destroy?.(); } catch { /* ignore */ }
  }
}

function parseHtmlString(html, fileName) {
  const domParser = new DOMParser();
  const doc = domParser.parseFromString(String(html || ''), 'text/html');
  const title = cleanText(doc.querySelector('title')?.textContent) ||
    cleanText(doc.querySelector('h1')?.textContent) ||
    fileName.replace(/\.(html|htm)$/i, '');
  const author = cleanText(doc.querySelector('meta[name="author"]')?.getAttribute('content')) || 'HTML Document';
  const rootNodes = doc.body ? Array.from(doc.body.children) : Array.from(doc.children);
  const blocks = extractBlocksFromNodes(rootNodes);

  const sections = [];
  let cur = { title, blocks: [] };
  for (const blk of blocks) {
    if (blk.kind === 'heading' && cur.blocks.length > 0) {
      sections.push(cur);
      cur = { title: blk.text.slice(0, 120), blocks: [blk] };
    } else {
      if (blk.kind === 'heading' && cur.blocks.length === 0) cur.title = blk.text.slice(0, 120);
      cur.blocks.push(blk);
    }
  }
  if (cur.blocks.length > 0) sections.push(cur);

  const chapters = [];
  if (sections.length > 1) {
    for (const sec of sections) {
      const chunks = blocksToChunks(sec.blocks);
      if (!chunks.length) continue;
      const charCount = chunks.reduce((s, c) => s + c.text.length, 0);
      chapters.push({
        index: chapters.length,
        title: sec.title || `Section ${chapters.length + 1}`,
        chunks,
        charCount,
        estimatedMinutes: Math.max(1, Math.round(charCount / 900))
      });
    }
  } else {
    const allChunks = blocksToChunks(blocks);
    for (let i = 0; i < allChunks.length; i += 25) {
      const slice = allChunks.slice(i, i + 25);
      const charCount = slice.reduce((s, c) => s + c.text.length, 0);
      chapters.push({
        index: chapters.length,
        title: allChunks.length <= 25 ? title : `Section ${chapters.length + 1}`,
        chunks: slice,
        charCount,
        estimatedMinutes: Math.max(1, Math.round(charCount / 900))
      });
    }
  }

  if (chapters.length === 0) throw new Error('No readable text found in HTML file.');
  const totalPages = paginateChapters(chapters);
  return { title, author, coverUrl: null, format: 'html', chapters, totalPages };
}

function stripRtfToText(rtf) {
  const skipDestinations = new Set([
    'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header',
    'footer', 'headerl', 'headerr', 'headerf', 'footerl', 'footerr', 'footerf',
    'listtable', 'listoverridetable', 'revtbl', 'rsidtbl', 'mmathPr', 'themedata',
    'colorschememapping', 'latentstyles', 'datastore', 'xmlnstbl', 'fldinst'
  ]);
  const out = [];
  const stack = [];
  let ucSkip = 1;
  let ignorable = false;
  let i = 0;
  const len = rtf.length;

  while (i < len) {
    const ch = rtf[i];
    if (ch === '{') {
      stack.push({ ucSkip, ignorable });
      i++;
    } else if (ch === '}') {
      const prev = stack.pop();
      if (prev) { ucSkip = prev.ucSkip; ignorable = prev.ignorable; }
      i++;
    } else if (ch === '\\') {
      i++;
      if (i >= len) break;
      const next = rtf[i];
      if (next === '\\' || next === '{' || next === '}') {
        if (!ignorable) out.push(next);
        i++;
      } else if (next === '~') {
        if (!ignorable) out.push(' ');
        i++;
      } else if (next === '-' || next === '_') {
        if (!ignorable) out.push('-');
        i++;
      } else if (next === '*') {
        ignorable = true;
        i++;
      } else if (next === '\'') {
        const code = parseInt(rtf.slice(i + 1, i + 3), 16);
        if (!ignorable && !Number.isNaN(code)) out.push(String.fromCharCode(code));
        i += 3;
      } else if (next === '\r' || next === '\n') {
        if (!ignorable) out.push('\n\n');
        i++;
      } else if (/[a-zA-Z]/.test(next)) {
        let word = '';
        while (i < len && /[a-zA-Z]/.test(rtf[i])) word += rtf[i++];
        let paramStr = '';
        if (i < len && (rtf[i] === '-' || /[0-9]/.test(rtf[i]))) {
          if (rtf[i] === '-') paramStr += rtf[i++];
          while (i < len && /[0-9]/.test(rtf[i])) paramStr += rtf[i++];
        }
        if (i < len && rtf[i] === ' ') i++;
        if (skipDestinations.has(word)) {
          ignorable = true;
        } else if (word === 'uc' && paramStr) {
          ucSkip = Math.max(0, parseInt(paramStr, 10) || 1);
        } else if (!ignorable) {
          if (word === 'par' || word === 'line') out.push('\n\n');
          else if (word === 'tab') out.push(' ');
          else if (word === 'emdash') out.push('—');
          else if (word === 'endash') out.push('–');
          else if (word === 'lquote' || word === 'rquote') out.push("'");
          else if (word === 'ldblquote' || word === 'rdblquote') out.push('"');
          else if (word === 'u' && paramStr) {
            let cp = parseInt(paramStr, 10);
            if (cp < 0) cp += 65536;
            out.push(String.fromCharCode(cp));
            for (let s = 0; s < ucSkip && i < len; s++) {
              if (rtf[i] === '\\' && rtf[i + 1] === '\'') i += 4;
              else i++;
            }
          }
        }
      } else {
        i++;
      }
    } else if (ch === '\r' || ch === '\n') {
      i++;
    } else {
      if (!ignorable) out.push(ch);
      i++;
    }
  }
  return out.join('');
}

function parseRtfString(rtf, fileName) {
  const cleaned = cleanText(stripRtfToText(String(rtf || '')));
  if (!cleaned) throw new Error('No readable text found in RTF file.');
  const blocks = cleaned.split(/\n{2,}/).map(p => ({ text: p.replace(/\n/g, ' ').trim(), kind: 'paragraph' })).filter(b => b.text);
  const allChunks = blocksToChunks(blocks);
  const chapters = [];
  for (let i = 0; i < allChunks.length; i += 25) {
    const slice = allChunks.slice(i, i + 25);
    const charCount = slice.reduce((s, c) => s + c.text.length, 0);
    chapters.push({ index: chapters.length, title: `Section ${chapters.length + 1}`, chunks: slice, charCount, estimatedMinutes: Math.max(1, Math.round(charCount / 900)) });
  }
  const totalPages = paginateChapters(chapters);
  return { title: fileName.replace(/\.rtf$/i, ''), author: 'RTF Document', coverUrl: null, format: 'rtf', chapters, totalPages };
}

export async function parseArrayBufferByName(arrayBuffer, fileName) {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  if (ext === 'epub') return parseEpubBuffer(arrayBuffer, fileName);
  if (['azw3', 'kf8', 'mobi', 'azw', 'prc'].includes(ext)) return parseMobiOrKf8Buffer(arrayBuffer, fileName);
  if (ext === 'docx') return parseDocxBuffer(arrayBuffer, fileName);
  if (ext === 'rtf') return parseRtfString(new TextDecoder('latin1').decode(arrayBuffer), fileName);
  if (ext === 'html' || ext === 'htm') return parseHtmlString(new TextDecoder().decode(arrayBuffer), fileName);
  if (ext === 'txt' || ext === 'md') return parseTxtString(new TextDecoder().decode(arrayBuffer), fileName);
  throw new Error(`Unsupported file type .${ext}. Supported: .epub, .azw3, .mobi, .azw, .docx, .rtf, .html, .txt, .md`);
}

export async function parseLocalFile(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (['epub', 'azw3', 'kf8', 'mobi', 'azw', 'prc', 'docx'].includes(ext)) {
    return parseArrayBufferByName(await file.arrayBuffer(), file.name);
  }
  if (ext === 'rtf') {
    return parseRtfString(new TextDecoder('latin1').decode(await file.arrayBuffer()), file.name);
  }
  if (ext === 'html' || ext === 'htm') {
    return parseHtmlString(await file.text(), file.name);
  }
  if (ext === 'txt' || ext === 'md') {
    return parseTxtString(await file.text(), file.name);
  }
  throw new Error(`Unsupported file type .${ext}. Supported on phone: .epub, .azw3, .mobi, .azw, .docx, .rtf, .html, .txt, .md`);
}
