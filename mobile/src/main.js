import './styles.css';
import {
  loadAppData,
  saveSettings,
  saveProfiles,
  saveProfileState,
  saveBook,
  getBookContent,
  updateBookMeta,
  deleteBook,
  clearAudioCache,
  getAudioCacheCount
} from './db.js';
import { parseLocalFile, escapeHtml } from './parser.js';
import { getDeviceVoices, speakPassage, stopSpeaking, GEMINI_VOICES, EDGE_VOICES, isNativeEdgeAvailable, canPregenerateAudio, pregenPassage } from './tts.js';
import { getBookCacheStats, isPregenRunning, runPregenTasks, stopPregen } from './pregen.js';
import { syncGoogleDriveOnPhone } from './cloudSync.js';
import { initMobileCloudSync } from './firebaseSync.js';
import { initMobileAppUpdater } from './appUpdater.js';

let data = null;
let cloudSync = null;
let stepChunkHandler = null;
let deviceVoices = [];
let activeProfileId = localStorage.getItem('audioread_mobile_profile') || 'main';
let selectedNewAvatar = '🎧';
let assigningBookId = null;

let currentBook = null;
let currentBookContent = null;
let currentChapterIndex = 0;
let currentChunkIndex = 0;
let isPlaying = false;
let playLoopId = 0;
let readerFontSize = 1.08;
let autoScroll = true;
let pageViewMode = true;
let viewedChapterPage = 1;
let mobilePlayerMode = 'player';

const SPEED_OPTIONS = [0.75, 0.9, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];
const SLEEP_OPTIONS = [0, 15, 30, 45, 60, -1];
let sleepIdx = 0;
let sleepEndsAt = null;
let sleepTimer = null;

const libraryView = document.getElementById('libraryView');
const playerView = document.getElementById('playerView');
const miniPlayer = document.getElementById('miniPlayer');
const toastEl = document.getElementById('toast');

let toastTimer = null;
function showToast(msg, ms = 3200) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), ms);
}

function formatMins(mins) {
  if (!mins || mins < 1) return '< 1m';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function getProfileState() {
  const key = activeProfileId === 'all' ? (data.profiles[0]?.id || 'main') : activeProfileId;
  if (!data.profileState[key]) {
    data.profileState[key] = { progress: {}, bookmarks: {}, lastBookId: null };
  }
  return data.profileState[key];
}

function getBooksForProfile() {
  if (activeProfileId === 'all') return data.books;
  return data.books.filter(b => !b.profileIds || b.profileIds.includes(activeProfileId));
}

function updateProfilePill() {
  if (activeProfileId === 'all') {
    document.getElementById('activeProfileAvatar').textContent = '📚';
    document.getElementById('activeProfileName').textContent = 'All Books';
  } else {
    const p = data.profiles.find(x => x.id === activeProfileId) || data.profiles[0];
    activeProfileId = p.id;
    document.getElementById('activeProfileAvatar').textContent = p.avatar || '🎧';
    document.getElementById('activeProfileName').textContent = p.name;
  }
}

function renderLibrary() {
  const books = getBooksForProfile();
  const pState = getProfileState();
  const search = (document.getElementById('searchInput').value || '').toLowerCase().trim();
  const authorFilter = document.getElementById('authorFilter').value;
  const statusFilter = document.getElementById('statusFilter')?.value || '';

  const authorSel = document.getElementById('authorFilter');
  const authors = [...new Set(books.map(b => b.author).filter(Boolean))].sort();
  const prev = authorSel.value;
  authorSel.innerHTML = '<option value="">All Authors</option>' +
    authors.map(a => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('');
  if (authors.includes(prev)) authorSel.value = prev;

  const continueCard = document.getElementById('continueCard');
  const lastBook = books.find(b => b.id === pState.lastBookId);
  if (lastBook && !search && !authorFilter && !statusFilter) {
    const prog = pState.progress[lastBook.id] || { chapterIndex: 0, percent: 0 };
    const chTitle = lastBook.chaptersMeta?.[prog.chapterIndex]?.title || `Chapter ${prog.chapterIndex + 1}`;
    document.getElementById('continueTitle').textContent = lastBook.title;
    document.getElementById('continueAuthor').textContent = lastBook.author;
    document.getElementById('continueChapter').textContent = chTitle;
    document.getElementById('continueProgressBar').style.width = `${prog.finished ? 100 : (prog.percent || 0)}%`;
    document.getElementById('continuePercent').textContent = prog.finished ? '🏆 Finished' : `${prog.percent || 0}%`;
    const img = document.getElementById('continueCover');
    if (lastBook.coverUrl) { img.src = lastBook.coverUrl; img.classList.remove('hidden'); }
    else img.classList.add('hidden');
    continueCard.classList.remove('hidden');
  } else {
    continueCard.classList.add('hidden');
  }

  const filtered = books.filter(b => {
    if (authorFilter && b.author !== authorFilter) return false;
    if (search && !`${b.title} ${b.author}`.toLowerCase().includes(search)) return false;
    if (statusFilter) {
      const prog = pState.progress[b.id];
      const pct = prog?.percent || 0;
      const isFinished = Boolean(prog?.finished || pct >= 100);
      if (statusFilter === 'listening' && !(pct > 0 && !isFinished)) return false;
      if (statusFilter === 'finished' && !isFinished) return false;
      if (statusFilter === 'unstarted' && !(pct === 0 && !isFinished)) return false;
    }
    return true;
  });

  document.getElementById('libraryCount').textContent = `${filtered.length} book${filtered.length === 1 ? '' : 's'}`;
  const grid = document.getElementById('bookGrid');
  const empty = document.getElementById('emptyLibrary');

  if (filtered.length === 0) {
    grid.innerHTML = '';
    if (books.length > 0) {
      empty.querySelector('h3').textContent = 'No books match this filter';
      empty.querySelector('p').innerHTML = 'Switch Status back to <strong>All Status</strong> or clear your search.';
    } else {
      empty.querySelector('h3').textContent = 'Your mobile library is empty';
      empty.querySelector('p').innerHTML = 'Tap <strong>＋</strong> above to import <strong>.epub</strong>, <strong>.azw3</strong>, <strong>.mobi</strong>, <strong>.docx</strong>, or <strong>.txt</strong> books from your phone — or open <strong>⚙ Settings</strong> for Cloud Sync.';
    }
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');

  grid.innerHTML = filtered.map(b => {
    const prog = pState.progress[b.id];
    const isFinished = Boolean(prog?.finished || (prog?.percent || 0) >= 100);
    const pct = isFinished ? 100 : (prog?.percent || 0);
    const topLeftBadge = isFinished
      ? `<span class="book-finished-badge">🏆 Finished</span>`
      : `<span class="book-format-badge">${escapeHtml(b.format)}</span>`;
    const statusLabel = isFinished
      ? `<span class="book-status-finished">🏆 Finished</span>`
      : `<span>${pct > 0 ? `${pct}%` : 'New'}</span>`;
    const coverHtml = b.coverUrl
      ? `<img src="${escapeHtml(b.coverUrl)}" alt="${escapeHtml(b.title)}" loading="lazy" />`
      : `<div class="book-cover-placeholder">${escapeHtml(b.title)}</div>`;
    return `
      <article class="book-card ${isFinished ? 'is-finished' : ''}" data-book-id="${escapeHtml(b.id)}">
        <div class="book-cover-box">
          ${coverHtml}
          ${topLeftBadge}
          <button class="book-profile-btn" data-assign-book="${escapeHtml(b.id)}" title="Profiles">👤</button>
          <div class="book-play-overlay">▶</div>
        </div>
        <div class="book-card-body">
          <div class="book-title">${escapeHtml(b.title)}</div>
          <div class="book-author">${escapeHtml(b.author)}</div>
          <div class="book-meta-row">
            <span>${b.totalPages || 1}p • ~${formatMins(b.estimatedMinutes)}</span>
            ${statusLabel}
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
        </div>
      </article>
    `;
  }).join('');
}

async function openBook(bookId, autoPlay = false) {
  const book = data.books.find(b => b.id === bookId);
  if (!book) return;
  const content = await getBookContent(bookId);
  if (!content) { showToast('Book content missing.'); return; }

  const isSame = currentBook?.id === bookId;
  currentBook = book;
  currentBookContent = content;

  libraryView.classList.remove('active');
  playerView.classList.add('active');
  miniPlayer.classList.add('hidden');
  setMobilePlayerMode('player');

  document.getElementById('playerBookTitle').textContent = book.title;
  document.getElementById('playerBookAuthor').textContent = book.author;
  document.getElementById('runningBookTitle').textContent = book.title;

  const img = document.getElementById('playerCoverImg');
  const fb = document.getElementById('playerCoverFallback');
  if (book.coverUrl) { img.src = book.coverUrl; img.classList.remove('hidden'); fb.classList.add('hidden'); }
  else { img.classList.add('hidden'); fb.textContent = book.title; fb.classList.remove('hidden'); }

  if (!isSame) {
    const saved = getProfileState().progress[bookId] || { chapterIndex: 0, chunkIndex: 0 };
    currentChapterIndex = Math.min(saved.chapterIndex || 0, Math.max(0, content.chapters.length - 1));
    currentChunkIndex = saved.chunkIndex || 0;
    loadChapter(currentChapterIndex, currentChunkIndex, autoPlay);
  } else if (autoPlay && !isPlaying) {
    startPlaybackLoop();
  }
  updateFinishedButtonUI();
  updateMediaSession();
  refreshPregenStatsUI();
}

function getCurrentChapter() {
  return currentBookContent?.chapters?.[currentChapterIndex] || null;
}

function loadChapter(chIdx, chunkIdx = 0, autoPlay = false) {
  if (!currentBookContent) return;
  currentChapterIndex = Math.max(0, Math.min(chIdx, currentBookContent.chapters.length - 1));
  const ch = getCurrentChapter();
  currentChunkIndex = Math.max(0, Math.min(chunkIdx, ch.chunks.length - 1));
  viewedChapterPage = ch.chunks[currentChunkIndex]?.chapterPage || 1;

  document.getElementById('playerChapterTitle').textContent = ch.title;
  document.getElementById('readalongChapterTitle').textContent = ch.title;
  document.getElementById('runningChapterTitle').textContent = ch.title;
  document.getElementById('prevChapterBtn').disabled = currentChapterIndex === 0;
  document.getElementById('nextChapterBtn').disabled = currentChapterIndex >= currentBookContent.chapters.length - 1;

  renderTranscript();
  updatePassageUI();
  refreshPregenStatsUI();

  if (autoPlay) startPlaybackLoop();
  else stopPlayback();
}

function renderChunkHtml(c, idx) {
  const body = c.html || escapeHtml(c.text);
  const kindClass = `kind-${c.kind || 'paragraph'}${c.continued ? ' continued' : ''}`;
  return `<div class="chunk-item ${kindClass} ${idx === currentChunkIndex ? 'active' : ''}" data-chunk-idx="${idx}">${body}</div>`;
}

function renderTranscript() {
  const ch = getCurrentChapter();
  const container = document.getElementById('transcriptContainer');
  const footer = document.getElementById('bookPageFooter');
  if (!ch) { container.innerHTML = ''; return; }

  const totalChPages = ch.pageCount || 1;
  const totalBookPages = currentBookContent.totalPages || currentBook.totalPages || 1;

  if (pageViewMode) {
    viewedChapterPage = Math.max(1, Math.min(viewedChapterPage, totalChPages));
    const pageItems = ch.chunks
      .map((c, idx) => ({ c, idx }))
      .filter(x => (x.c.chapterPage || 1) === viewedChapterPage);
    const globalPage = pageItems[0]?.c?.page || ((ch.startPage || 1) + viewedChapterPage - 1);

    container.innerHTML = pageItems.map(x => renderChunkHtml(x.c, x.idx)).join('');
    footer.classList.remove('hidden');
    document.getElementById('readalongPageEyebrow').textContent = `PAGE ${globalPage} OF ${totalBookPages}`;
    document.getElementById('pageNumberFooter').textContent = `Page ${globalPage} of ${totalBookPages}`;
    document.getElementById('prevPageBtn').disabled = viewedChapterPage <= 1 && currentChapterIndex === 0;
    document.getElementById('nextPageBtn').disabled = viewedChapterPage >= totalChPages && currentChapterIndex >= currentBookContent.chapters.length - 1;
  } else {
    let lastP = null;
    const html = [];
    ch.chunks.forEach((c, idx) => {
      if (c.page && c.page !== lastP) { html.push(`<div class="scroll-page-divider">Page ${c.page}</div>`); lastP = c.page; }
      html.push(renderChunkHtml(c, idx));
    });
    container.innerHTML = html.join('');
    footer.classList.add('hidden');
    document.getElementById('readalongPageEyebrow').textContent = `PAGES ${ch.startPage || 1}–${ch.endPage || 1} OF ${totalBookPages}`;
  }
}

function updatePassageUI() {
  const ch = getCurrentChapter();
  if (!ch) return;
  const active = ch.chunks[currentChunkIndex];
  const totalBookPages = currentBookContent.totalPages || 1;
  const pageNum = active?.page || ch.startPage || 1;

  document.getElementById('passageIndicator').textContent = `Page ${pageNum} / ${totalBookPages} • #${currentChunkIndex + 1}`;
  document.getElementById('mobileSnippetText').textContent = active?.text || 'Tap Play to start listening...';

  if (pageViewMode && active?.chapterPage && active.chapterPage !== viewedChapterPage && autoScroll) {
    viewedChapterPage = active.chapterPage;
    renderTranscript();
  }

  document.querySelectorAll('.chunk-item').forEach(el => {
    const idx = parseInt(el.dataset.chunkIdx, 10);
    const on = idx === currentChunkIndex;
    el.classList.toggle('active', on);
    if (on && autoScroll) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  updateMiniPlayer();
}

function updatePlayButtons() {
  const icon = isPlaying ? '⏸' : '▶';
  document.getElementById('playPauseIcon').textContent = icon;
  document.getElementById('miniPlayBtn').textContent = icon;
  document.getElementById('dockPlayBtn').textContent = icon;
  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
    } catch { /* ignore */ }
  }
}

function updateFinishedButtonUI() {
  const btn = document.getElementById('toggleFinishedBtn');
  if (!btn || !currentBook) return;
  const prog = getProfileState().progress[currentBook.id];
  const isFinished = Boolean(prog?.finished || (prog?.percent || 0) >= 100);
  btn.textContent = isFinished ? '✓🏆' : '🏆';
  btn.title = isFinished ? 'Unmark Finished' : 'Mark as Finished';
}

function updateMediaSession() {
  if (!('mediaSession' in navigator) || !currentBook) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: getCurrentChapter()?.title || currentBook.title,
      artist: currentBook.author,
      album: currentBook.title,
      artwork: currentBook.coverUrl ? [{ src: currentBook.coverUrl, sizes: '512x512', type: 'image/png' }] : []
    });
    navigator.mediaSession.setActionHandler('play', () => { if (!isPlaying) startPlaybackLoop(); });
    navigator.mediaSession.setActionHandler('pause', () => { if (isPlaying) stopPlayback(); });
    if (stepChunkHandler) {
      navigator.mediaSession.setActionHandler('previoustrack', () => stepChunkHandler(-1));
      navigator.mediaSession.setActionHandler('nexttrack', () => stepChunkHandler(1));
    }
  } catch { /* ignore */ }
}

async function markBookFinished(finished = true) {
  if (!currentBook) return;
  const ps = getProfileState();
  const prev = ps.progress[currentBook.id] || { chapterIndex: currentChapterIndex, chunkIndex: currentChunkIndex, percent: 0 };
  if (finished) {
    ps.progress[currentBook.id] = {
      ...prev,
      percent: 100,
      finished: true,
      finishedAt: new Date().toISOString(),
      lastPlayedAt: new Date().toISOString()
    };
  } else {
    let before = 0;
    const chIdx = prev.chapterIndex || 0;
    const ckIdx = prev.chunkIndex || 0;
    if (currentBookContent?.chapters) {
      for (let i = 0; i < chIdx && i < currentBookContent.chapters.length; i++) {
        before += currentBookContent.chapters[i].chunks.length;
      }
    }
    const rawPct = currentBook.totalChunks > 0 ? Math.min(99, Math.round(((before + ckIdx) / currentBook.totalChunks) * 100)) : 0;
    ps.progress[currentBook.id] = {
      chapterIndex: chIdx,
      chunkIndex: ckIdx,
      percent: rawPct,
      finished: false,
      lastPlayedAt: new Date().toISOString()
    };
  }
  await saveProfileState(data.profileState);
  updateFinishedButtonUI();
  renderLibrary();
  cloudSync?.schedulePush();
}

async function persistProgress() {
  if (!currentBook || !currentBookContent) return;
  let before = 0;
  for (let i = 0; i < currentChapterIndex; i++) before += currentBookContent.chapters[i].chunks.length;
  const pct = currentBook.totalChunks > 0 ? Math.min(100, Math.round(((before + currentChunkIndex) / currentBook.totalChunks) * 100)) : 0;
  const ps = getProfileState();
  const prevFinished = Boolean(ps.progress[currentBook.id]?.finished);
  ps.progress[currentBook.id] = {
    chapterIndex: currentChapterIndex,
    chunkIndex: currentChunkIndex,
    percent: prevFinished ? 100 : pct,
    finished: prevFinished,
    ...(prevFinished && ps.progress[currentBook.id]?.finishedAt ? { finishedAt: ps.progress[currentBook.id].finishedAt } : {}),
    lastPlayedAt: new Date().toISOString()
  };
  ps.lastBookId = currentBook.id;
  await saveProfileState(data.profileState);
  cloudSync?.schedulePush();
}

async function stopPlayback() {
  playLoopId++;
  isPlaying = false;
  await stopSpeaking();
  document.getElementById('ttsStatusBar').classList.add('hidden');
  updatePlayButtons();
}

async function startPlaybackLoop() {
  const ch = getCurrentChapter();
  if (!ch) return;
  const myLoop = ++playLoopId;
  isPlaying = true;
  updatePlayButtons();
  updateMediaSession();

  while (myLoop === playLoopId && isPlaying) {
    const chapter = getCurrentChapter();
    const chunk = chapter?.chunks?.[currentChunkIndex];
    if (!chunk) break;

    updatePassageUI();
    await persistProgress();

    if (data.settings.engine === 'gemini') {
      document.getElementById('ttsStatusText').textContent = `Generating Gemini voice (${data.settings.geminiVoice})...`;
      document.getElementById('ttsStatusBar').classList.remove('hidden');
    } else if (data.settings.engine === 'edge' && isNativeEdgeAvailable()) {
      const edgeShort = String(data.settings.edgeVoice || 'en-US-AndrewNeural').replace(/^en-[A-Z]{2}-/, '').replace(/Neural$/, '');
      document.getElementById('ttsStatusText').textContent = `Streaming Edge voice (${edgeShort})...`;
      document.getElementById('ttsStatusBar').classList.remove('hidden');
    }

    try {
      if (canPregenerateAudio(data.settings)) {
        const next1 = chapter.chunks[currentChunkIndex + 1]?.text;
        if (next1) pregenPassage(next1, data.settings).catch(() => {});
        if (data.settings.engine === 'edge') {
          const next2 = chapter.chunks[currentChunkIndex + 2]?.text;
          if (next2) pregenPassage(next2, data.settings).catch(() => {});
        }
      }
      const completed = await speakPassage(chunk.text, data.settings);
      document.getElementById('ttsStatusBar').classList.add('hidden');
      if (!completed || myLoop !== playLoopId) break;
    } catch (err) {
      document.getElementById('ttsStatusBar').classList.add('hidden');
      isPlaying = false;
      updatePlayButtons();
      showToast(err.message, 4500);
      break;
    }

    // Advance to next passage or chapter
    if (currentChunkIndex + 1 < chapter.chunks.length) {
      currentChunkIndex++;
    } else if (currentChapterIndex + 1 < currentBookContent.chapters.length) {
      if (SLEEP_OPTIONS[sleepIdx] === -1) {
        sleepIdx = 0;
        updateSleepBtn();
        isPlaying = false;
        updatePlayButtons();
        showToast('🌙 Sleep timer: paused at end of chapter.');
        break;
      }
      currentChapterIndex++;
      currentChunkIndex = 0;
      const nextCh = getCurrentChapter();
      viewedChapterPage = 1;
      document.getElementById('playerChapterTitle').textContent = nextCh.title;
      document.getElementById('readalongChapterTitle').textContent = nextCh.title;
      document.getElementById('runningChapterTitle').textContent = nextCh.title;
      renderTranscript();
    } else {
      isPlaying = false;
      updatePlayButtons();
      await markBookFinished(true);
      showToast(`🏆 Finished "${currentBook.title}"!`, 4500);
      break;
    }
  }
}

function setMobilePlayerMode(mode) {
  mobilePlayerMode = mode;
  const layout = document.getElementById('playerLayout');
  layout.classList.toggle('mobile-mode-player', mode === 'player');
  layout.classList.toggle('mobile-mode-read', mode === 'read');
  document.getElementById('modePlayerBtn').classList.toggle('active', mode === 'player');
  document.getElementById('modeReadBtn').classList.toggle('active', mode === 'read');
  updateReadDockVisibility();
  if (mode === 'read') {
    setTimeout(() => document.querySelector('.chunk-item.active')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
  }
}

function updateReadDockVisibility() {
  const show = window.innerWidth <= 920 && playerView.classList.contains('active') && mobilePlayerMode === 'read';
  document.getElementById('readDock').classList.toggle('hidden', !show);
}

function updateMiniPlayer() {
  if (!currentBook || playerView.classList.contains('active')) {
    miniPlayer.classList.add('hidden');
    return;
  }
  document.getElementById('miniTitle').textContent = currentBook.title;
  document.getElementById('miniSub').textContent = getCurrentChapter()?.title || '';
  const mc = document.getElementById('miniCover');
  if (currentBook.coverUrl) { mc.src = currentBook.coverUrl; mc.classList.remove('hidden'); }
  else mc.classList.add('hidden');
  miniPlayer.classList.remove('hidden');
}

function updateSleepBtn() {
  const btn = document.getElementById('sleepBtn');
  const mins = SLEEP_OPTIONS[sleepIdx];
  if (mins === 0) { btn.textContent = '🌙 Off'; btn.classList.remove('active'); }
  else if (mins === -1) { btn.textContent = '🌙 End Ch'; btn.classList.add('active'); }
  else {
    const rem = Math.max(1, Math.ceil((sleepEndsAt - Date.now()) / 60000));
    btn.textContent = `🌙 ${rem}m`;
    btn.classList.add('active');
  }
}

function toggleMobileEngineSections(engine) {
  document.getElementById('deviceVoiceSection')?.classList.toggle('hidden', engine !== 'device');
  document.getElementById('edgeVoiceSection')?.classList.toggle('hidden', engine !== 'edge');
  document.getElementById('geminiVoiceSection')?.classList.toggle('hidden', engine !== 'gemini');
}

function updateSettingsUI() {
  const s = data.settings;
  const canEdge = isNativeEdgeAvailable();
  const edgeOpt = document.getElementById('edgeEngineOption');
  if (edgeOpt) {
    edgeOpt.classList.toggle('hidden', !canEdge);
    edgeOpt.disabled = !canEdge;
  }

  let activeEngine = s.engine || 'device';
  if (activeEngine === 'edge' && !canEdge) activeEngine = 'device';

  document.getElementById('engineSelect').value = activeEngine;
  toggleMobileEngineSections(activeEngine);

  const dvSel = document.getElementById('deviceVoiceSelect');
  dvSel.innerHTML = `<option value="-1">System Default English Voice</option>` +
    deviceVoices.map(v => `<option value="${v.index}" ${v.index === s.deviceVoiceIndex ? 'selected' : ''}>${escapeHtml(v.name)}</option>`).join('');

  const evSel = document.getElementById('edgeVoiceSelect');
  if (evSel) {
    evSel.innerHTML = EDGE_VOICES
      .map(v => `<option value="${v.id}" ${v.id === (s.edgeVoice || 'en-US-AndrewNeural') ? 'selected' : ''}>${escapeHtml(v.name)}</option>`).join('');
  }

  document.getElementById('geminiKeyInput').value = s.geminiApiKey || '';
  document.getElementById('geminiModelSelect').value = s.geminiModel || 'gemini-3.8-flash-tts';
  document.getElementById('geminiVoiceSelect').innerHTML = GEMINI_VOICES
    .map(v => `<option value="${v.id}" ${v.id === s.geminiVoice ? 'selected' : ''}>${escapeHtml(v.name)}</option>`).join('');
  document.getElementById('googleDriveUrlInput').value = s.googleDriveUrl || '';
  document.getElementById('speedBtn').textContent = `${(s.playbackRate || 1).toFixed(2).replace(/\.00$/, '.0')}x`;

  const quickBtn = document.getElementById('voiceQuickBtn');
  if (activeEngine === 'edge') {
    const edgeShort = String(s.edgeVoice || 'en-US-AndrewNeural').replace(/^en-[A-Z]{2}-/, '').replace(/Neural$/, '');
    quickBtn.textContent = `🎙 ${edgeShort}`;
  } else if (activeEngine === 'gemini') {
    quickBtn.textContent = `🎙 ${s.geminiVoice}`;
  } else {
    quickBtn.textContent = '🎙 Offline';
  }

  getAudioCacheCount().then(c => {
    document.getElementById('cacheCountText').textContent = `${c} cached clips`;
  });
}

async function ensurePregenEngineReady() {
  if (canPregenerateAudio(data.settings)) return true;
  if (isNativeEdgeAvailable()) {
    const ok = confirm('On-Device voices already play instantly offline. Switch Voice Engine to free Microsoft Edge Neural AI voices so you can pre-generate audiobook audio?');
    if (!ok) return false;
    data.settings.engine = 'edge';
    await saveSettings(data.settings);
    updateSettingsUI();
    cloudSync?.schedulePush();
    return true;
  }
  showToast('On-Device voices already play offline. Use the Android app (Edge Neural) or add a Gemini API Key in Settings to pre-generate AI audio.', 5200);
  return false;
}

let statsRefreshSeq = 0;
async function refreshPregenStatsUI() {
  const statsEl = document.getElementById('pregenStatsText');
  if (!statsEl || !currentBookContent) return;
  const seq = ++statsRefreshSeq;
  if (!canPregenerateAudio(data.settings)) {
    statsEl.textContent = isNativeEdgeAvailable()
      ? 'Tap ⚡ Chapter or Full Book to build Edge Neural audio'
      : 'On-Device voice • plays offline (or add Gemini key)';
    return;
  }
  const stats = await getBookCacheStats(currentBookContent, currentChapterIndex, data.settings);
  if (seq !== statsRefreshSeq || !stats.supported) return;
  if (stats.bookTotal > 0 && stats.bookCached >= stats.bookTotal) {
    statsEl.textContent = `🏆 Full book cached offline (${stats.bookCached}/${stats.bookTotal} clips)`;
  } else {
    statsEl.textContent = `Ch. ${currentChapterIndex + 1}: ${stats.chCached}/${stats.chTotal} • Book: ${stats.bookCached}/${stats.bookTotal} cached`;
  }
}

function setPregenButtonsBusy(busy) {
  const chBtn = document.getElementById('pregenChapterBtn');
  const bkBtn = document.getElementById('pregenBookBtn');
  const allBtn = document.getElementById('pregenAllBooksBtn');
  const stopAllBtn = document.getElementById('stopAllPregenBtn');
  const wrap = document.getElementById('pregenProgressWrap');
  const cacheStatus = document.getElementById('cachePregenStatus');

  if (chBtn) chBtn.disabled = busy;
  if (bkBtn) bkBtn.disabled = busy;
  if (allBtn) allBtn.disabled = busy;
  stopAllBtn?.classList.toggle('hidden', !busy);
  wrap?.classList.toggle('hidden', !busy);
  cacheStatus?.classList.toggle('hidden', !busy);
}

async function executePregenJob({ tasks, label, emptyMessage }) {
  if (isPregenRunning()) {
    showToast('Audio generation is already running. Tap Stop first.');
    return;
  }
  if (!(await ensurePregenEngineReady())) return;
  if (!tasks.length) {
    showToast(emptyMessage || 'Nothing to generate.');
    return;
  }

  setPregenButtonsBusy(true);
  const barEl = document.getElementById('pregenProgressBar');
  const labelEl = document.getElementById('pregenStatusLabel');
  const cacheStatusEl = document.getElementById('cachePregenStatus');
  if (barEl) barEl.style.width = '0%';
  if (labelEl) labelEl.textContent = `Preparing ${label}...`;
  if (cacheStatusEl) cacheStatusEl.textContent = `⏳ Preparing ${label}...`;

  try {
    await runPregenTasks({
      tasks,
      label,
      settings: data.settings,
      onProgress: (p) => {
        if (barEl) barEl.style.width = `${p.percent}%`;
        const msg = `${p.label}: ${p.done}/${p.total} (${p.percent}%)${p.failed ? ` • ${p.failed} err` : ''}`;
        if (labelEl) labelEl.textContent = msg;
        if (cacheStatusEl) cacheStatusEl.textContent = `⏳ ${msg}`;
      },
      onComplete: (res) => {
        setPregenButtonsBusy(false);
        updateSettingsUI();
        refreshPregenStatsUI();
        if (res.stoppedOnError) {
          showToast(`Stopped: ${res.stoppedOnError}`, 5200);
        } else if (res.aborted) {
          showToast(`Stopped (${res.generated} new, ${res.skipped} cached).`, 3800);
        } else if (res.generated === 0 && res.skipped > 0) {
          showToast(`✅ Already 100% cached (${res.skipped} clips ready offline)!`, 3600);
        } else {
          showToast(`⚡ Cached ${res.generated} new clips (${res.skipped} already cached)!`, 4500);
        }
      }
    });
  } catch (err) {
    setPregenButtonsBusy(false);
    showToast(err.message || 'Audio generation failed.', 4500);
  }
}

async function startChapterPregen(chIdx = currentChapterIndex) {
  if (!currentBook || !currentBookContent) return;
  const ch = currentBookContent.chapters?.[chIdx];
  if (!ch) return;
  const tasks = (ch.chunks || []).map(c => ({
    text: c.text,
    chapterTitle: ch.title,
    bookTitle: currentBook.title
  }));
  await executePregenJob({
    tasks,
    label: `Ch. ${chIdx + 1}`,
    emptyMessage: 'This chapter has no readable text.'
  });
}

async function startBookPregen() {
  if (!currentBook || !currentBookContent) return;
  const tasks = [];
  for (const ch of currentBookContent.chapters || []) {
    for (const c of ch.chunks || []) {
      tasks.push({ text: c.text, chapterTitle: ch.title, bookTitle: currentBook.title });
    }
  }
  await executePregenJob({
    tasks,
    label: currentBook.title.slice(0, 22),
    emptyMessage: 'This book has no readable text.'
  });
}

async function startAllBooksPregen() {
  const books = getBooksForProfile();
  if (!books.length) {
    showToast('Import at least one book first.');
    return;
  }
  const tasks = [];
  for (const b of books) {
    const content = await getBookContent(b.id);
    for (const ch of content?.chapters || []) {
      for (const c of ch.chunks || []) {
        tasks.push({ text: c.text, chapterTitle: ch.title, bookTitle: b.title });
      }
    }
  }
  await executePregenJob({
    tasks,
    label: 'All Books',
    emptyMessage: 'No readable passages found in your library.'
  });
}

function openModal(id) { document.getElementById(id).classList.remove('hidden'); }
function closeModal(id) { document.getElementById(id).classList.add('hidden'); }

async function boot() {
  data = await loadAppData();
  deviceVoices = await getDeviceVoices();
  updateProfilePill();
  updateSettingsUI();
  renderLibrary();

  const setBookSourceTab = (mode) => {
    const isGoogle = mode === 'google';
    document.getElementById('sourceTabGoogle')?.classList.toggle('active', isGoogle);
    document.getElementById('sourceTabLocal')?.classList.toggle('active', !isGoogle);
    document.getElementById('bookSourceGooglePane')?.classList.toggle('hidden', !isGoogle);
    document.getElementById('bookSourceLocalPane')?.classList.toggle('hidden', isGoogle);
  };

  cloudSync = initMobileCloudSync({
    getData: () => data,
    onMergedData: () => {
      updateProfilePill();
      updateSettingsUI();
      renderLibrary();
      updateFinishedButtonUI();
    },
    onAuthProviderChange: setBookSourceTab,
    showToast
  });

  initMobileAppUpdater({
    showToast,
    openSettingsModal: () => {
      updateSettingsUI();
      openModal('settingsModal');
    }
  });

  document.getElementById('sourceTabGoogle')?.addEventListener('click', () => setBookSourceTab('google'));
  document.getElementById('sourceTabLocal')?.addEventListener('click', () => setBookSourceTab('local'));
  document.getElementById('chooseLocalBooksBtn')?.addEventListener('click', () => {
    document.getElementById('importBookInput')?.click();
  });
  document.getElementById('cloudSyncBadge')?.addEventListener('click', () => {
    updateSettingsUI();
    openModal('settingsModal');
  });

  // Import local files from phone storage
  document.getElementById('importBookInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    let added = 0;
    for (const file of files) {
      showToast(`Importing ${file.name}...`, 4000);
      try {
        const parsed = await parseLocalFile(file);
        const bookId = `book-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const totalChunks = parsed.chapters.reduce((s, c) => s + c.chunks.length, 0);
        const estimatedMinutes = parsed.chapters.reduce((s, c) => s + c.estimatedMinutes, 0);
        const meta = {
          id: bookId,
          profileIds: [activeProfileId === 'all' ? (data.profiles[0]?.id || 'main') : activeProfileId],
          title: parsed.title,
          author: parsed.author,
          coverUrl: parsed.coverUrl,
          format: parsed.format,
          chapterCount: parsed.chapters.length,
          totalPages: parsed.totalPages,
          totalChunks,
          estimatedMinutes,
          chaptersMeta: parsed.chapters.map(ch => ({
            index: ch.index, title: ch.title, chunkCount: ch.chunks.length,
            startPage: ch.startPage, endPage: ch.endPage, pageCount: ch.pageCount, estimatedMinutes: ch.estimatedMinutes
          })),
          addedAt: new Date().toISOString()
        };
        await saveBook(meta, parsed.chapters, parsed.totalPages);
        data.books.push(meta);
        added++;
      } catch (err) {
        showToast(`${file.name}: ${err.message}`, 4500);
      }
    }
    data.books.sort((a, b) => a.title.localeCompare(b.title));
    renderLibrary();
    if (added > 0) showToast(`✅ Imported ${added} book${added === 1 ? '' : 's'} onto your phone!`);
    e.target.value = '';
  });

  // Playback controls
  const togglePlay = () => { if (isPlaying) stopPlayback(); else startPlaybackLoop(); };
  document.getElementById('playPauseBtn').addEventListener('click', togglePlay);
  document.getElementById('miniPlayBtn').addEventListener('click', togglePlay);
  document.getElementById('dockPlayBtn').addEventListener('click', togglePlay);

  const stepChunk = (d) => {
    const ch = getCurrentChapter();
    if (!ch) return;
    const next = currentChunkIndex + d;
    if (next >= 0 && next < ch.chunks.length) {
      currentChunkIndex = next;
      updatePassageUI();
      if (isPlaying) startPlaybackLoop();
    } else if (d > 0 && currentChapterIndex + 1 < currentBookContent.chapters.length) {
      loadChapter(currentChapterIndex + 1, 0, isPlaying);
    } else if (d < 0 && currentChapterIndex > 0) {
      loadChapter(currentChapterIndex - 1, 0, isPlaying);
    }
  };
  stepChunkHandler = stepChunk;
  document.getElementById('toggleFinishedBtn')?.addEventListener('click', async () => {
    if (!currentBook) return;
    const prog = getProfileState().progress[currentBook.id];
    const currentlyFinished = Boolean(prog?.finished || (prog?.percent || 0) >= 100);
    await markBookFinished(!currentlyFinished);
    showToast(!currentlyFinished
      ? `🏆 Marked "${currentBook.title}" as Finished!`
      : `↩ Unmarked "${currentBook.title}" as Finished.`);
  });
  document.getElementById('prevChunkBtn').addEventListener('click', () => stepChunk(-1));
  document.getElementById('nextChunkBtn').addEventListener('click', () => stepChunk(1));
  document.getElementById('miniPrevBtn').addEventListener('click', () => stepChunk(-1));
  document.getElementById('miniNextBtn').addEventListener('click', () => stepChunk(1));
  document.getElementById('dockPrevBtn').addEventListener('click', () => stepChunk(-1));
  document.getElementById('dockNextBtn').addEventListener('click', () => stepChunk(1));
  document.getElementById('prevChapterQuickBtn').addEventListener('click', () => loadChapter(currentChapterIndex - 1, 0, isPlaying));
  document.getElementById('nextChapterQuickBtn').addEventListener('click', () => loadChapter(currentChapterIndex + 1, 0, isPlaying));
  document.getElementById('prevChapterBtn').addEventListener('click', () => loadChapter(currentChapterIndex - 1, 0, isPlaying));
  document.getElementById('nextChapterBtn').addEventListener('click', () => loadChapter(currentChapterIndex + 1, 0, isPlaying));

  document.getElementById('speedBtn').addEventListener('click', async () => {
    const cur = data.settings.playbackRate || 1.0;
    const next = SPEED_OPTIONS[(SPEED_OPTIONS.indexOf(cur) + 1) % SPEED_OPTIONS.length];
    data.settings.playbackRate = next;
    await saveSettings(data.settings);
    updateSettingsUI();
    if (isPlaying) startPlaybackLoop();
  });

  document.getElementById('sleepBtn').addEventListener('click', () => {
    sleepIdx = (sleepIdx + 1) % SLEEP_OPTIONS.length;
    clearInterval(sleepTimer);
    sleepEndsAt = null;
    const mins = SLEEP_OPTIONS[sleepIdx];
    if (mins > 0) {
      sleepEndsAt = Date.now() + mins * 60000;
      sleepTimer = setInterval(() => {
        if (Date.now() >= sleepEndsAt) {
          clearInterval(sleepTimer);
          sleepIdx = 0;
          stopPlayback();
          updateSleepBtn();
          showToast('🌙 Sleep timer paused playback.');
        } else updateSleepBtn();
      }, 15000);
    }
    updateSleepBtn();
  });

  document.getElementById('addBookmarkBtn').addEventListener('click', async () => {
    const ch = getCurrentChapter();
    if (!currentBook || !ch) return;
    const ps = getProfileState();
    if (!ps.bookmarks[currentBook.id]) ps.bookmarks[currentBook.id] = [];
    ps.bookmarks[currentBook.id].unshift({
      id: `bm-${Date.now()}`,
      chapterIndex: currentChapterIndex,
      chunkIndex: currentChunkIndex,
      chapterTitle: ch.title,
      snippet: (ch.chunks[currentChunkIndex]?.text || '').slice(0, 120)
    });
    await saveProfileState(data.profileState);
    cloudSync?.schedulePush();
    showToast('🔖 Bookmark saved!');
  });

  // Read-Along controls & swipe
  document.getElementById('modePlayerBtn').addEventListener('click', () => setMobilePlayerMode('player'));
  document.getElementById('modeReadBtn').addEventListener('click', () => setMobilePlayerMode('read'));
  document.getElementById('mobileSnippetCard').addEventListener('click', () => setMobilePlayerMode('read'));
  document.getElementById('pageModeToggleBtn').addEventListener('click', () => {
    pageViewMode = !pageViewMode;
    const btn = document.getElementById('pageModeToggleBtn');
    btn.classList.toggle('active', pageViewMode);
    btn.textContent = pageViewMode ? '📖 Pages' : '📜 Scroll';
    renderTranscript();
  });
  const turnPage = (d) => {
    const ch = getCurrentChapter();
    if (!ch) return;
    const next = viewedChapterPage + d;
    if (next >= 1 && next <= (ch.pageCount || 1)) {
      viewedChapterPage = next;
      renderTranscript();
    } else if (d > 0 && currentChapterIndex + 1 < currentBookContent.chapters.length) {
      loadChapter(currentChapterIndex + 1, 0, isPlaying);
    } else if (d < 0 && currentChapterIndex > 0) {
      loadChapter(currentChapterIndex - 1, 0, false);
      viewedChapterPage = getCurrentChapter().pageCount || 1;
      renderTranscript();
    }
  };
  document.getElementById('prevPageBtn').addEventListener('click', () => turnPage(-1));
  document.getElementById('nextPageBtn').addEventListener('click', () => turnPage(1));
  document.getElementById('fontDownBtn').addEventListener('click', () => {
    readerFontSize = Math.max(0.85, +(readerFontSize - 0.1).toFixed(2));
    document.documentElement.style.setProperty('--reader-size', `${readerFontSize}rem`);
  });
  document.getElementById('fontUpBtn').addEventListener('click', () => {
    readerFontSize = Math.min(1.6, +(readerFontSize + 0.1).toFixed(2));
    document.documentElement.style.setProperty('--reader-size', `${readerFontSize}rem`);
  });
  document.getElementById('autoScrollBtn').addEventListener('click', () => {
    autoScroll = !autoScroll;
    document.getElementById('autoScrollBtn').classList.toggle('active', autoScroll);
  });
  document.getElementById('transcriptContainer').addEventListener('click', (e) => {
    const item = e.target.closest('.chunk-item');
    if (!item) return;
    currentChunkIndex = parseInt(item.dataset.chunkIdx, 10);
    updatePassageUI();
    startPlaybackLoop();
  });

  // Navigation
  const goHome = () => {
    playerView.classList.remove('active');
    libraryView.classList.add('active');
    renderLibrary();
    updateMiniPlayer();
    updateReadDockVisibility();
  };
  document.getElementById('backToLibraryBtn').addEventListener('click', goHome);
  document.getElementById('brandHomeBtn').addEventListener('click', goHome);
  document.getElementById('miniPlayerOpen').addEventListener('click', () => { if (currentBook) openBook(currentBook.id, false); });
  document.getElementById('continuePlayBtn').addEventListener('click', () => { const id = getProfileState().lastBookId; if (id) openBook(id, true); });
  document.getElementById('searchInput').addEventListener('input', renderLibrary);
  document.getElementById('authorFilter').addEventListener('change', renderLibrary);
  document.getElementById('statusFilter')?.addEventListener('change', renderLibrary);
  window.addEventListener('resize', updateReadDockVisibility);

  document.getElementById('bookGrid').addEventListener('click', (e) => {
    const ab = e.target.closest('[data-assign-book]');
    if (ab) { e.stopPropagation(); openAssignModal(ab.dataset.assignBook); return; }
    const card = e.target.closest('.book-card');
    if (card) openBook(card.dataset.bookId, false);
  });
  document.getElementById('playerProfilesBtn').addEventListener('click', () => { if (currentBook) openAssignModal(currentBook.id); });
  document.getElementById('deleteBookBtn').addEventListener('click', async () => {
    if (!currentBook || !confirm(`Delete "${currentBook.title}" from your phone?`)) return;
    await stopPlayback();
    await deleteBook(currentBook.id);
    data.books = data.books.filter(b => b.id !== currentBook.id);
    currentBook = null;
    goHome();
    showToast('Book deleted.');
  });

  // Chapters & Bookmarks
  const openChModal = async () => {
    if (!currentBook) return;
    let stats = null;
    try {
      stats = await getBookCacheStats(currentBookContent, currentChapterIndex, data.settings);
    } catch {
      stats = null;
    }
    document.getElementById('chaptersList').innerHTML = (currentBook.chaptersMeta || []).map(ch => {
      const st = stats?.supported ? stats.perChapter?.[ch.index] : null;
      const isReady = st && st.total > 0 && st.cached >= st.total;
      const badgeHtml = st
        ? `<span class="ch-cache-badge ${isReady ? 'ready' : ''}">${isReady ? '⚡ Ready' : `${st.cached}/${st.total}`}</span>`
        : '';
      const pregenBtnHtml = isReady
        ? ''
        : `<button type="button" class="ch-pregen-btn" data-pregen-ch="${ch.index}" title="Generate chapter audio">⚡</button>`;
      return `
      <div class="drawer-item ${ch.index === currentChapterIndex ? 'active' : ''}" data-jump-ch="${ch.index}">
        <div style="min-width:0;">
          <div class="drawer-item-title">${escapeHtml(ch.title)}</div>
          <div class="drawer-item-sub">p. ${ch.startPage || 1}–${ch.endPage || 1} • ~${formatMins(ch.estimatedMinutes)}</div>
        </div>
        <div class="drawer-item-actions">
          ${badgeHtml}
          ${pregenBtnHtml}
          <span>›</span>
        </div>
      </div>
    `;
    }).join('');
    const bms = getProfileState().bookmarks[currentBook.id] || [];
    document.getElementById('bookmarksList').innerHTML = bms.length
      ? bms.map(bm => `<div class="drawer-item" data-bm-ch="${bm.chapterIndex}" data-bm-ck="${bm.chunkIndex}"><div><div class="drawer-item-title">${escapeHtml(bm.chapterTitle)}</div><div class="drawer-item-sub">"${escapeHtml(bm.snippet)}..."</div></div></div>`).join('')
      : '<div class="muted-sm" style="padding:18px;text-align:center;">No bookmarks yet.</div>';
    openModal('chaptersModal');
  };
  document.getElementById('openChaptersBtn').addEventListener('click', openChModal);
  document.getElementById('chapterPillBtn').addEventListener('click', openChModal);
  document.querySelectorAll('.tab-btn').forEach(btn => btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(btn.dataset.tab).classList.add('active');
  }));
  document.getElementById('chaptersList').addEventListener('click', (e) => {
    const pgBtn = e.target.closest('[data-pregen-ch]');
    if (pgBtn) {
      e.stopPropagation();
      const chIdx = parseInt(pgBtn.dataset.pregenCh, 10);
      closeModal('chaptersModal');
      startChapterPregen(chIdx);
      return;
    }
    const it = e.target.closest('[data-jump-ch]');
    if (!it) return;
    closeModal('chaptersModal');
    loadChapter(parseInt(it.dataset.jumpCh, 10), 0, isPlaying);
  });
  document.getElementById('bookmarksList').addEventListener('click', (e) => {
    const it = e.target.closest('[data-bm-ch]');
    if (!it) return;
    closeModal('chaptersModal');
    loadChapter(parseInt(it.dataset.bmCh, 10), parseInt(it.dataset.bmCk, 10), true);
  });

  // Profiles & Book Assignment
  function openProfiles() {
    const cards = data.profiles.map(p => {
      const cnt = data.books.filter(b => !b.profileIds || b.profileIds.includes(p.id)).length;
      return `<div class="profile-card ${activeProfileId === p.id ? 'active' : ''}" data-sel-prof="${p.id}">
        <div class="profile-card-avatar">${escapeHtml(p.avatar || '🎧')}</div>
        <div class="profile-card-name">${escapeHtml(p.name)}</div>
        <div class="profile-card-count">${cnt} books</div>
      </div>`;
    });
    cards.push(`<div class="profile-card ${activeProfileId === 'all' ? 'active' : ''}" data-sel-prof="all"><div class="profile-card-avatar">📚</div><div class="profile-card-name">All Books</div><div class="profile-card-count">${data.books.length} total</div></div>`);
    document.getElementById('profilesList').innerHTML = cards.join('');
    openModal('profilesModal');
  }
  function openAssignModal(bookId) {
    const b = data.books.find(x => x.id === bookId);
    if (!b) return;
    assigningBookId = bookId;
    document.getElementById('assignBookTitle').textContent = b.title;
    const set = new Set(b.profileIds || [data.profiles[0].id]);
    document.getElementById('assignProfilesList').innerHTML = data.profiles.map(p => `
      <label class="assign-row"><span class="assign-row-left"><span>${escapeHtml(p.avatar)}</span><span>${escapeHtml(p.name)}</span></span><input type="checkbox" value="${p.id}" ${set.has(p.id) ? 'checked' : ''} /></label>
    `).join('');
    openModal('assignBookModal');
  }
  document.getElementById('profileSwitcherBtn').addEventListener('click', openProfiles);
  document.getElementById('profilesList').addEventListener('click', (e) => {
    const c = e.target.closest('[data-sel-prof]');
    if (!c) return;
    activeProfileId = c.dataset.selProf;
    localStorage.setItem('audioread_mobile_profile', activeProfileId);
    updateProfilePill();
    closeModal('profilesModal');
    goHome();
  });
  document.getElementById('avatarPicker').addEventListener('click', (e) => {
    const b = e.target.closest('[data-emoji]');
    if (!b) return;
    selectedNewAvatar = b.dataset.emoji;
    document.querySelectorAll('#avatarPicker .emoji-opt').forEach(x => x.classList.toggle('active', x === b));
  });
  document.getElementById('createProfileBtn').addEventListener('click', async () => {
    const name = document.getElementById('newProfileName').value.trim();
    if (!name) return;
    const prof = { id: `prof-${Date.now()}`, name, avatar: selectedNewAvatar, createdAt: new Date().toISOString() };
    data.profiles.push(prof);
    await saveProfiles(data.profiles);
    activeProfileId = prof.id;
    localStorage.setItem('audioread_mobile_profile', activeProfileId);
    document.getElementById('newProfileName').value = '';
    updateProfilePill();
    closeModal('profilesModal');
    goHome();
    cloudSync?.schedulePush();
    showToast(`✅ Created "${name}"!`);
  });
  document.getElementById('saveAssignProfilesBtn').addEventListener('click', async () => {
    const b = data.books.find(x => x.id === assigningBookId);
    if (!b) return;
    b.profileIds = Array.from(document.querySelectorAll('#assignProfilesList input:checked')).map(i => i.value);
    await updateBookMeta(b);
    closeModal('assignBookModal');
    renderLibrary();
    cloudSync?.schedulePush();
    showToast('✅ Saved book profiles!');
  });

  // Settings Modal
  const openSettingsWithFreshVoices = async () => {
    deviceVoices = await getDeviceVoices();
    updateSettingsUI();
    openModal('settingsModal');
  };
  document.getElementById('openSettingsBtn').addEventListener('click', openSettingsWithFreshVoices);
  document.getElementById('voiceQuickBtn').addEventListener('click', openSettingsWithFreshVoices);
  document.getElementById('engineSelect').addEventListener('change', (e) => {
    toggleMobileEngineSections(e.target.value);
  });
  document.getElementById('testVoiceBtn').addEventListener('click', async () => {
    const chosenIdx = parseInt(document.getElementById('deviceVoiceSelect').value, 10);
    const chosenVoiceObj = deviceVoices.find(v => v.index === chosenIdx);
    const tmpSettings = {
      ...data.settings,
      engine: document.getElementById('engineSelect').value,
      edgeVoice: document.getElementById('edgeVoiceSelect')?.value || 'en-US-AndrewNeural',
      deviceVoiceIndex: chosenIdx,
      deviceVoiceLang: chosenVoiceObj?.lang || 'en-US',
      geminiApiKey: document.getElementById('geminiKeyInput').value.trim(),
      geminiModel: document.getElementById('geminiModelSelect').value,
      geminiVoice: document.getElementById('geminiVoiceSelect').value
    };
    try {
      await stopSpeaking();
      await speakPassage('Hello! Your standalone AudioRead mobile library is ready for listening.', tmpSettings);
    } catch (err) {
      showToast(err.message, 4500);
    }
  });
  document.getElementById('saveSettingsBtn').addEventListener('click', async () => {
    const chosenIdx = parseInt(document.getElementById('deviceVoiceSelect').value, 10);
    const chosenVoiceObj = deviceVoices.find(v => v.index === chosenIdx);
    data.settings.engine = document.getElementById('engineSelect').value;
    data.settings.edgeVoice = document.getElementById('edgeVoiceSelect')?.value || 'en-US-AndrewNeural';
    data.settings.deviceVoiceIndex = chosenIdx;
    data.settings.deviceVoiceLang = chosenVoiceObj?.lang || 'en-US';
    data.settings.geminiApiKey = document.getElementById('geminiKeyInput').value.trim();
    data.settings.geminiModel = document.getElementById('geminiModelSelect').value;
    data.settings.geminiVoice = document.getElementById('geminiVoiceSelect').value;
    data.settings.googleDriveUrl = document.getElementById('googleDriveUrlInput').value.trim();
    await saveSettings(data.settings);
    updateSettingsUI();
    refreshPregenStatsUI();
    closeModal('settingsModal');
    cloudSync?.schedulePush();
    showToast('✅ Settings saved!');
  });
  document.getElementById('syncGdriveBtn').addEventListener('click', async () => {
    const url = document.getElementById('googleDriveUrlInput').value.trim();
    if (!url) { showToast('Paste a Google Drive folder URL first.'); return; }
    data.settings.googleDriveUrl = url;
    await saveSettings(data.settings);
    try {
      const res = await syncGoogleDriveOnPhone(url, data.books, activeProfileId, (msg) => showToast(msg, 3000), data.settings.geminiApiKey);
      for (const item of res.imported) {
        await saveBook(item.meta, item.chapters, item.totalPages);
        data.books.push(item.meta);
      }
      data.books.sort((a, b) => a.title.localeCompare(b.title));
      renderLibrary();
      showToast(`☁️ Synced ${res.imported.length} new books (${res.skipped} skipped)!`, 4500);
    } catch (err) {
      showToast(err.message, 5000);
    }
  });
  document.getElementById('pregenChapterBtn')?.addEventListener('click', () => startChapterPregen(currentChapterIndex));
  document.getElementById('pregenBookBtn')?.addEventListener('click', () => startBookPregen());
  document.getElementById('cancelPregenBtn')?.addEventListener('click', () => { stopPregen(); showToast('Stopping generation...'); });
  document.getElementById('pregenAllBooksBtn')?.addEventListener('click', () => startAllBooksPregen());
  document.getElementById('stopAllPregenBtn')?.addEventListener('click', () => { stopPregen(); showToast('Stopping generation...'); });

  document.getElementById('clearCacheBtn').addEventListener('click', async () => {
    await clearAudioCache();
    updateSettingsUI();
    refreshPregenStatsUI();
    showToast('Audio cache cleared.');
  });

  document.querySelectorAll('.close-modal').forEach(b => b.addEventListener('click', () => closeModal(b.dataset.close)));
  document.querySelectorAll('.modal-backdrop').forEach(bg => bg.addEventListener('click', (e) => { if (e.target === bg) bg.classList.add('hidden'); }));
}

boot();

// Register offline Service Worker when running as web PWA (not inside native Capacitor)
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
