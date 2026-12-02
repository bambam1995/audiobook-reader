const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const JSZip = require('jszip');
const cheerio = require('cheerio');
const pdfParse = require('pdf-parse');

function slugify(str) {
  return String(str || 'book')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'book';
}

function cleanText(text) {
  return String(text || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\r\t]+/g, ' ')
    .replace(/[ ]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Sanitizes inline formatting (em/i, strong/b, sup, br) so the Read-Along view
 * looks like the real printed book without allowing unsafe tags/scripts.
 */
function sanitizeInlineHtml($, el) {
  const clone = $(el).clone();
  clone.find('script, style, svg, img, audio, video, iframe').remove();
  // Unwrap links and spans while keeping their text/formatting
  clone.find('a, span, font, small').each((_, node) => {
    $(node).replaceWith($(node).contents());
  });
  let raw = clone.html() || '';
  // Normalize <i> -> <em>, <b> -> <strong>
  raw = raw
    .replace(/<\s*i(\s[^>]*)?>/gi, '<em>')
    .replace(/<\s*\/\s*i\s*>/gi, '</em>')
    .replace(/<\s*b(\s[^>]*)?>/gi, '<strong>')
    .replace(/<\s*\/\s*b\s*>/gi, '</strong>');
  // Strip any tags other than em, strong, sup, sub, br
  raw = raw.replace(/<(?!\/?(?:em|strong|sup|sub|br)\b)[^>]+>/gi, '');
  // Clean attributes on allowed tags
  raw = raw.replace(/<(em|strong|sup|sub)\s+[^>]*>/gi, '<$1>');
  return raw.replace(/\u00a0/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * Splits a list of structured blocks ({ text, html, kind }) into TTS-friendly
 * chunks (~450-650 chars) while preserving each block's exact book styling
 * (headings stay separate, quotes stay quotes, paragraphs stay clean).
 */
function blocksToChunks(blocks, maxChars = 1350) {
  const chunks = [];
  let pending = null;

  const flushPending = () => {
    if (pending) {
      chunks.push(pending);
      pending = null;
    }
  };

  for (const blk of blocks) {
    const text = cleanText(blk.text);
    if (!text || text.length < 2) continue;

    // Headings & subheadings stay as their own clean block
    if (blk.kind === 'heading' || blk.kind === 'subheading') {
      flushPending();
      chunks.push({
        text,
        html: blk.html || escapeHtml(text),
        kind: blk.kind
      });
      continue;
    }

    const kind = blk.kind || 'paragraph';
    const html = blk.html || escapeHtml(text);

    if (text.length <= maxChars) {
      // Coalesce short adjacent paragraphs into ~1350-char narration blocks for 3-4x faster TTS pre-loading
      if (pending && pending.kind === kind && (pending.text.length + text.length + 2) <= maxChars) {
        pending.text = `${pending.text}\n\n${text}`;
        pending.html = `${pending.html}<br><br>${html}`;
      } else {
        flushPending();
        pending = { text, html, kind };
      }
    } else {
      flushPending();
      // Split very long paragraphs cleanly at sentence boundaries
      const sentences = text.match(/[^.!?]+[.!?]+["”’')\]]*|[^.!?]+$/g) || [text];
      let sBuf = '';
      for (const s of sentences) {
        const sentence = s.trim();
        if (!sentence) continue;
        if (sBuf && (sBuf.length + sentence.length + 1) > maxChars) {
          chunks.push({
            text: sBuf.trim(),
            html: escapeHtml(sBuf.trim()),
            kind,
            continued: true
          });
          sBuf = sentence;
        } else {
          sBuf = sBuf ? `${sBuf} ${sentence}` : sentence;
        }
      }
      if (sBuf.trim()) {
        chunks.push({
          text: sBuf.trim(),
          html: escapeHtml(sBuf.trim()),
          kind
        });
      }
    }
  }
  flushPending();

  return chunks;
}

/**
 * Assigns realistic paperback/Kindle book page numbers across all chapters.
 * Each new chapter starts on a fresh page (~1,450 chars / ~240 words per page).
 */
function paginateChapters(chapters, charsPerPage = 1450) {
  let globalPage = 1;

  for (const ch of chapters) {
    ch.startPage = globalPage;
    let pageCharCount = 0;
    let chPage = 0;

    for (let i = 0; i < ch.chunks.length; i++) {
      const chunk = ch.chunks[i];
      const len = chunk.text.length;

      // Start a new page if current page is full (never orphan a heading at bottom of page)
      if (pageCharCount > 0 && (
        (pageCharCount + len > charsPerPage) ||
        (chunk.kind === 'heading' && pageCharCount > charsPerPage * 0.65)
      )) {
        globalPage++;
        chPage++;
        pageCharCount = 0;
      }

      chunk.page = globalPage;
      chunk.chapterPage = chPage + 1;
      pageCharCount += len + (chunk.kind === 'heading' ? 180 : 60);
    }

    ch.endPage = globalPage;
    ch.pageCount = (ch.endPage - ch.startPage) + 1;
    // Next chapter starts on a fresh page just like a printed book
    globalPage++;
  }

  const totalPages = chapters.length > 0 ? chapters[chapters.length - 1].endPage : 1;
  return totalPages;
}

function resolveZipPath(baseDir, href) {
  const [rawPath, rawHash] = String(href || '').split('#');
  const cleanHref = decodeURIComponent(rawPath || '');
  const anchor = rawHash ? decodeURIComponent(rawHash) : null;
  let fullPath = cleanHref.replace(/^\/+/, '');
  if (baseDir) {
    fullPath = path.posix.normalize(path.posix.join(baseDir, cleanHref)).replace(/^\/+/, '');
  }
  return { filePath: fullPath, anchor };
}

function extractBlocksFromFragment($, rootElements) {
  const blocks = [];
  const seen = new Set();

  const processNode = (el) => {
    const $el = $(el);
    if (seen.has(el)) return;
    const tag = (el.tagName || '').toLowerCase();

    if (['script', 'style', 'svg', 'nav'].includes(tag)) return;
    if ($el.hasClass('pagebreak') || $el.attr('epub:type') === 'pagebreak') return;

    if (['h1', 'h2', 'h3', 'h4', 'h5'].includes(tag)) {
      const text = cleanText($el.text());
      if (text.length > 0) {
        seen.add(el);
        blocks.push({
          text,
          html: sanitizeInlineHtml($, el),
          kind: (tag === 'h1' || tag === 'h2') ? 'heading' : 'subheading'
        });
      }
      return;
    }

    if (tag === 'blockquote') {
      const innerPs = $el.find('p');
      if (innerPs.length > 0) {
        innerPs.each((_, p) => {
          seen.add(p);
          const text = cleanText($(p).text());
          if (text.length > 1) {
            blocks.push({ text, html: sanitizeInlineHtml($, p), kind: 'quote' });
          }
        });
      } else {
        const text = cleanText($el.text());
        if (text.length > 1) {
          seen.add(el);
          blocks.push({ text, html: sanitizeInlineHtml($, el), kind: 'quote' });
        }
      }
      return;
    }

    if (tag === 'p' || tag === 'li') {
      if ($el.find('p, blockquote').length > 0) {
        $el.children().each((_, child) => processNode(child));
        return;
      }
      const text = cleanText($el.text());
      if (text.length > 1) {
        seen.add(el);
        const cls = ($el.attr('class') || '').toLowerCase();
        const isQuote = /quote|blockquote|scripture|verse|epigraph/.test(cls);
        const isHeading = /chapter|title|heading|head|subtitle/.test(cls) && text.length < 110;
        blocks.push({
          text,
          html: sanitizeInlineHtml($, el),
          kind: isHeading ? 'subheading' : (isQuote ? 'quote' : 'paragraph')
        });
      }
      return;
    }

    // Recurse into containers (div, section, article, ul, ol, etc.)
    const children = $el.children();
    if (children.length > 0) {
      children.each((_, child) => processNode(child));
    } else {
      const text = cleanText($el.text());
      if (text.length > 1 && ['div', 'section', 'article'].includes(tag)) {
        seen.add(el);
        blocks.push({ text, html: sanitizeInlineHtml($, el), kind: 'paragraph' });
      }
    }
  };

  rootElements.each((_, el) => processNode(el));
  return blocks;
}

/**
 * Splits a single XHTML spine file into multiple chapters if the EPUB TOC
 * points to multiple #anchor IDs inside that file (very common in Calibre/eBooks!).
 */
function extractChaptersFromHtmlFile(html, tocEntriesForFile, fallbackTitle) {
  const $ = cheerio.load(html, { xmlMode: false });
  $('script, style, svg, nav, .pagebreak, [epub\\:type="pagebreak"]').remove();

  // Check if there are multiple distinct #anchor TOC entries inside this single HTML file
  const anchoredEntries = (tocEntriesForFile || []).filter(t => t.anchor && $(`[id="${t.anchor}"]`).length > 0);

  if (anchoredEntries.length >= 2) {
    // Walk top-level flow nodes in body and partition whenever we encounter a target anchor ID
    const body = $('body');
    const allFlowNodes = [];
    const collectFlow = ($parent) => {
      $parent.children().each((_, el) => {
        const $el = $(el);
        const id = $el.attr('id');
        // If this container itself contains multiple target anchors, descend into it
        const nestedAnchors = anchoredEntries.filter(a => a.anchor !== id && $el.find(`[id="${a.anchor}"]`).length > 0);
        if (nestedAnchors.length > 0) {
          collectFlow($el);
        } else {
          allFlowNodes.push(el);
        }
      });
    };
    collectFlow(body);

    const anchorMap = new Map();
    for (const entry of anchoredEntries) {
      if (!anchorMap.has(entry.anchor)) anchorMap.set(entry.anchor, entry.label);
    }

    const sections = [];
    let currentTitle = tocEntriesForFile[0]?.label || fallbackTitle;
    let currentNodes = [];

    for (const el of allFlowNodes) {
      const $el = $(el);
      let matchedAnchor = null;
      const ownId = $el.attr('id');
      if (ownId && anchorMap.has(ownId)) {
        matchedAnchor = ownId;
      } else {
        for (const [aid] of anchorMap) {
          if ($el.find(`[id="${aid}"]`).length > 0) {
            matchedAnchor = aid;
            break;
          }
        }
      }

      if (matchedAnchor) {
        if (currentNodes.length > 0) {
          sections.push({ title: currentTitle, nodes: currentNodes });
        }
        currentTitle = anchorMap.get(matchedAnchor);
        currentNodes = [el];
      } else {
        currentNodes.push(el);
      }
    }
    if (currentNodes.length > 0) {
      sections.push({ title: currentTitle, nodes: currentNodes });
    }

    const results = [];
    for (const sec of sections) {
      const blocks = extractBlocksFromFragment($, $(sec.nodes));
      const chunks = blocksToChunks(blocks);
      const totalChars = chunks.reduce((s, c) => s + c.text.length, 0);
      if (chunks.length > 0 && totalChars >= 20) {
        results.push({ title: sec.title, chunks, totalChars });
      }
    }
    if (results.length > 0) return results;
  }

  // Standard single-chapter-per-file extraction
  const blocks = extractBlocksFromFragment($, $('body').children());
  let chunks = blocksToChunks(blocks);
  if (chunks.length === 0) {
    const bodyText = cleanText($('body').text() || $.text());
    if (bodyText.length >= 20) {
      chunks = blocksToChunks(bodyText.split(/\n+/).map(t => ({ text: t, kind: 'paragraph' })));
    }
  }
  const totalChars = chunks.reduce((s, c) => s + c.text.length, 0);
  if (chunks.length === 0 || totalChars < 20) return [];

  const headingText = $('h1, h2, h3').first().text().trim();
  const title = tocEntriesForFile?.[0]?.label || headingText || fallbackTitle;
  return [{ title, chunks, totalChars }];
}

async function parseEpub(filePath, coversDir, bookId) {
  const buffer = fs.readFileSync(filePath);
  const zip = await JSZip.loadAsync(buffer);

  // 1. Locate OPF
  let opfPath = null;
  const containerFile = zip.file('META-INF/container.xml');
  if (containerFile) {
    const containerXml = await containerFile.async('string');
    const $c = cheerio.load(containerXml, { xmlMode: true });
    opfPath = $c('rootfile').attr('full-path');
  }
  if (!opfPath) {
    opfPath = Object.keys(zip.files).find(k => k.toLowerCase().endsWith('.opf')) || null;
  }
  if (!opfPath || !zip.file(opfPath)) {
    throw new Error('Invalid EPUB: could not locate content.opf');
  }

  const opfDir = path.posix.dirname(opfPath);
  const opfBase = opfDir === '.' ? '' : opfDir;
  const opfXml = await zip.file(opfPath).async('string');
  const $opf = cheerio.load(opfXml, { xmlMode: true });

  const title = cleanText($opf('metadata title, dc\\:title').first().text()) || path.basename(filePath, '.epub');
  const author = cleanText($opf('metadata creator, dc\\:creator').first().text()) || 'Unknown Author';
  const description = cleanText($opf('metadata description, dc\\:description').first().text().replace(/<[^>]+>/g, ' ')) || '';

  const manifest = {};
  let coverId = $opf('metadata meta[name="cover"]').attr('content') || null;
  let ncxId = $opf('spine').attr('toc') || null;
  let navHref = null;

  $opf('manifest item').each((_, el) => {
    const $item = $opf(el);
    const id = $item.attr('id');
    const href = $item.attr('href');
    const mediaType = $item.attr('media-type') || '';
    const props = $item.attr('properties') || '';
    if (id && href) {
      manifest[id] = { id, href, mediaType, props };
      if (!coverId && props.includes('cover-image')) coverId = id;
      if (props.includes('nav')) navHref = href;
    }
  });

  // Cover extraction
  let coverFileName = null;
  let coverItem = coverId ? manifest[coverId] : null;
  if (!coverItem) {
    coverItem = Object.values(manifest).find(
      m => m.mediaType.startsWith('image/') && /cover/i.test(`${m.id} ${m.href}`)
    );
  }
  if (coverItem) {
    const { filePath: coverZipPath } = resolveZipPath(opfBase, coverItem.href);
    const coverEntry = zip.file(coverZipPath);
    if (coverEntry) {
      const ext = path.extname(coverZipPath).toLowerCase() || '.jpg';
      coverFileName = `${bookId}${ext}`;
      fs.mkdirSync(coversDir, { recursive: true });
      fs.writeFileSync(path.join(coversDir, coverFileName), await coverEntry.async('nodebuffer'));
    }
  }

  // Parse TOC entries (preserving filePath + #anchor in exact book order!)
  const tocByFile = new Map();
  const addTocEntry = (filePathKey, anchor, label) => {
    const cleanLabel = cleanText(label);
    if (!filePathKey || !cleanLabel) return;
    if (!tocByFile.has(filePathKey)) tocByFile.set(filePathKey, []);
    const arr = tocByFile.get(filePathKey);
    if (!arr.some(e => e.anchor === anchor && e.label === cleanLabel)) {
      arr.push({ anchor, label: cleanLabel });
    }
  };

  if (navHref) {
    const { filePath: navPath } = resolveZipPath(opfBase, navHref);
    const navEntry = zip.file(navPath);
    if (navEntry) {
      const navHtml = await navEntry.async('string');
      const $nav = cheerio.load(navHtml);
      const navBase = path.posix.dirname(navPath);
      const tocNav = $nav('nav[epub\\:type="toc"], nav#toc, nav').first();
      tocNav.find('a[href]').each((_, a) => {
        const href = $nav(a).attr('href');
        const label = $nav(a).text();
        const { filePath: fp, anchor } = resolveZipPath(navBase === '.' ? '' : navBase, href);
        addTocEntry(fp, anchor, label);
      });
    }
  }

  if (tocByFile.size === 0) {
    let ncxZipPath = ncxId && manifest[ncxId] ? resolveZipPath(opfBase, manifest[ncxId].href).filePath : null;
    if (!ncxZipPath) {
      ncxZipPath = Object.keys(zip.files).find(k => k.toLowerCase().endsWith('.ncx')) || null;
    }
    if (ncxZipPath && zip.file(ncxZipPath)) {
      const ncxXml = await zip.file(ncxZipPath).async('string');
      const $ncx = cheerio.load(ncxXml, { xmlMode: true });
      const ncxBase = path.posix.dirname(ncxZipPath);
      $ncx('navPoint').each((_, np) => {
        const label = $ncx(np).children('navLabel').text();
        const src = $ncx(np).children('content').attr('src');
        if (src && label) {
          const { filePath: fp, anchor } = resolveZipPath(ncxBase === '.' ? '' : ncxBase, src);
          addTocEntry(fp, anchor, label);
        }
      });
    }
  }

  // Extract spine chapters in reading order
  const chapters = [];
  const spineIds = [];
  $opf('spine itemref').each((_, ref) => {
    const idref = $opf(ref).attr('idref');
    if (idref && manifest[idref]) spineIds.push(idref);
  });

  for (const idref of spineIds) {
    const item = manifest[idref];
    if (!item || !/html|xml/i.test(item.mediaType)) continue;
    const { filePath: itemPath } = resolveZipPath(opfBase, item.href);
    const entry = zip.file(itemPath);
    if (!entry) continue;

    // Skip pure cover / nav / table-of-contents link pages
    const baseName = path.posix.basename(itemPath).toLowerCase();
    if (/^(cover|halftitle|half_title|toc|nav)\./i.test(baseName)) continue;
    if (item.props && item.props.includes('nav')) continue;

    const html = await entry.async('string');
    const tocEntries = tocByFile.get(itemPath) || [];
    const fallbackName = baseName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

    const extracted = extractChaptersFromHtmlFile(html, tocEntries, fallbackName);
    for (const sec of extracted) {
      // Skip pure TOC link lists that have mostly short title lines
      if (/^(table of )?contents$/i.test(sec.title.trim()) && sec.totalChars < 3500) continue;

      chapters.push({
        index: chapters.length,
        title: sec.title.slice(0, 120),
        chunks: sec.chunks,
        charCount: sec.totalChars,
        estimatedMinutes: Math.max(1, Math.round(sec.totalChars / 900))
      });
    }
  }

  if (chapters.length === 0) {
    throw new Error('No readable text chapters were found in this EPUB.');
  }

  const totalPages = paginateChapters(chapters);
  const totalChunks = chapters.reduce((s, ch) => s + ch.chunks.length, 0);
  const totalMinutes = chapters.reduce((s, ch) => s + ch.estimatedMinutes, 0);

  return {
    title,
    author,
    description,
    coverUrl: coverFileName ? `/covers/${coverFileName}` : null,
    format: 'epub',
    chapters,
    chapterCount: chapters.length,
    totalPages,
    totalChunks,
    estimatedMinutes: totalMinutes
  };
}

async function parsePdf(filePath) {
  const buffer = fs.readFileSync(filePath);
  const data = await pdfParse(buffer);
  const rawText = cleanText(data.text || '');
  if (!rawText) {
    throw new Error('Could not extract readable text from this PDF (it may be a scanned image PDF).');
  }

  const paragraphs = rawText
    .split(/\n{2,}/)
    .map(p => p.replace(/\n/g, ' ').trim())
    .filter(p => p.length > 0)
    .map(text => ({ text, html: escapeHtml(text), kind: 'paragraph' }));

  const allChunks = blocksToChunks(paragraphs);
  const chunksPerSection = 25;
  const chapters = [];
  for (let i = 0; i < allChunks.length; i += chunksPerSection) {
    const slice = allChunks.slice(i, i + chunksPerSection);
    const charCount = slice.reduce((s, c) => s + c.text.length, 0);
    chapters.push({
      index: chapters.length,
      title: `Section ${chapters.length + 1}`,
      chunks: slice,
      charCount,
      estimatedMinutes: Math.max(1, Math.round(charCount / 900))
    });
  }

  const totalPages = paginateChapters(chapters);

  return {
    title: cleanText(data.info?.Title) || path.basename(filePath, '.pdf'),
    author: cleanText(data.info?.Author) || 'Unknown Author',
    description: '',
    coverUrl: null,
    format: 'pdf',
    chapters,
    chapterCount: chapters.length,
    totalPages,
    totalChunks: allChunks.length,
    estimatedMinutes: chapters.reduce((s, ch) => s + ch.estimatedMinutes, 0)
  };
}

async function parseTxt(filePath) {
  const rawText = cleanText(fs.readFileSync(filePath, 'utf8'));
  if (!rawText) throw new Error('Text file is empty.');

  const paragraphs = rawText
    .split(/\n{2,}/)
    .map(p => p.replace(/\n/g, ' ').trim())
    .filter(Boolean)
    .map(text => ({ text, html: escapeHtml(text), kind: 'paragraph' }));

  const allChunks = blocksToChunks(paragraphs);
  const chunksPerSection = 25;
  const chapters = [];
  for (let i = 0; i < allChunks.length; i += chunksPerSection) {
    const slice = allChunks.slice(i, i + chunksPerSection);
    const charCount = slice.reduce((s, c) => s + c.text.length, 0);
    chapters.push({
      index: chapters.length,
      title: `Part ${chapters.length + 1}`,
      chunks: slice,
      charCount,
      estimatedMinutes: Math.max(1, Math.round(charCount / 900))
    });
  }

  const totalPages = paginateChapters(chapters);

  return {
    title: path.basename(filePath, path.extname(filePath)),
    author: 'Local Document',
    description: '',
    coverUrl: null,
    format: 'txt',
    chapters,
    chapterCount: chapters.length,
    totalPages,
    totalChunks: allChunks.length,
    estimatedMinutes: chapters.reduce((s, ch) => s + ch.estimatedMinutes, 0)
  };
}

async function parseDocx(filePath) {
  const buffer = fs.readFileSync(filePath);
  const zip = await JSZip.loadAsync(buffer);

  const docEntry = zip.file('word/document.xml');
  if (!docEntry) {
    throw new Error('Invalid .docx file: missing word/document.xml');
  }

  // Extract optional title & author from docProps/core.xml
  let title = path.basename(filePath, path.extname(filePath));
  let author = 'Word Document';
  const coreEntry = zip.file('docProps/core.xml');
  if (coreEntry) {
    try {
      const coreXml = await coreEntry.async('string');
      const $core = cheerio.load(coreXml, { xmlMode: true });
      const metaTitle = cleanText($core('dc\\:title, title').first().text());
      const metaAuthor = cleanText($core('dc\\:creator, creator').first().text());
      if (metaTitle) title = metaTitle;
      if (metaAuthor) author = metaAuthor;
    } catch { /* ignore metadata errors */ }
  }

  const docXml = await docEntry.async('string');
  const $ = cheerio.load(docXml, { xmlMode: true });

  // Walk paragraphs (<w:p>) preserving Heading1/Heading2, Quote, bold, and italics
  const sections = [];
  let currentSection = { title: title, blocks: [] };

  $('w\\:body > w\\:p, w\\:p').each((_, pEl) => {
    // Avoid double-processing nested paragraphs inside tables/textboxes if already visited
    const $p = $(pEl);
    if ($p.parents('w\\:p').length > 0) return;

    const styleVal = ($p.find('w\\:pPr > w\\:pStyle').attr('w:val') || '').toLowerCase();
    const isH1 = /^heading\s*1$|^title$/.test(styleVal);
    const isH2 = /^heading\s*[2-4]$|^subtitle$/.test(styleVal);
    const isQuote = /quote|blockquote|intensequote/.test(styleVal);

    let plainText = '';
    let htmlParts = [];

    $p.find('w\\:r').each((_, rEl) => {
      const $r = $(rEl);
      let runText = '';
      $r.contents().each((__, node) => {
        if (node.tagName === 'w:t') runText += $(node).text();
        else if (node.tagName === 'w:tab') runText += ' ';
        else if (node.tagName === 'w:br') runText += '\n';
      });
      if (!runText) return;
      plainText += runText;

      const $rPr = $r.children('w\\:rPr');
      const hasBold = $rPr.children('w\\:b').length > 0 && $rPr.children('w\\:b').attr('w:val') !== '0' && $rPr.children('w\\:b').attr('w:val') !== 'false';
      const hasItalic = $rPr.children('w\\:i').length > 0 && $rPr.children('w\\:i').attr('w:val') !== '0' && $rPr.children('w\\:i').attr('w:val') !== 'false';

      let escaped = escapeHtml(runText).replace(/\n/g, '<br>');
      if (hasBold) escaped = `<strong>${escaped}</strong>`;
      if (hasItalic) escaped = `<em>${escaped}</em>`;
      htmlParts.push(escaped);
    });

    const cleaned = cleanText(plainText);
    if (!cleaned) return;
    const html = htmlParts.join('').trim() || escapeHtml(cleaned);

    if (isH1) {
      if (currentSection.blocks.length > 0) {
        sections.push(currentSection);
      }
      currentSection = {
        title: cleaned.slice(0, 120),
        blocks: [{ text: cleaned, html, kind: 'heading' }]
      };
    } else if (isH2) {
      currentSection.blocks.push({ text: cleaned, html, kind: 'subheading' });
    } else if (isQuote) {
      currentSection.blocks.push({ text: cleaned, html, kind: 'quote' });
    } else {
      currentSection.blocks.push({ text: cleaned, html, kind: 'paragraph' });
    }
  });

  if (currentSection.blocks.length > 0) {
    sections.push(currentSection);
  }

  let chapters = [];
  if (sections.length >= 2) {
    for (const sec of sections) {
      const chunks = blocksToChunks(sec.blocks);
      const charCount = chunks.reduce((s, c) => s + c.text.length, 0);
      if (chunks.length > 0 && charCount >= 5) {
        chapters.push({
          index: chapters.length,
          title: sec.title,
          chunks,
          charCount,
          estimatedMinutes: Math.max(1, Math.round(charCount / 900))
        });
      }
    }
  } else if (sections.length === 1) {
    const allChunks = blocksToChunks(sections[0].blocks);
    const chunksPerSection = 25;
    for (let i = 0; i < allChunks.length; i += chunksPerSection) {
      const slice = allChunks.slice(i, i + chunksPerSection);
      const charCount = slice.reduce((s, c) => s + c.text.length, 0);
      chapters.push({
        index: chapters.length,
        title: allChunks.length <= chunksPerSection ? sections[0].title : `Section ${chapters.length + 1}`,
        chunks: slice,
        charCount,
        estimatedMinutes: Math.max(1, Math.round(charCount / 900))
      });
    }
  }

  if (chapters.length === 0) {
    throw new Error('No readable text was found in this Word (.docx) document.');
  }

  const totalPages = paginateChapters(chapters);
  const totalChunks = chapters.reduce((s, ch) => s + ch.chunks.length, 0);

  return {
    title,
    author,
    description: '',
    coverUrl: null,
    format: 'docx',
    chapters,
    chapterCount: chapters.length,
    totalPages,
    totalChunks,
    estimatedMinutes: chapters.reduce((s, ch) => s + ch.estimatedMinutes, 0)
  };
}

async function parseBookFile(filePath, coversDir, bookId, externalCoverPath = null) {
  const ext = path.extname(filePath).toLowerCase();
  let parsed;
  if (ext === '.epub') {
    parsed = await parseEpub(filePath, coversDir, bookId);
  } else if (ext === '.pdf') {
    parsed = await parsePdf(filePath);
  } else if (ext === '.docx') {
    parsed = await parseDocx(filePath);
  } else if (ext === '.txt' || ext === '.md') {
    parsed = await parseTxt(filePath);
  } else {
    throw new Error(`Unsupported ebook format: ${ext}. Supported: .epub, .pdf, .docx, .txt, .md`);
  }

  if (!parsed.coverUrl && externalCoverPath && fs.existsSync(externalCoverPath)) {
    const coverExt = path.extname(externalCoverPath).toLowerCase() || '.jpg';
    const coverFileName = `${bookId}${coverExt}`;
    fs.mkdirSync(coversDir, { recursive: true });
    fs.copyFileSync(externalCoverPath, path.join(coversDir, coverFileName));
    parsed.coverUrl = `/covers/${coverFileName}`;
  }

  return parsed;
}

async function syncCalibreDirectory(calibreDir, { booksContentDir, coversDir, existingBooks, forceReindex = false }) {
  if (!calibreDir || !fs.existsSync(calibreDir)) {
    return { added: 0, updated: 0, skipped: 0, errors: [`Directory not found: ${calibreDir}`], books: [] };
  }

  const foundFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const ext = path.extname(entry.name).toLowerCase();
        if (['.epub', '.pdf', '.docx'].includes(ext)) {
          foundFiles.push(full);
        }
      }
    }
  };
  walk(calibreDir);

  const existingBySource = new Map(existingBooks.filter(b => b.sourceHash).map(b => [b.sourceHash, b]));
  const normKey = (t, a) => `${String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '')}||${String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  const existingByTitleAuthor = new Set(existingBooks.map(b => normKey(b.title, b.author)));
  const resultBooks = [];
  const errors = [];
  let added = 0;
  let updated = 0;
  let skipped = 0;

  fs.mkdirSync(booksContentDir, { recursive: true });

  for (const filePath of foundFiles) {
    const relPath = path.relative(calibreDir, filePath);
    const sourceHash = crypto.createHash('md5').update(relPath.toLowerCase()).digest('hex').slice(0, 12);
    const existing = existingBySource.get(sourceHash);

    if (existing && !forceReindex) {
      skipped++;
      continue;
    }

    try {
      const bookId = existing ? existing.id : `book-${sourceHash}`;
      const siblingCover = path.join(path.dirname(filePath), 'cover.jpg');
      const parsed = await parseBookFile(filePath, coversDir, bookId, fs.existsSync(siblingCover) ? siblingCover : null);

      const taKey = normKey(parsed.title, parsed.author);
      if (!existing && !forceReindex && existingByTitleAuthor.has(taKey)) {
        skipped++;
        continue;
      }
      existingByTitleAuthor.add(taKey);

      const contentPath = path.join(booksContentDir, `${bookId}.json`);
      fs.writeFileSync(contentPath, JSON.stringify({ id: bookId, totalPages: parsed.totalPages, chapters: parsed.chapters }, null, 2));

      const meta = {
        id: bookId,
        sourceHash,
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
        addedAt: existing?.addedAt || new Date().toISOString(),
        source: 'calibre'
      };

      resultBooks.push(meta);
      if (existing) updated++;
      else added++;
    } catch (err) {
      errors.push(`${path.basename(filePath)}: ${err.message}`);
    }
  }

  return { added, updated, skipped, errors, books: resultBooks };
}

module.exports = {
  slugify,
  blocksToChunks,
  paginateChapters,
  parseBookFile,
  syncCalibreDirectory
};
