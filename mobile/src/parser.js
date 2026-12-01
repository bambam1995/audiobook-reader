import JSZip from 'jszip';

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

export async function parseLocalFile(file) {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (ext === 'epub') return parseEpubBuffer(await file.arrayBuffer(), file.name);
  if (ext === 'docx') return parseDocxBuffer(await file.arrayBuffer(), file.name);
  if (ext === 'txt' || ext === 'md') return parseTxtString(await file.text(), file.name);
  throw new Error(`Unsupported file type .${ext}. Supported on phone: .epub, .docx, .txt, .md`);
}

export async function parseArrayBufferByName(arrayBuffer, fileName) {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  if (ext === 'epub') return parseEpubBuffer(arrayBuffer, fileName);
  if (ext === 'docx') return parseDocxBuffer(arrayBuffer, fileName);
  if (ext === 'txt' || ext === 'md') return parseTxtString(new TextDecoder().decode(arrayBuffer), fileName);
  throw new Error(`Unsupported file type .${ext}`);
}
