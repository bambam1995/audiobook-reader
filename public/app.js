(() => {
  // --- Application State ---
  let appState = null;
  let allVoices = [];
  let allEdgeVoices = [];
  let activeProfileId = localStorage.getItem('audioread_profile') || '';
  let selectedNewAvatar = '🎧';
  let assigningBookId = null;
  let currentBook = null;
  let currentChapterIndex = 0;
  let currentChapterData = null;
  let currentChunkIndex = 0;
  let isPlaying = false;
  let isLoadingAudio = false;
  let pausedAt = null;
  let readerFontSize = 1.08;
  let autoScroll = true;
  let pageViewMode = true; // true = Kindle Book Page view, false = Continuous Scroll
  let viewedChapterPage = 1; // 1-based page inside current chapter
  let activePregenJobId = null;
  let pregenPollTimer = null;

  // Sleep timer state
  const SLEEP_OPTIONS = [0, 15, 30, 45, 60, -1]; // -1 = End of Chapter
  let sleepOptionIdx = 0;
  let sleepEndsAt = null;
  let sleepInterval = null;

  // Speed options
  const SPEED_OPTIONS = [0.75, 0.9, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];

  // Prefetch & Gapless Double-Buffer cache (URL -> Blob)
  const prefetchedKeys = new Set();
  const preloadedBlobs = new Map();
  let libraryQueuePoll = null;

  // DOM refs
  const audioEl = document.getElementById('audioEl');
  const libraryView = document.getElementById('libraryView');
  const playerView = document.getElementById('playerView');
  const miniPlayer = document.getElementById('miniPlayer');
  const toastEl = document.getElementById('toast');

  // --- Utilities ---
  let toastTimer = null;
  function showToast(msg, duration = 3000) {
    toastEl.textContent = msg;
    toastEl.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add('hidden'), duration);
  }

  function formatTime(secs) {
    if (!Number.isFinite(secs) || secs < 0) return '0:00';
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  function formatDurationMins(mins) {
    if (!mins || mins < 1) return '< 1m';
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    if (!res.ok) {
      let msg = `Request failed (${res.status})`;
      try {
        const j = await res.json();
        if (j.error) msg = j.error;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res.json();
  }

  // --- Load Initial State ---
  async function loadState() {
    const q = activeProfileId ? `?profileId=${encodeURIComponent(activeProfileId)}` : '';
    appState = await api(`/api/state${q}`);
    activeProfileId = appState.activeProfileId || appState.profiles?.[0]?.id || 'main';
    localStorage.setItem('audioread_profile', activeProfileId);
    allVoices = [...(appState.voices || [])];
    allEdgeVoices = [...(appState.edgeVoices || [])];
    autoScroll = appState.settings.autoScroll !== false;
    audioEl.playbackRate = appState.settings.playbackRate || 1.0;

    const verEl = document.getElementById('appVersionBadge');
    const settingsVerEl = document.getElementById('settingsVersionBadge');
    if (appState.appVersion) {
      if (verEl) verEl.textContent = `v${appState.appVersion}`;
      if (settingsVerEl) settingsVerEl.textContent = `v${appState.appVersion}`;
    }

    updateProfilePill();
    updateHeaderStatus();
    populateSettingsUI();
    renderLibrary();
    updateMiniPlayer();
  }
  window.__audioreadReloadState = loadState;

  function updateProfilePill() {
    const avatarEl = document.getElementById('activeProfileAvatar');
    const nameEl = document.getElementById('activeProfileName');
    if (!avatarEl || !nameEl) return;
    if (activeProfileId === 'all') {
      avatarEl.textContent = '📚';
      nameEl.textContent = 'All Books';
    } else {
      const prof = (appState.profiles || []).find(p => p.id === activeProfileId) || appState.profiles?.[0];
      avatarEl.textContent = prof?.avatar || '🎧';
      nameEl.textContent = prof?.name || 'Main Library';
    }
  }

  function getBooksForActiveProfile() {
    const books = appState.books || [];
    if (activeProfileId === 'all') return books;
    return books.filter(b => Array.isArray(b.profileIds) && b.profileIds.includes(activeProfileId));
  }

  function getActiveVoiceShortName() {
    const s = appState.settings;
    if ((s.engine || 'edge') === 'edge') {
      const found = allEdgeVoices.find(v => v.id === s.edgeVoice);
      if (found) return found.name.split(' — ')[0];
      return String(s.edgeVoice || 'Andrew').replace(/^en-[A-Z]{2}-/, '').replace(/(Multilingual)?Neural$/, '');
    }
    if (s.engine === 'kokoro') {
      const found = (appState.kokoroVoices || []).find(v => v.id === s.kokoroVoice);
      return found ? found.name : (s.kokoroVoice || 'Michael');
    }
    return s.voice || 'Charon';
  }

  function updateHeaderStatus() {
    const pill = document.getElementById('apiStatusPill');
    const text = document.getElementById('apiStatusText');
    const engine = appState.settings.engine || 'edge';
    const voiceShort = getActiveVoiceShortName();

    if (engine === 'edge') {
      pill.className = 'pill-btn pill-ok';
      text.textContent = `Free Neural: ${voiceShort}`;
    } else if (engine === 'kokoro') {
      pill.className = 'pill-btn pill-ok';
      text.textContent = `Kokoro Offline: ${voiceShort}`;
    } else if (appState.settings.hasApiKey) {
      pill.className = 'pill-btn pill-ok';
      text.textContent = `Gemini: ${voiceShort}`;
    } else {
      pill.className = 'pill-btn pill-warn';
      text.textContent = 'Add Gemini API Key';
    }
    const vq = document.getElementById('voiceQuickBtn');
    if (vq) vq.textContent = `🎙 ${voiceShort}`;
    document.getElementById('speedBtn').textContent = `${(appState.settings.playbackRate || 1).toFixed(2).replace(/\.00$/, '.0')}x`;
    document.getElementById('autoScrollBtn').classList.toggle('active', autoScroll);
  }

  // --- Library View ---
  function renderLibrary() {
    const books = getBooksForActiveProfile();
    const search = (document.getElementById('searchInput').value || '').toLowerCase().trim();
    const authorFilter = document.getElementById('authorFilter').value;
    const statusFilter = document.getElementById('statusFilter')?.value || '';

    // Populate author filter dropdown (preserve selection)
    const authorSel = document.getElementById('authorFilter');
    const authors = [...new Set(books.map(b => b.author).filter(Boolean))].sort();
    const prevVal = authorSel.value;
    authorSel.innerHTML = '<option value="">All Authors</option>' +
      authors.map(a => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('');
    if (authors.includes(prevVal)) authorSel.value = prevVal;

    // Continue Listening Banner
    const continueCard = document.getElementById('continueCard');
    const lastBook = books.find(b => b.id === appState.lastBookId);
    if (lastBook && !search && !authorFilter && !statusFilter) {
      const prog = appState.progress[lastBook.id] || { chapterIndex: 0, percent: 0 };
      const chTitle = lastBook.chaptersMeta?.[prog.chapterIndex]?.title || `Chapter ${prog.chapterIndex + 1}`;
      document.getElementById('continueTitle').textContent = lastBook.title;
      document.getElementById('continueAuthor').textContent = lastBook.author;
      document.getElementById('continueChapter').textContent = chTitle;
      document.getElementById('continueProgressBar').style.width = `${prog.percent || 0}%`;
      document.getElementById('continuePercent').textContent = prog.finished ? '🏆 Finished' : `${prog.percent || 0}% complete`;
      const img = document.getElementById('continueCover');
      if (lastBook.coverUrl) {
        img.src = lastBook.coverUrl;
        img.classList.remove('hidden');
      } else {
        img.classList.add('hidden');
      }
      continueCard.classList.remove('hidden');
    } else {
      continueCard.classList.add('hidden');
    }

    // Filtered grid
    const filtered = books.filter(b => {
      if (authorFilter && b.author !== authorFilter) return false;
      if (search && !`${b.title} ${b.author}`.toLowerCase().includes(search)) return false;
      if (statusFilter) {
        const prog = appState.progress[b.id];
        const pct = prog?.percent || 0;
        const isFinished = Boolean(prog?.finished || pct >= 100);
        const cachedClips = appState.cacheStats?.byBook?.[b.id] || 0;
        const audioPct = Math.min(100, Math.round((cachedClips / (b.totalChunks || 1)) * 100));
        if (statusFilter === 'ready' && audioPct < 98) return false;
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
        empty.querySelector('p').innerHTML = 'Try switching the status filter back to <strong>All Status</strong> or clearing your search.';
      } else {
        empty.querySelector('h3').textContent = 'No ebooks loaded yet';
        empty.querySelector('p').innerHTML = 'Click <strong>Sync</strong> to import your Calibre library or <strong>Upload</strong> any EPUB, PDF, DOCX, or TXT file.';
      }
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');

    grid.innerHTML = filtered.map(b => {
      const prog = appState.progress[b.id];
      const isFinished = Boolean(prog?.finished || (prog?.percent || 0) >= 100);
      const pct = isFinished ? 100 : (prog?.percent || 0);
      const cachedClips = appState.cacheStats?.byBook?.[b.id] || 0;
      const totalChunks = b.totalChunks || 1;
      const audioPct = Math.min(100, Math.round((cachedClips / totalChunks) * 100));
      const isBuilding = appState.audioQueue?.running && appState.audioQueue?.activeBookId === b.id;
      let audioBadge = '';
      if (isBuilding) {
        audioBadge = `<span class="book-audio-badge building">⏳ ${appState.audioQueue.percent}%</span>`;
      } else if (audioPct >= 98) {
        audioBadge = `<span class="book-audio-badge ready">✓ Ready</span>`;
      } else if (audioPct > 0) {
        audioBadge = `<span class="book-audio-badge">${audioPct}% audio</span>`;
      }
      const topLeftBadge = isFinished
        ? `<span class="book-finished-badge">🏆 Finished</span>`
        : `<span class="book-format-badge">${escapeHtml(b.format || 'epub')}</span>`;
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
            <button class="book-profile-btn" data-assign-book="${escapeHtml(b.id)}" title="Load into Profiles">👤</button>
            ${audioBadge}
            <div class="book-play-overlay">▶</div>
          </div>
          <div class="book-card-body">
            <div class="book-title">${escapeHtml(b.title)}</div>
            <div class="book-author">${escapeHtml(b.author)}</div>
            <div class="book-meta-row">
              <span>${b.chapterCount} ch • ~${formatDurationMins(b.estimatedMinutes)}</span>
              ${statusLabel}
            </div>
            <div class="progress-track">
              <div class="progress-fill" style="width: ${pct}%"></div>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  // Smart Start at Chapter 1: skip copyright/title/dedication boilerplate on brand-new books
  function findFirstContentChapter(book) {
    const metas = book.chaptersMeta || [];
    const frontMatterRe = /^(cover|title|half[- ]?title|copyright|dedication|contents|table of contents|acknowledg|frontmatter|also by|about the publisher)/i;
    const idx = metas.findIndex(ch => !frontMatterRe.test(String(ch.title || '').trim()));
    return idx >= 0 ? idx : 0;
  }

  function updateTimeRemaining() {
    const el = document.getElementById('timeRemainingLine');
    if (!el || !currentBook || !currentChapterData) return;
    const rate = appState.settings.playbackRate || 1.0;
    const chChunks = currentChapterData.chunks.length || 1;
    const chRemainingFrac = Math.max(0, (chChunks - currentChunkIndex) / chChunks);
    const chMinsRaw = (currentChapterData.estimatedMinutes || 1) * chRemainingFrac;
    const chMins = Math.max(1, Math.round(chMinsRaw / rate));

    let futureBookMins = 0;
    for (let i = currentChapterIndex + 1; i < (currentBook.chaptersMeta || []).length; i++) {
      futureBookMins += currentBook.chaptersMeta[i].estimatedMinutes || 1;
    }
    const totalBookLeft = Math.max(chMins, Math.round((chMinsRaw + futureBookMins) / rate));
    el.textContent = `${formatDurationMins(chMins)} left in chapter • ${formatDurationMins(totalBookLeft)} left in book`;
  }

  // --- Open Book in Player View ---
  async function openBook(bookId, autoPlay = false) {
    const book = appState.books.find(b => b.id === bookId);
    if (!book) return;

    const isSameBook = currentBook?.id === bookId;
    currentBook = book;

    // Show Player View
    libraryView.classList.remove('active');
    playerView.classList.add('active');
    miniPlayer.classList.add('hidden');
    setMobilePlayerMode('player');
    window.scrollTo({ top: 0, behavior: 'smooth' });

    // Populate header/cover
    document.getElementById('playerBookTitle').textContent = book.title;
    document.getElementById('playerBookAuthor').textContent = book.author;
    const carTitle = document.getElementById('carBookTitle');
    if (carTitle) carTitle.textContent = book.title;
    const img = document.getElementById('playerCoverImg');
    const fallback = document.getElementById('playerCoverFallback');
    if (book.coverUrl) {
      img.src = book.coverUrl;
      img.classList.remove('hidden');
      fallback.classList.add('hidden');
    } else {
      img.classList.add('hidden');
      fallback.textContent = book.title;
      fallback.classList.remove('hidden');
    }

    if (!isSameBook) {
      const saved = appState.progress[bookId];
      const startCh = saved ? (saved.chapterIndex || 0) : findFirstContentChapter(book);
      currentChapterIndex = Math.min(startCh, Math.max(0, book.chapterCount - 1));
      currentChunkIndex = saved ? (saved.chunkIndex || 0) : 0;
      await loadChapter(currentChapterIndex, currentChunkIndex, autoPlay);
    } else if (autoPlay && !isPlaying) {
      playCurrentChunk();
    }
    checkActiveBookPregen(bookId);
  }

  async function loadChapter(chapterIdx, chunkIdx = 0, autoPlay = false) {
    if (!currentBook) return;
    currentChapterIndex = Math.max(0, Math.min(chapterIdx, currentBook.chapterCount - 1));
    const data = await api(`/api/books/${encodeURIComponent(currentBook.id)}/chapters/${currentChapterIndex}`);
    currentChapterData = data;
    currentChunkIndex = Math.max(0, Math.min(chunkIdx, data.chunks.length - 1));
    viewedChapterPage = data.chunks[currentChunkIndex]?.chapterPage || 1;

    document.getElementById('playerChapterTitle').textContent = data.title;
    document.getElementById('readalongChapterTitle').textContent = data.title;
    const runBook = document.getElementById('runningBookTitle');
    const runCh = document.getElementById('runningChapterTitle');
    if (runBook) runBook.textContent = currentBook.title;
    if (runCh) runCh.textContent = data.title;
    updateChapterCacheLabel();
    renderTranscript();
    updatePassageUI();

    // Prev/Next chapter button states
    document.getElementById('prevChapterBtn').disabled = currentChapterIndex === 0;
    document.getElementById('nextChapterBtn').disabled = currentChapterIndex >= currentBook.chapterCount - 1;

    if (autoPlay) {
      playCurrentChunk();
    } else {
      audioEl.pause();
      isPlaying = false;
      updatePlayButtons();
    }
  }

  function updateChapterCacheLabel() {
    if (!currentChapterData) return;
    const cached = currentChapterData.chunks.filter(c => c.cached).length;
    const bookBytes = appState?.cacheStats?.byBookBytes?.[currentBook?.id] || 0;
    const mbLabel = bookBytes > 0 ? ` • ${(bookBytes / (1024 * 1024)).toFixed(1)} MB book cache` : '';
    document.getElementById('cacheChapterStats').textContent =
      `${cached} / ${currentChapterData.chunks.length} ch. cached${mbLabel}`;
  }

  function renderChunkHtml(c) {
    const body = c.html || escapeHtml(c.text);
    const kindClass = `kind-${c.kind || 'paragraph'}${c.continued ? ' continued' : ''}`;
    const bookNotes = appState?.notes?.[currentBook?.id] || [];
    const isHighlighted = bookNotes.some(n => n.chapterIndex === currentChapterIndex && n.chunkIndex === c.index);
    return `
      <div class="chunk-item ${kindClass} ${isHighlighted ? 'highlighted' : ''} ${c.index === currentChunkIndex ? 'active' : ''}" data-chunk-idx="${c.index}">
        <span class="cache-dot chunk-meta-dot ${c.cached ? 'cached' : ''}" title="${c.cached ? 'Cached on disk' : 'Will generate on demand'}"></span>
        ${body}
      </div>
    `;
  }

  function renderTranscript() {
    const container = document.getElementById('transcriptContainer');
    const footer = document.getElementById('bookPageFooter');
    if (!currentChapterData) {
      container.innerHTML = '';
      return;
    }

    const totalChPages = currentChapterData.pageCount || 1;
    const totalBookPages = currentChapterData.totalBookPages || currentBook?.totalPages || totalChPages;

    if (pageViewMode) {
      viewedChapterPage = Math.max(1, Math.min(viewedChapterPage, totalChPages));
      const pageChunks = currentChapterData.chunks.filter(c => (c.chapterPage || 1) === viewedChapterPage);
      const displayChunks = pageChunks.length > 0 ? pageChunks : currentChapterData.chunks;
      const globalPageNum = displayChunks[0]?.page || ((currentChapterData.startPage || 1) + viewedChapterPage - 1);

      container.innerHTML = displayChunks.map(renderChunkHtml).join('');
      if (footer) footer.classList.remove('hidden');

      const eyebrow = document.getElementById('readalongPageEyebrow');
      const folio = document.getElementById('pageNumberFooter');
      if (eyebrow) eyebrow.textContent = `PAGE ${globalPageNum} OF ${totalBookPages} • CH. PAGE ${viewedChapterPage}/${totalChPages}`;
      if (folio) folio.textContent = `Page ${globalPageNum} of ${totalBookPages}`;

      const prevP = document.getElementById('prevPageBtn');
      const nextP = document.getElementById('nextPageBtn');
      if (prevP) prevP.disabled = viewedChapterPage <= 1 && currentChapterIndex === 0;
      if (nextP) nextP.disabled = viewedChapterPage >= totalChPages && currentChapterIndex >= (currentBook?.chapterCount || 1) - 1;
    } else {
      // Continuous scroll view with subtle page dividers
      let lastPage = null;
      const parts = [];
      for (const c of currentChapterData.chunks) {
        if (c.page && c.page !== lastPage) {
          parts.push(`<div class="scroll-page-divider">Page ${c.page}</div>`);
          lastPage = c.page;
        }
        parts.push(renderChunkHtml(c));
      }
      container.innerHTML = parts.join('');
      if (footer) footer.classList.add('hidden');
      const eyebrow = document.getElementById('readalongPageEyebrow');
      if (eyebrow) eyebrow.textContent = `PAGES ${currentChapterData.startPage || 1}–${currentChapterData.endPage || 1} OF ${totalBookPages}`;
    }
  }

  function updatePassageUI() {
    if (!currentChapterData) return;
    const activeChunk = currentChapterData.chunks[currentChunkIndex];
    const globalPage = activeChunk?.page || (currentChapterData.startPage || 1);
    const totalBookPages = currentChapterData.totalBookPages || currentBook?.totalPages || 1;

    document.getElementById('passageIndicator').textContent =
      `Page ${globalPage} / ${totalBookPages} • #${currentChunkIndex + 1}`;

    const activeText = activeChunk?.text || '';
    const snippetEl = document.getElementById('mobileSnippetText');
    if (snippetEl) snippetEl.textContent = activeText || 'Tap Play to begin listening...';

    // Auto-turn page when playback crosses onto a new book page!
    if (pageViewMode && activeChunk?.chapterPage && activeChunk.chapterPage !== viewedChapterPage && autoScroll) {
      viewedChapterPage = activeChunk.chapterPage;
      renderTranscript();
    }

    document.querySelectorAll('.chunk-item').forEach(el => {
      const idx = parseInt(el.dataset.chunkIdx, 10);
      const isActive = idx === currentChunkIndex;
      el.classList.toggle('active', isActive);
      if (isActive && autoScroll) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
    updateTimeRemaining();
    const carCh = document.getElementById('carChapterTitle');
    if (carCh && currentChapterData) carCh.textContent = currentChapterData.title;
    updateMiniPlayer();
  }

  async function turnPage(delta) {
    if (!currentChapterData) return;
    const totalChPages = currentChapterData.pageCount || 1;
    const nextPage = viewedChapterPage + delta;
    if (nextPage >= 1 && nextPage <= totalChPages) {
      viewedChapterPage = nextPage;
      renderTranscript();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (delta > 0 && currentChapterIndex < currentBook.chapterCount - 1) {
      await loadChapter(currentChapterIndex + 1, 0, isPlaying);
    } else if (delta < 0 && currentChapterIndex > 0) {
      await loadChapter(currentChapterIndex - 1, 0, false);
      viewedChapterPage = currentChapterData.pageCount || 1;
      renderTranscript();
    }
  }

  function buildChunkAudioUrl(bookId, chapterIdx, chunkIdx) {
    const book = appState.books.find(b => b.id === bookId);
    const bv = book?.voiceOverride;
    const engine = bv?.engine || appState.settings.engine || 'edge';
    const q = new URLSearchParams({ engine });
    if (engine === 'edge') {
      q.set('edgeVoice', (bv?.engine === 'edge' ? bv.voice : null) || appState.settings.edgeVoice || 'en-US-AndrewMultilingualNeural');
    } else if (engine === 'kokoro') {
      q.set('kokoroVoice', (bv?.engine === 'kokoro' ? bv.voice : null) || appState.settings.kokoroVoice || 'am_michael');
    } else {
      q.set('voice', (bv?.engine === 'gemini' ? bv.voice : null) || appState.settings.voice);
      q.set('model', appState.settings.model);
    }
    return `/api/books/${encodeURIComponent(bookId)}/chapters/${chapterIdx}/chunks/${chunkIdx}/audio?${q.toString()}`;
  }

  // --- Audio Playback & Smart Prefetch ---
  async function playCurrentChunk() {
    if (!currentBook || !currentChapterData) return;
    const engine = appState.settings.engine || 'edge';
    if (engine === 'gemini' && !appState.settings.hasApiKey) {
      showToast('Add your Gemini API key or switch to Free Edge Neural TTS in Settings.');
      openModal('settingsModal');
      return;
    }

    const url = buildChunkAudioUrl(currentBook.id, currentChapterIndex, currentChunkIndex);
    const chunkObj = currentChapterData.chunks[currentChunkIndex];
    const preloaded = preloadedBlobs.get(url);

    if (!preloaded) {
      isLoadingAudio = true;
      showTtsStatus(chunkObj?.cached
        ? 'Loading cached audio...'
        : `Generating voice (${getActiveVoiceShortName()})...`);
      updatePlayButtons();
    }

    try {
      let blob = preloaded;
      if (!blob) {
        const res = await fetch(url);
        if (!res.ok) {
          let msg = `Audio generation failed (${res.status})`;
          try {
            const errJson = await res.json();
            if (errJson.error) msg = errJson.error;
          } catch { /* ignore */ }
          throw new Error(msg);
        }
        blob = await res.blob();
      } else {
        preloadedBlobs.delete(url);
      }

      if (audioEl._blobUrl) URL.revokeObjectURL(audioEl._blobUrl);
      const blobUrl = URL.createObjectURL(blob);
      audioEl._blobUrl = blobUrl;
      audioEl.src = blobUrl;
      audioEl.playbackRate = appState.settings.playbackRate || 1.0;

      // Mark chunk cached in UI
      if (chunkObj && !chunkObj.cached) {
        chunkObj.cached = true;
        updateChapterCacheLabel();
        const dot = document.querySelector(`.chunk-item[data-chunk-idx="${currentChunkIndex}"] .chunk-meta-dot`);
        if (dot) dot.classList.add('cached');
      }

      await audioEl.play();
      isPlaying = true;
      isLoadingAudio = false;
      hideTtsStatus();
      updatePlayButtons();
      updatePassageUI();
      updateMediaSession();
      saveProgress();

      // Gapless double-buffer: preload next 2 chunks into memory so transitions are instant!
      prefetchNextChunks(currentChunkIndex + 1, 2);
    } catch (err) {
      isPlaying = false;
      isLoadingAudio = false;
      hideTtsStatus();
      updatePlayButtons();
      showToast(err.message, 5000);
    }
  }

  async function prefetchNextChunks(startIdx, count = 2) {
    if (!currentBook || !currentChapterData) return;
    const engine = appState.settings.engine || 'edge';
    if (engine === 'gemini' && !appState.settings.hasApiKey) return;
    for (let i = startIdx; i < Math.min(startIdx + count, currentChapterData.chunks.length); i++) {
      const chunk = currentChapterData.chunks[i];
      if (!chunk) continue;
      const url = buildChunkAudioUrl(currentBook.id, currentChapterIndex, i);
      if (preloadedBlobs.has(url)) continue;
      const key = `${currentBook.id}:${currentChapterIndex}:${i}:${engine}:${engine === 'edge' ? appState.settings.edgeVoice : appState.settings.voice}`;
      if (prefetchedKeys.has(key) && chunk.cached) continue;
      prefetchedKeys.add(key);

      try {
        const res = await fetch(url);
        if (res.ok) {
          const blob = await res.blob();
          // Keep max 4 preloaded blobs in memory
          if (preloadedBlobs.size >= 4) {
            const oldestKey = preloadedBlobs.keys().next().value;
            preloadedBlobs.delete(oldestKey);
          }
          preloadedBlobs.set(url, blob);
          chunk.cached = true;
          updateChapterCacheLabel();
          const dot = document.querySelector(`.chunk-item[data-chunk-idx="${i}"] .chunk-meta-dot`);
          if (dot) dot.classList.add('cached');
        }
      } catch {
        prefetchedKeys.delete(key);
      }
    }
  }

  function showTtsStatus(msg) {
    document.getElementById('ttsStatusText').textContent = msg;
    document.getElementById('ttsStatusBar').classList.remove('hidden');
  }
  function hideTtsStatus() {
    document.getElementById('ttsStatusBar').classList.add('hidden');
  }

  function updatePlayButtons() {
    const icon = isLoadingAudio ? '⏳' : (isPlaying ? '⏸' : '▶');
    document.getElementById('playPauseIcon').textContent = icon;
    document.getElementById('miniPlayBtn').textContent = icon;
    const dockPlay = document.getElementById('dockPlayBtn');
    if (dockPlay) dockPlay.textContent = icon;
    const carPlay = document.getElementById('carPlayBtn');
    if (carPlay) carPlay.textContent = icon;
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
      } catch { /* ignore */ }
    }
  }

  // --- Mobile Player / Read-Along Mode Switcher ---
  let mobilePlayerMode = 'player'; // 'player' | 'read'
  function setMobilePlayerMode(mode) {
    mobilePlayerMode = mode;
    const layout = document.getElementById('playerLayout');
    if (layout) {
      layout.classList.toggle('mobile-mode-player', mode === 'player');
      layout.classList.toggle('mobile-mode-read', mode === 'read');
    }
    document.getElementById('modePlayerBtn')?.classList.toggle('active', mode === 'player');
    document.getElementById('modeReadBtn')?.classList.toggle('active', mode === 'read');
    updateReadDockVisibility();
    if (mode === 'read') {
      const activeChunk = document.querySelector('.chunk-item.active');
      if (activeChunk) {
        setTimeout(() => activeChunk.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
      }
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  function updateReadDockVisibility() {
    const dock = document.getElementById('readDock');
    if (!dock) return;
    const isMobileViewport = window.innerWidth <= 920;
    const show = isMobileViewport && playerView.classList.contains('active') && mobilePlayerMode === 'read';
    dock.classList.toggle('hidden', !show);
  }

  function togglePlayPause() {
    if (isLoadingAudio) return;
    if (isPlaying) {
      audioEl.pause();
      isPlaying = false;
      pausedAt = Date.now();
      updatePlayButtons();
      saveProgress();
    } else if (audioEl.src && !audioEl.ended && audioEl.currentTime > 0) {
      // Audible Auto-Rewind on Resume: if paused > 90s, back up 4 seconds for context!
      if (pausedAt && (Date.now() - pausedAt) > 90 * 1000) {
        audioEl.currentTime = Math.max(0, audioEl.currentTime - 4);
      }
      pausedAt = null;
      audioEl.play().then(() => {
        isPlaying = true;
        updatePlayButtons();
      }).catch(() => playCurrentChunk());
    } else {
      pausedAt = null;
      playCurrentChunk();
    }
  }

  async function stepChunk(delta) {
    if (!currentChapterData) return;
    const nextIdx = currentChunkIndex + delta;
    if (nextIdx >= 0 && nextIdx < currentChapterData.chunks.length) {
      currentChunkIndex = nextIdx;
      updatePassageUI();
      playCurrentChunk();
    } else if (delta > 0 && currentChapterIndex < currentBook.chapterCount - 1) {
      if (SLEEP_OPTIONS[sleepOptionIdx] === -1) {
        // Sleep at end of chapter
        sleepOptionIdx = 0;
        updateSleepButton();
        isPlaying = false;
        updatePlayButtons();
        showToast('Sleep timer: paused at end of chapter.');
        return;
      }
      await loadChapter(currentChapterIndex + 1, 0, true);
    } else if (delta < 0 && currentChapterIndex > 0) {
      await loadChapter(currentChapterIndex - 1, 0, true);
    } else {
      isPlaying = false;
      updatePlayButtons();
      if (delta > 0 && currentBook) {
        try {
          const res = await api(`/api/books/${encodeURIComponent(currentBook.id)}/finished`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profileId: activeProfileId, finished: true })
          });
          appState.progress[currentBook.id] = res.progress;
          window.AudioReadCloudSync?.schedulePush();
          showToast(`🏆 Finished "${currentBook.title}"!`, 4500);
        } catch {
          showToast('Reached the end of the book!');
        }
      } else {
        showToast('Reached the start of the book.');
      }
    }
  }

  async function saveProgress() {
    if (!currentBook) return;
    try {
      const res = await api(`/api/books/${encodeURIComponent(currentBook.id)}/progress`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileId: activeProfileId,
          chapterIndex: currentChapterIndex,
          chunkIndex: currentChunkIndex,
          timeOffset: audioEl.currentTime || 0
        })
      });
      appState.progress[currentBook.id] = res.progress;
      appState.lastBookId = currentBook.id;
      window.AudioReadCloudSync?.schedulePush();
    } catch { /* silent */ }
  }

  // --- Media Session API (Phone Lock Screen / Bluetooth Controls) ---
  function updateMediaSession() {
    if (!('mediaSession' in navigator) || !currentBook) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentChapterData?.title || currentBook.title,
        artist: currentBook.author,
        album: currentBook.title,
        artwork: currentBook.coverUrl ? [{ src: currentBook.coverUrl, sizes: '512x512', type: 'image/jpeg' }] : []
      });
      navigator.mediaSession.setActionHandler('play', () => togglePlayPause());
      navigator.mediaSession.setActionHandler('pause', () => togglePlayPause());
      navigator.mediaSession.setActionHandler('seekbackward', () => { audioEl.currentTime = Math.max(0, audioEl.currentTime - 15); });
      navigator.mediaSession.setActionHandler('seekforward', () => { audioEl.currentTime = Math.min(audioEl.duration || 0, audioEl.currentTime + 30); });
      navigator.mediaSession.setActionHandler('previoustrack', () => stepChunk(-1));
      navigator.mediaSession.setActionHandler('nexttrack', () => stepChunk(1));
    } catch { /* ignore */ }
  }

  // --- Mini Player ---
  function updateMiniPlayer() {
    if (!currentBook || playerView.classList.contains('active')) {
      miniPlayer.classList.add('hidden');
      return;
    }
    document.getElementById('miniTitle').textContent = currentBook.title;
    document.getElementById('miniSub').textContent = currentChapterData?.title || `Chapter ${currentChapterIndex + 1}`;
    const mc = document.getElementById('miniCover');
    if (currentBook.coverUrl) {
      mc.src = currentBook.coverUrl;
      mc.classList.remove('hidden');
    } else {
      mc.classList.add('hidden');
    }
    miniPlayer.classList.remove('hidden');
  }

  // --- Sleep Timer ---
  function cycleSleepTimer() {
    sleepOptionIdx = (sleepOptionIdx + 1) % SLEEP_OPTIONS.length;
    const mins = SLEEP_OPTIONS[sleepOptionIdx];
    clearInterval(sleepInterval);
    sleepEndsAt = null;

    if (mins > 0) {
      sleepEndsAt = Date.now() + mins * 60 * 1000;
      sleepInterval = setInterval(() => {
        const remMs = sleepEndsAt - Date.now();
        if (remMs <= 0) {
          clearInterval(sleepInterval);
          sleepOptionIdx = 0;
          sleepEndsAt = null;
          audioEl.pause();
          isPlaying = false;
          updatePlayButtons();
          updateSleepButton();
          showToast('🌙 Sleep timer paused playback.');
        } else {
          updateSleepButton();
        }
      }, 15000);
      showToast(`Sleep timer set for ${mins} minutes`);
    } else if (mins === -1) {
      showToast('Sleep timer: stop at end of chapter');
    } else {
      showToast('Sleep timer off');
    }
    updateSleepButton();
  }

  function updateSleepButton() {
    const btn = document.getElementById('sleepBtn');
    const mins = SLEEP_OPTIONS[sleepOptionIdx];
    if (mins === 0) {
      btn.textContent = '🌙 Off';
      btn.classList.remove('active');
    } else if (mins === -1) {
      btn.textContent = '🌙 End Ch';
      btn.classList.add('active');
    } else {
      const remMins = Math.max(1, Math.ceil((sleepEndsAt - Date.now()) / 60000));
      btn.textContent = `🌙 ${remMins}m`;
      btn.classList.add('active');
    }
  }

  // --- Pre-generate Chapter or Entire Book ---
  function setPregenButtonsDisabled(disabled) {
    const chBtn = document.getElementById('pregenChapterBtn');
    const bkBtn = document.getElementById('pregenBookBtn');
    if (chBtn) chBtn.disabled = disabled;
    if (bkBtn) bkBtn.disabled = disabled;
  }

  async function startPregenChapter() {
    if (!currentBook || !currentChapterData) return;
    const engine = appState.settings.engine || 'edge';
    if (engine === 'gemini' && !appState.settings.hasApiKey) {
      showToast('Add your Gemini API key or switch to Free Edge Neural TTS in Settings.');
      openModal('settingsModal');
      return;
    }
    setPregenButtonsDisabled(true);

    try {
      const res = await api(`/api/books/${encodeURIComponent(currentBook.id)}/chapters/${currentChapterIndex}/pregenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engine,
          edgeVoice: appState.settings.edgeVoice,
          voice: appState.settings.voice,
          model: appState.settings.model,
          style: appState.settings.style
        })
      });
      activePregenJobId = res.jobId;
      document.getElementById('pregenProgressWrap').classList.remove('hidden');
      pollPregenJob();
    } catch (err) {
      setPregenButtonsDisabled(false);
      showToast(err.message, 4000);
    }
  }

  async function startPregenBook() {
    if (!currentBook) return;
    const engine = appState.settings.engine || 'edge';
    if (engine === 'gemini' && !appState.settings.hasApiKey) {
      showToast('Add your Gemini API key or switch to Free Edge Neural TTS in Settings.');
      openModal('settingsModal');
      return;
    }
    if (engine === 'gemini' && !confirm(`Pre-generate the ENTIRE book "${currentBook.title}" (${currentBook.totalChunks} passages) using Gemini API? (Free Edge Neural TTS is recommended for whole-book caching.)`)) {
      return;
    }
    setPregenButtonsDisabled(true);

    try {
      const res = await api(`/api/books/${encodeURIComponent(currentBook.id)}/pregenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engine,
          edgeVoice: appState.settings.edgeVoice,
          voice: appState.settings.voice,
          model: appState.settings.model,
          style: appState.settings.style
        })
      });
      activePregenJobId = res.jobId;
      document.getElementById('pregenProgressWrap').classList.remove('hidden');
      showToast(`📚 Pre-generating entire book in background on server! You can keep listening or close this tab.`, 4500);
      pollPregenJob();
    } catch (err) {
      setPregenButtonsDisabled(false);
      showToast(err.message, 4000);
    }
  }

  async function checkActiveBookPregen(bookId) {
    try {
      const res = await api(`/api/books/${encodeURIComponent(bookId)}/pregenerate/active`);
      if (res.active && res.job) {
        activePregenJobId = res.job.id;
        setPregenButtonsDisabled(true);
        document.getElementById('pregenProgressWrap').classList.remove('hidden');
        pollPregenJob();
      }
    } catch { /* ignore */ }
  }

  function pollPregenJob() {
    clearInterval(pregenPollTimer);
    pregenPollTimer = setInterval(async () => {
      if (!activePregenJobId) return;
      try {
        const job = await api(`/api/pregenerate/${activePregenJobId}`);
        const pct = job.total > 0 ? Math.round((job.completed / job.total) * 100) : 0;
        document.getElementById('pregenProgressBar').style.width = `${pct}%`;
        const prefix = job.scope === 'book' ? `Ch ${job.currentChapter}/${job.chapterCount} • ` : '';
        document.getElementById('pregenStatusLabel').textContent =
          `${prefix}${job.completed} / ${job.total} passages (${pct}%)`;

        if (job.status !== 'running') {
          clearInterval(pregenPollTimer);
          activePregenJobId = null;
          setPregenButtonsDisabled(false);
          if (job.status === 'done') {
            showToast(job.scope === 'book'
              ? '✅ Entire book fully cached for instant playback!'
              : '✅ Chapter fully cached for instant playback!');
            if (currentBook) {
              const refreshed = await api(`/api/books/${encodeURIComponent(currentBook.id)}/chapters/${currentChapterIndex}`);
              currentChapterData = refreshed;
              updateChapterCacheLabel();
              renderTranscript();
              updatePassageUI();
            }
          } else if (job.status === 'error') {
            showToast(`Pre-generation error: ${job.error}`, 5000);
          } else {
            showToast('Pre-generation cancelled.');
          }
          setTimeout(() => document.getElementById('pregenProgressWrap').classList.add('hidden'), 2500);
        }
      } catch {
        clearInterval(pregenPollTimer);
        setPregenButtonsDisabled(false);
      }
    }, 1200);
  }

  // --- Chapters & Bookmarks Drawer ---
  function openChaptersDrawer() {
    if (!currentBook) return;
    const chList = document.getElementById('chaptersList');
    chList.innerHTML = (currentBook.chaptersMeta || []).map(ch => {
      const pageLabel = ch.startPage ? (ch.endPage > ch.startPage ? `p. ${ch.startPage}–${ch.endPage}` : `p. ${ch.startPage}`) : `${ch.chunkCount} passages`;
      return `
        <div class="drawer-item ${ch.index === currentChapterIndex ? 'active' : ''}" data-jump-chapter="${ch.index}">
          <div>
            <div class="drawer-item-title">${escapeHtml(ch.title)}</div>
            <div class="drawer-item-sub">${pageLabel} • ~${formatDurationMins(ch.estimatedMinutes)}</div>
          </div>
          <span>${ch.index === currentChapterIndex ? '🔊' : '›'}</span>
        </div>
      `;
    }).join('');

    renderBookmarksList();
    renderNotesList();
    openModal('chaptersModal');
  }

  function renderNotesList() {
    const listEl = document.getElementById('notesList');
    if (!listEl) return;
    const list = appState.notes?.[currentBook?.id] || [];
    if (list.length === 0) {
      listEl.innerHTML = '<div class="muted-sm" style="padding:20px;text-align:center;">No highlights or notes yet. Tap ✨ Note while listening.</div>';
      return;
    }
    listEl.innerHTML = list.map(n => `
      <div class="drawer-item" data-note-chapter="${n.chapterIndex}" data-note-chunk="${n.chunkIndex}">
        <div style="min-width:0;flex:1;">
          <div class="drawer-item-title">${escapeHtml(n.chapterTitle)} (p. ${n.page || 1})</div>
          <div class="drawer-item-sub">"${escapeHtml(n.snippet.slice(0, 110))}..."</div>
          ${n.note ? `<div class="drawer-item-sub" style="color:#fde68a;margin-top:4px;">📝 ${escapeHtml(n.note)}</div>` : ''}
        </div>
        <button class="btn-ghost btn-danger-text" data-del-note="${escapeHtml(n.id)}" title="Delete">✕</button>
      </div>
    `).join('');
  }

  function renderBookmarksList() {
    const bmList = document.getElementById('bookmarksList');
    const list = appState.bookmarks[currentBook?.id] || [];
    if (list.length === 0) {
      bmList.innerHTML = '<div class="muted-sm" style="padding:20px;text-align:center;">No bookmarks yet. Tap 🔖 Save while listening.</div>';
      return;
    }
    bmList.innerHTML = list.map(bm => `
      <div class="drawer-item" data-bm-chapter="${bm.chapterIndex}" data-bm-chunk="${bm.chunkIndex}">
        <div style="min-width:0;flex:1;">
          <div class="drawer-item-title">${escapeHtml(bm.chapterTitle)} (Passage ${bm.chunkIndex + 1})</div>
          <div class="drawer-item-sub">"${escapeHtml(bm.snippet)}..."</div>
        </div>
        <button class="btn-ghost btn-danger-text" data-del-bm="${escapeHtml(bm.id)}" title="Delete">✕</button>
      </div>
    `).join('');
  }

  // --- Settings Modal ---
  function toggleEngineSections(engine) {
    document.getElementById('edgeSettingsSection').classList.toggle('hidden', engine !== 'edge');
    document.getElementById('kokoroSettingsSection')?.classList.toggle('hidden', engine !== 'kokoro');
    document.getElementById('geminiSettingsSection').classList.toggle('hidden', engine !== 'gemini');
  }

  function renderKokoroVoiceDropdown(selectedVoice) {
    const sel = document.getElementById('kokoroVoiceSelect');
    if (!sel) return;
    const grouped = {};
    for (const v of (appState.kokoroVoices || [])) {
      const cat = v.category || 'Kokoro Offline';
      if (!grouped[cat]) grouped[cat] = [];
      grouped[cat].push(v);
    }
    sel.innerHTML = Object.entries(grouped).map(([cat, list]) =>
      `<optgroup label="${escapeHtml(cat)}">` +
      list.map(v => `<option value="${escapeHtml(v.id)}" ${v.id === selectedVoice ? 'selected' : ''}>${escapeHtml(v.name)} — ${escapeHtml(v.trait)}</option>`).join('') +
      '</optgroup>'
    ).join('');
  }

  function populateSettingsUI() {
    const s = appState.settings;
    const engine = s.engine || 'edge';
    document.getElementById('engineSelect').value = engine;
    toggleEngineSections(engine);

    renderEdgeVoiceDropdown(s.edgeVoice || 'en-US-AndrewMultilingualNeural');
    renderKokoroVoiceDropdown(s.kokoroVoice || 'am_michael');

    document.getElementById('apiKeyInput').value = '';
    document.getElementById('apiKeyInput').placeholder = s.hasApiKey
      ? `Saved (${s.maskedApiKey}) — paste new key to replace`
      : 'Paste your AIza... Gemini API key';

    const modelSel = document.getElementById('modelSelect');
    modelSel.innerHTML = appState.models.map(m =>
      `<option value="${escapeHtml(m.id)}" ${m.id === s.model ? 'selected' : ''}>${escapeHtml(m.name)} — ${escapeHtml(m.description)}</option>`
    ).join('');

    renderVoiceDropdown(s.voice);

    const styleSel = document.getElementById('stylePresetSelect');
    styleSel.innerHTML = appState.stylePresets.map(p =>
      `<option value="${escapeHtml(p.style)}">${escapeHtml(p.label)}</option>`
    ).join('') + '<option value="__custom__">Custom Style Instruction...</option>';

    const matchedPreset = appState.stylePresets.find(p => p.style === s.style);
    styleSel.value = matchedPreset ? matchedPreset.style : '__custom__';
    document.getElementById('styleCustomInput').value = s.style || appState.stylePresets[0].style;

    document.getElementById('calibreDirInput').value = s.calibreDir || '';
    const gdInput = document.getElementById('googleDriveUrlInput');
    if (gdInput) gdInput.value = s.googleDriveUrl || '';
    const autoSyncCb = document.getElementById('cloudAutoSyncToggle');
    if (autoSyncCb) autoSyncCb.checked = Boolean(s.cloudAutoSync);
    const autoPregenCb = document.getElementById('autoPregenImportToggle');
    if (autoPregenCb) autoPregenCb.checked = s.autoPregenOnImport !== false;
    renderPronunciationsList();
    updateLibraryQueueUI(appState.audioQueue);
    document.getElementById('globalCacheStats').textContent =
      `${appState.cacheStats.fileCount} cached clips • ${appState.cacheStats.totalMB} MB`;
    const verBadge = document.getElementById('appVersionBadge');
    if (verBadge && appState.appVersion) verBadge.textContent = `v${appState.appVersion}`;

    const net = appState.network || {};
    const links = [
      ['Home Wi-Fi (Phone / Tablet)', net.lanUrl],
      ['Tailscale Remote', net.tailscaleUrl],
      ['Local Machine', net.localUrl]
    ].filter(x => x[1]);

    document.getElementById('networkLinksList').innerHTML = links.map(([label, url]) => `
      <div class="net-row">
        <span class="muted-sm">${escapeHtml(label)}</span>
        <code data-copy="${escapeHtml(url)}" style="cursor:pointer;" title="Click to copy">${escapeHtml(url)}</code>
      </div>
    `).join('');
  }

  function renderEdgeVoiceDropdown(selectedVoice) {
    const sel = document.getElementById('edgeVoiceSelect');
    const grouped = {};
    for (const v of allEdgeVoices) {
      const cat = v.category || 'Edge Neural Voices';
      if (!grouped[cat]) grouped[cat] = [];
      grouped[cat].push(v);
    }
    sel.innerHTML = Object.entries(grouped).map(([cat, list]) =>
      `<optgroup label="${escapeHtml(cat)}">` +
      list.map(v => `<option value="${escapeHtml(v.id)}" ${v.id === selectedVoice ? 'selected' : ''}>${escapeHtml(v.name)} — ${escapeHtml(v.trait)}</option>`).join('') +
      '</optgroup>'
    ).join('');
  }

  function renderVoiceDropdown(selectedVoice) {
    const voiceSel = document.getElementById('voiceSelect');
    const grouped = {};
    for (const v of allVoices) {
      const cat = v.category || 'Studio';
      if (!grouped[cat]) grouped[cat] = [];
      grouped[cat].push(v);
    }
    voiceSel.innerHTML = Object.entries(grouped).map(([cat, list]) =>
      `<optgroup label="${escapeHtml(cat)}">` +
      list.map(v => `<option value="${escapeHtml(v.id)}" ${v.id === selectedVoice ? 'selected' : ''}>${escapeHtml(v.name)} — ${escapeHtml(v.trait)}</option>`).join('') +
      '</optgroup>'
    ).join('');
  }

  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }
  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  // --- Event Wiring ---
  audioEl.addEventListener('timeupdate', () => {
    const cur = audioEl.currentTime || 0;
    const dur = audioEl.duration || 0;
    document.getElementById('timeElapsed').textContent = formatTime(cur);
    document.getElementById('timeDuration').textContent = formatTime(dur);
    if (dur > 0) {
      document.getElementById('audioScrubber').value = (cur / dur) * 100;
    }
  });

  audioEl.addEventListener('ended', () => {
    stepChunk(1);
  });

  document.getElementById('audioScrubber').addEventListener('input', (e) => {
    if (audioEl.duration > 0) {
      audioEl.currentTime = (parseFloat(e.target.value) / 100) * audioEl.duration;
    }
  });

  document.getElementById('playPauseBtn').addEventListener('click', togglePlayPause);
  document.getElementById('miniPlayBtn').addEventListener('click', togglePlayPause);
  document.getElementById('dockPlayBtn')?.addEventListener('click', togglePlayPause);
  document.getElementById('rewindBtn').addEventListener('click', () => { audioEl.currentTime = Math.max(0, audioEl.currentTime - 15); });
  document.getElementById('miniRewindBtn').addEventListener('click', () => { audioEl.currentTime = Math.max(0, audioEl.currentTime - 15); });
  document.getElementById('dockRewindBtn')?.addEventListener('click', () => { audioEl.currentTime = Math.max(0, audioEl.currentTime - 15); });
  document.getElementById('forwardBtn').addEventListener('click', () => { audioEl.currentTime = Math.min(audioEl.duration || 0, audioEl.currentTime + 30); });
  document.getElementById('miniForwardBtn')?.addEventListener('click', () => { audioEl.currentTime = Math.min(audioEl.duration || 0, audioEl.currentTime + 30); });
  document.getElementById('dockForwardBtn')?.addEventListener('click', () => { audioEl.currentTime = Math.min(audioEl.duration || 0, audioEl.currentTime + 30); });
  document.getElementById('prevChunkBtn').addEventListener('click', () => stepChunk(-1));
  document.getElementById('dockPrevBtn')?.addEventListener('click', () => stepChunk(-1));
  document.getElementById('nextChunkBtn').addEventListener('click', () => stepChunk(1));
  document.getElementById('dockNextBtn')?.addEventListener('click', () => stepChunk(1));
  document.getElementById('modePlayerBtn')?.addEventListener('click', () => setMobilePlayerMode('player'));
  document.getElementById('modeReadBtn')?.addEventListener('click', () => setMobilePlayerMode('read'));
  document.getElementById('mobileSnippetCard')?.addEventListener('click', () => setMobilePlayerMode('read'));
  window.addEventListener('resize', updateReadDockVisibility);
  document.getElementById('prevChapterBtn').addEventListener('click', () => loadChapter(currentChapterIndex - 1, 0, isPlaying));
  document.getElementById('nextChapterBtn').addEventListener('click', () => loadChapter(currentChapterIndex + 1, 0, isPlaying));

  document.getElementById('speedBtn').addEventListener('click', async () => {
    const cur = appState.settings.playbackRate || 1.0;
    const idx = SPEED_OPTIONS.indexOf(cur);
    const next = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length];
    appState.settings.playbackRate = next;
    audioEl.playbackRate = next;
    updateHeaderStatus();
    updateTimeRemaining();
    await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playbackRate: next })
    });
  });

  document.getElementById('sleepBtn').addEventListener('click', cycleSleepTimer);
  document.getElementById('voiceQuickBtn')?.addEventListener('click', () => openModal('settingsModal'));

  // --- Minimalist Book Options Sheet, Per-Book Voice & MP3 Export ---
  function populateBookVoicePicker(engine, selectedVoice) {
    const vSel = document.getElementById('bookVoiceSelect');
    if (!vSel) return;
    if (!engine || engine === 'default') {
      vSel.classList.add('hidden');
      return;
    }
    vSel.classList.remove('hidden');
    const list = engine === 'edge' ? allEdgeVoices
      : (engine === 'kokoro' ? (appState.kokoroVoices || []) : allVoices);
    vSel.innerHTML = list.map(v =>
      `<option value="${escapeHtml(v.id)}" ${v.id === selectedVoice ? 'selected' : ''}>${escapeHtml(v.name)} — ${escapeHtml(v.trait || '')}</option>`
    ).join('');
  }

  function updateToggleFinishedBtn() {
    const btn = document.getElementById('toggleFinishedBtn');
    if (!btn || !currentBook) return;
    const prog = appState.progress[currentBook.id];
    const isFinished = Boolean(prog?.finished || (prog?.percent || 0) >= 100);
    btn.textContent = isFinished ? '↩ Unmark Finished' : '🏆 Mark as Finished';
  }

  document.getElementById('openBookActionsBtn')?.addEventListener('click', () => {
    if (!currentBook) return;
    const ov = currentBook.voiceOverride;
    const engSel = document.getElementById('bookVoiceEngineSelect');
    if (engSel) engSel.value = ov?.engine || 'default';
    populateBookVoicePicker(ov?.engine || 'default', ov?.voice || '');
    updateChapterCacheLabel();
    updateToggleFinishedBtn();
    openModal('bookActionsModal');
  });

  document.getElementById('toggleFinishedBtn')?.addEventListener('click', async () => {
    if (!currentBook) return;
    const prog = appState.progress[currentBook.id];
    const currentlyFinished = Boolean(prog?.finished || (prog?.percent || 0) >= 100);
    const nextFinished = !currentlyFinished;
    try {
      const res = await api(`/api/books/${encodeURIComponent(currentBook.id)}/finished`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId: activeProfileId, finished: nextFinished })
      });
      appState.progress[currentBook.id] = res.progress;
      updateToggleFinishedBtn();
      renderLibrary();
      window.AudioReadCloudSync?.schedulePush();
      showToast(nextFinished
        ? `🏆 Marked "${currentBook.title}" as Finished!`
        : `↩ Unmarked "${currentBook.title}" as Finished.`);
    } catch (err) {
      showToast(err.message, 4000);
    }
  });

  document.getElementById('bookVoiceEngineSelect')?.addEventListener('change', (e) => {
    populateBookVoicePicker(e.target.value, '');
  });

  document.getElementById('saveBookVoiceBtn')?.addEventListener('click', async () => {
    if (!currentBook) return;
    const engine = document.getElementById('bookVoiceEngineSelect').value;
    const voice = document.getElementById('bookVoiceSelect').value;
    try {
      const res = await api(`/api/books/${encodeURIComponent(currentBook.id)}/voice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engine, voice })
      });
      currentBook.voiceOverride = res.voiceOverride;
      preloadedBlobs.clear();
      prefetchedKeys.clear();
      closeModal('bookActionsModal');
      showToast(res.voiceOverride ? `🎙 Saved dedicated voice for "${currentBook.title}"!` : 'Reset book to global default voice.');
    } catch (err) {
      showToast(err.message, 4000);
    }
  });

  document.getElementById('exportAudiobookBtn')?.addEventListener('click', () => {
    if (!currentBook) return;
    showToast('🎧 Packaging cached audio into single .MP3 download...', 4500);
    window.location.href = `/api/books/${encodeURIComponent(currentBook.id)}/export-audiobook`;
  });

  // --- Car / Driving Mode ---
  document.getElementById('carModeBtn')?.addEventListener('click', () => {
    if (!currentBook) return;
    document.getElementById('carBookTitle').textContent = currentBook.title;
    document.getElementById('carChapterTitle').textContent = currentChapterData?.title || '';
    updatePlayButtons();
    document.getElementById('carModeOverlay').classList.remove('hidden');
  });
  document.getElementById('exitCarModeBtn')?.addEventListener('click', () => {
    document.getElementById('carModeOverlay').classList.add('hidden');
  });
  document.getElementById('carPlayBtn')?.addEventListener('click', togglePlayPause);
  document.getElementById('carRewindBtn')?.addEventListener('click', () => { audioEl.currentTime = Math.max(0, audioEl.currentTime - 30); });
  document.getElementById('carForwardBtn')?.addEventListener('click', () => { audioEl.currentTime = Math.min(audioEl.duration || 0, audioEl.currentTime + 30); });
  document.getElementById('carBookmarkBtn')?.addEventListener('click', () => {
    document.getElementById('addBookmarkBtn')?.click();
  });

  // --- Highlights & Study Notes ---
  document.getElementById('addNoteBtn')?.addEventListener('click', async () => {
    if (!currentBook || !currentChapterData) return;
    const chunk = currentChapterData.chunks[currentChunkIndex];
    const noteText = prompt('Add a study note for this passage (leave blank for highlight only):', '');
    if (noteText === null) return;
    try {
      const res = await api(`/api/books/${encodeURIComponent(currentBook.id)}/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileId: activeProfileId,
          chapterIndex: currentChapterIndex,
          chunkIndex: currentChunkIndex,
          chapterTitle: currentChapterData.title,
          page: chunk?.page || 1,
          snippet: chunk?.text || '',
          note: noteText.trim()
        })
      });
      if (!appState.notes) appState.notes = {};
      appState.notes[currentBook.id] = res.notes;
      renderTranscript();
      updatePassageUI();
      window.AudioReadCloudSync?.schedulePush();
      showToast('✨ Highlight & note saved!');
    } catch (err) {
      showToast(err.message, 4000);
    }
  });

  document.getElementById('notesList')?.addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-del-note]');
    if (delBtn) {
      e.stopPropagation();
      const res = await api(`/api/books/${encodeURIComponent(currentBook.id)}/notes/${delBtn.dataset.delNote}?profileId=${encodeURIComponent(activeProfileId)}`, { method: 'DELETE' });
      appState.notes[currentBook.id] = res.notes;
      renderNotesList();
      renderTranscript();
      return;
    }
    const item = e.target.closest('[data-note-chapter]');
    if (!item) return;
    closeModal('chaptersModal');
    await loadChapter(parseInt(item.dataset.noteChapter, 10), parseInt(item.dataset.noteChunk, 10), true);
  });

  document.getElementById('exportNotesBtn')?.addEventListener('click', () => {
    if (!currentBook) return;
    window.location.href = `/api/books/${encodeURIComponent(currentBook.id)}/notes/export?profileId=${encodeURIComponent(activeProfileId)}`;
  });

  // --- Custom Pronunciation Dictionary ---
  function renderPronunciationsList() {
    const el = document.getElementById('pronList');
    if (!el) return;
    const list = appState?.settings?.pronunciations || [];
    el.innerHTML = list.map((r, i) => `
      <span class="pron-chip">${escapeHtml(r.find)} → <strong>${escapeHtml(r.replace)}</strong><button type="button" data-del-pron="${i}">✕</button></span>
    `).join('');
  }

  document.getElementById('addPronBtn')?.addEventListener('click', async () => {
    const find = document.getElementById('pronFindInput').value.trim();
    const replace = document.getElementById('pronReplaceInput').value.trim();
    if (!find || !replace) { showToast('Enter both the word and how it should be spoken.'); return; }
    const next = [...(appState.settings.pronunciations || []), { find, replace }];
    await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pronunciations: next })
    });
    appState.settings.pronunciations = next;
    document.getElementById('pronFindInput').value = '';
    document.getElementById('pronReplaceInput').value = '';
    renderPronunciationsList();
    showToast(`🗣 Added pronunciation: ${find} → ${replace}`);
  });

  document.getElementById('pronList')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-del-pron]');
    if (!btn) return;
    const idx = parseInt(btn.dataset.delPron, 10);
    const next = (appState.settings.pronunciations || []).filter((_, i) => i !== idx);
    await api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pronunciations: next })
    });
    appState.settings.pronunciations = next;
    renderPronunciationsList();
  });
  document.getElementById('pregenChapterBtn').addEventListener('click', startPregenChapter);
  document.getElementById('pregenBookBtn')?.addEventListener('click', startPregenBook);
  document.getElementById('clearBookAudioBtn')?.addEventListener('click', async () => {
    if (!currentBook) return;
    const bookBytes = appState?.cacheStats?.byBookBytes?.[currentBook.id] || 0;
    const sizeText = bookBytes > 0 ? ` (${(bookBytes / (1024 * 1024)).toFixed(1)} MB)` : '';
    if (!confirm(`Delete cached audio${sizeText} for "${currentBook.title}"?\n\nYour book, bookmarks, listening progress, and all other books' audio will stay intact.`)) return;
    try {
      await api('/api/cache/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bookId: currentBook.id })
      });
      preloadedBlobs.clear();
      prefetchedKeys.clear();
      await loadState();
      const refreshed = await api(`/api/books/${encodeURIComponent(currentBook.id)}/chapters/${currentChapterIndex}`);
      currentChapterData = refreshed;
      updateChapterCacheLabel();
      renderTranscript();
      updatePassageUI();
      showToast(`🧹 Freed cached audio for "${currentBook.title}"!`);
    } catch (err) {
      showToast(err.message, 4000);
    }
  });
  document.getElementById('cancelPregenBtn').addEventListener('click', async () => {
    if (activePregenJobId) {
      await api(`/api/pregenerate/${activePregenJobId}/cancel`, { method: 'POST' });
    }
  });

  document.getElementById('addBookmarkBtn').addEventListener('click', async () => {
    if (!currentBook || !currentChapterData) return;
    const snippet = currentChapterData.chunks[currentChunkIndex]?.text || '';
    const res = await api(`/api/books/${encodeURIComponent(currentBook.id)}/bookmarks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        profileId: activeProfileId,
        chapterIndex: currentChapterIndex,
        chunkIndex: currentChunkIndex,
        chapterTitle: currentChapterData.title,
        snippet
      })
    });
    appState.bookmarks[currentBook.id] = res.bookmarks;
    window.AudioReadCloudSync?.schedulePush();
    showToast('🔖 Bookmark saved!');
  });

  // Transcript click to jump
  document.getElementById('transcriptContainer').addEventListener('click', (e) => {
    const item = e.target.closest('.chunk-item');
    if (!item) return;
    currentChunkIndex = parseInt(item.dataset.chunkIdx, 10);
    updatePassageUI();
    playCurrentChunk();
  });

  // Font size, page mode & auto-scroll
  document.getElementById('pageModeToggleBtn')?.addEventListener('click', () => {
    pageViewMode = !pageViewMode;
    const btn = document.getElementById('pageModeToggleBtn');
    btn.classList.toggle('active', pageViewMode);
    btn.textContent = pageViewMode ? '📖 Pages' : '📜 Scroll';
    if (pageViewMode && currentChapterData) {
      viewedChapterPage = currentChapterData.chunks[currentChunkIndex]?.chapterPage || 1;
    }
    renderTranscript();
  });
  document.getElementById('prevPageBtn')?.addEventListener('click', () => turnPage(-1));
  document.getElementById('nextPageBtn')?.addEventListener('click', () => turnPage(1));

  // Swipe left/right on mobile book page to turn pages
  let touchStartX = 0;
  let touchStartY = 0;
  const pageFrame = document.getElementById('bookPageFrame');
  pageFrame?.addEventListener('touchstart', (e) => {
    touchStartX = e.changedTouches[0].screenX;
    touchStartY = e.changedTouches[0].screenY;
  }, { passive: true });
  pageFrame?.addEventListener('touchend', (e) => {
    if (!pageViewMode) return;
    const dx = e.changedTouches[0].screenX - touchStartX;
    const dy = e.changedTouches[0].screenY - touchStartY;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      turnPage(dx < 0 ? 1 : -1);
    }
  }, { passive: true });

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

  // Navigation
  document.getElementById('backToLibraryBtn').addEventListener('click', () => {
    playerView.classList.remove('active');
    libraryView.classList.add('active');
    renderLibrary();
    updateMiniPlayer();
    updateReadDockVisibility();
  });
  document.getElementById('brandHomeBtn').addEventListener('click', () => {
    playerView.classList.remove('active');
    libraryView.classList.add('active');
    renderLibrary();
    updateMiniPlayer();
    updateReadDockVisibility();
  });
  document.getElementById('miniPlayerOpen').addEventListener('click', () => {
    if (currentBook) openBook(currentBook.id, false);
  });
  document.getElementById('continuePlayBtn').addEventListener('click', () => {
    if (appState.lastBookId) openBook(appState.lastBookId, true);
  });
  document.getElementById('bookGrid').addEventListener('click', (e) => {
    const assignBtn = e.target.closest('[data-assign-book]');
    if (assignBtn) {
      e.stopPropagation();
      openAssignBookModal(assignBtn.dataset.assignBook);
      return;
    }
    const card = e.target.closest('.book-card');
    if (!card) return;
    openBook(card.dataset.bookId, false);
  });
  document.getElementById('playerProfilesBtn')?.addEventListener('click', () => {
    if (currentBook) openAssignBookModal(currentBook.id);
  });

  // --- Profiles Modal & Book Assignment ---
  function renderProfilesModal() {
    const list = document.getElementById('profilesList');
    const books = appState.books || [];
    const cards = (appState.profiles || []).map(p => {
      const count = books.filter(b => Array.isArray(b.profileIds) && b.profileIds.includes(p.id)).length;
      const isActive = activeProfileId === p.id;
      const canDelete = (appState.profiles || []).length > 1;
      return `
        <div class="profile-card ${isActive ? 'active' : ''}" data-select-profile="${escapeHtml(p.id)}">
          <div class="profile-card-actions">
            <button type="button" class="profile-mini-act" data-rename-profile="${escapeHtml(p.id)}" title="Rename">✏️</button>
            ${canDelete ? `<button type="button" class="profile-mini-act" data-delete-profile="${escapeHtml(p.id)}" title="Delete">🗑</button>` : ''}
          </div>
          <div class="profile-card-avatar">${escapeHtml(p.avatar || '🎧')}</div>
          <div class="profile-card-name">${escapeHtml(p.name)}</div>
          <div class="profile-card-count">${count} book${count === 1 ? '' : 's'}</div>
        </div>
      `;
    });

    cards.push(`
      <div class="profile-card ${activeProfileId === 'all' ? 'active' : ''}" data-select-profile="all">
        <div class="profile-card-avatar">📚</div>
        <div class="profile-card-name">All Books</div>
        <div class="profile-card-count">${books.length} total</div>
      </div>
    `);

    list.innerHTML = cards.join('');
  }

  function openProfilesModal() {
    renderProfilesModal();
    openModal('profilesModal');
  }

  function openAssignBookModal(bookId) {
    const book = (appState.books || []).find(b => b.id === bookId);
    if (!book) return;
    assigningBookId = bookId;
    document.getElementById('assignBookTitle').textContent = book.title;
    const assigned = new Set(book.profileIds || []);
    document.getElementById('assignProfilesList').innerHTML = (appState.profiles || []).map(p => `
      <label class="assign-row">
        <span class="assign-row-left">
          <span>${escapeHtml(p.avatar || '🎧')}</span>
          <span>${escapeHtml(p.name)}</span>
        </span>
        <input type="checkbox" value="${escapeHtml(p.id)}" ${assigned.has(p.id) ? 'checked' : ''} />
      </label>
    `).join('');
    openModal('assignBookModal');
  }

  document.getElementById('profileSwitcherBtn')?.addEventListener('click', openProfilesModal);

  document.getElementById('profilesList')?.addEventListener('click', async (e) => {
    const renameBtn = e.target.closest('[data-rename-profile]');
    if (renameBtn) {
      e.stopPropagation();
      const pid = renameBtn.dataset.renameProfile;
      const prof = appState.profiles.find(p => p.id === pid);
      const nextName = prompt('Rename profile:', prof?.name || '');
      if (nextName && nextName.trim()) {
        await api(`/api/profiles/${encodeURIComponent(pid)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: nextName.trim() })
        });
        await loadState();
        renderProfilesModal();
        showToast(`Renamed profile to "${nextName.trim()}"`);
      }
      return;
    }

    const delBtn = e.target.closest('[data-delete-profile]');
    if (delBtn) {
      e.stopPropagation();
      const pid = delBtn.dataset.deleteProfile;
      const prof = appState.profiles.find(p => p.id === pid);
      if (!confirm(`Delete profile "${prof?.name}"? (Books stay in All Books, only this profile is removed.)`)) return;
      await api(`/api/profiles/${encodeURIComponent(pid)}`, { method: 'DELETE' });
      if (activeProfileId === pid) activeProfileId = '';
      await loadState();
      renderProfilesModal();
      showToast(`Deleted profile "${prof?.name}"`);
      return;
    }

    const card = e.target.closest('[data-select-profile]');
    if (!card) return;
    activeProfileId = card.dataset.selectProfile;
    localStorage.setItem('audioread_profile', activeProfileId);
    closeModal('profilesModal');
    // Return to library view on profile switch
    playerView.classList.remove('active');
    libraryView.classList.add('active');
    await loadState();
    updateReadDockVisibility();
    showToast(`Switched to ${document.getElementById('activeProfileName').textContent}`);
  });

  document.getElementById('avatarPicker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-emoji]');
    if (!btn) return;
    selectedNewAvatar = btn.dataset.emoji;
    document.querySelectorAll('#avatarPicker .emoji-opt').forEach(b => b.classList.toggle('active', b === btn));
  });

  document.getElementById('createProfileBtn')?.addEventListener('click', async () => {
    const nameInput = document.getElementById('newProfileName');
    const name = nameInput.value.trim();
    if (!name) {
      showToast('Enter a profile name first.');
      return;
    }
    const copyAllBooks = document.getElementById('newProfileCopyBooks').checked;
    try {
      const res = await api('/api/profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, avatar: selectedNewAvatar, copyAllBooks })
      });
      nameInput.value = '';
      document.getElementById('newProfileCopyBooks').checked = false;
      activeProfileId = res.profile.id;
      localStorage.setItem('audioread_profile', activeProfileId);
      await loadState();
      closeModal('profilesModal');
      playerView.classList.remove('active');
      libraryView.classList.add('active');
      updateReadDockVisibility();
      showToast(`✅ Created & switched to "${res.profile.name}"!`);
    } catch (err) {
      showToast(err.message, 4000);
    }
  });

  document.getElementById('saveAssignProfilesBtn')?.addEventListener('click', async () => {
    if (!assigningBookId) return;
    const checked = [...document.querySelectorAll('#assignProfilesList input[type="checkbox"]:checked')].map(i => i.value);
    try {
      await api(`/api/books/${encodeURIComponent(assigningBookId)}/profiles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileIds: checked })
      });
      await loadState();
      closeModal('assignBookModal');
      showToast('✅ Book profiles updated!');
    } catch (err) {
      showToast(err.message, 4000);
    }
  });
  document.getElementById('searchInput').addEventListener('input', renderLibrary);
  document.getElementById('authorFilter').addEventListener('change', renderLibrary);
  document.getElementById('statusFilter')?.addEventListener('change', renderLibrary);

  // Chapters & Bookmarks Modal
  document.getElementById('openChaptersBtn').addEventListener('click', openChaptersDrawer);
  document.getElementById('chapterPillBtn').addEventListener('click', openChaptersDrawer);
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab).classList.add('active');
    });
  });
  document.getElementById('chaptersList').addEventListener('click', (e) => {
    const item = e.target.closest('[data-jump-chapter]');
    if (!item) return;
    closeModal('chaptersModal');
    loadChapter(parseInt(item.dataset.jumpChapter, 10), 0, isPlaying);
  });
  document.getElementById('bookmarksList').addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-del-bm]');
    if (delBtn) {
      e.stopPropagation();
      const res = await api(`/api/books/${encodeURIComponent(currentBook.id)}/bookmarks/${delBtn.dataset.delBm}?profileId=${encodeURIComponent(activeProfileId)}`, { method: 'DELETE' });
      appState.bookmarks[currentBook.id] = res.bookmarks;
      renderBookmarksList();
      return;
    }
    const item = e.target.closest('[data-bm-chapter]');
    if (!item) return;
    closeModal('chaptersModal');
    await loadChapter(parseInt(item.dataset.bmChapter, 10), parseInt(item.dataset.bmChunk, 10), true);
  });

  // Delete book
  document.getElementById('deleteBookBtn').addEventListener('click', async () => {
    if (!currentBook) return;
    if (!confirm(`Remove "${currentBook.title}" from AudioRead? (Your original Calibre file is untouched.)`)) return;
    audioEl.pause();
    isPlaying = false;
    await api(`/api/books/${encodeURIComponent(currentBook.id)}`, { method: 'DELETE' });
    currentBook = null;
    await loadState();
    playerView.classList.remove('active');
    libraryView.classList.add('active');
    showToast('Book removed from library.');
  });

  // Upload one or multiple books from local device
  document.getElementById('uploadBookInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    let addedCount = 0;
    let lastTitle = '';
    const errors = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      showToast(`Uploading & parsing ${files.length > 1 ? `(${i + 1}/${files.length}) ` : ''}${file.name}...`, 6000);
      const fd = new FormData();
      fd.append('ebook', file);
      if (activeProfileId) fd.append('profileId', activeProfileId);
      try {
        const res = await api('/api/books/upload', { method: 'POST', body: fd });
        addedCount++;
        lastTitle = res.book?.title || file.name;
      } catch (err) {
        errors.push(`${file.name}: ${err.message}`);
      }
    }
    e.target.value = '';
    if (addedCount > 0) {
      await loadState();
      const profLabel = document.getElementById('activeProfileName')?.textContent || 'library';
      showToast(addedCount === 1
        ? `✅ Added "${lastTitle}" to ${profLabel}!`
        : `✅ Added ${addedCount} books to ${profLabel}!`, 4500);
    }
    if (errors.length > 0) {
      showToast(`⚠️ ${errors[0]}`, 5500);
    }
  });

  // Clean Unified Book Source Switcher (auto-matches Google Sign-In vs Local/Email Account)
  function setBookSourceTab(mode) {
    const isGoogle = mode === 'google';
    document.getElementById('sourceTabGoogle')?.classList.toggle('active', isGoogle);
    document.getElementById('sourceTabLocal')?.classList.toggle('active', !isGoogle);
    document.getElementById('bookSourceGooglePane')?.classList.toggle('hidden', !isGoogle);
    document.getElementById('bookSourceLocalPane')?.classList.toggle('hidden', isGoogle);
  }
  window.__audioreadApplyAuthSource = setBookSourceTab;

  document.getElementById('sourceTabGoogle')?.addEventListener('click', () => setBookSourceTab('google'));
  document.getElementById('sourceTabLocal')?.addEventListener('click', () => setBookSourceTab('local'));

  document.getElementById('chooseLocalBooksBtn')?.addEventListener('click', () => {
    document.getElementById('uploadBookInput')?.click();
  });

  document.getElementById('pickLocalFolderBtn')?.addEventListener('click', async () => {
    if (window.desktopFiles?.pickFolder) {
      const picked = await window.desktopFiles.pickFolder();
      if (!picked?.canceled && picked?.path) {
        const inp = document.getElementById('calibreDirInput');
        if (inp) inp.value = picked.path;
        await syncCalibre();
      }
    } else {
      // On Web/Mobile/Pi, open the local file chooser directly
      document.getElementById('uploadBookInput')?.click();
    }
  });

  // Sync Calibre
  async function syncCalibre() {
    showToast('Syncing Calibre library...', 5000);
    try {
      const calibreDir = document.getElementById('calibreDirInput').value.trim();
      const res = await api('/api/calibre/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ calibreDir: calibreDir || undefined, profileId: activeProfileId })
      });
      await loadState();
      showToast(`📚 Sync complete: ${res.added} added, ${res.skipped} already in library (${res.totalBooks} total).`, 4500);
    } catch (err) {
      showToast(err.message, 5000);
    }
  }
  document.getElementById('syncCalibreBtn').addEventListener('click', syncCalibre);
  document.getElementById('settingsSyncBtn').addEventListener('click', syncCalibre);

  document.getElementById('syncGdriveBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('syncGdriveBtn');
    const folderUrl = document.getElementById('googleDriveUrlInput').value.trim();
    if (!folderUrl) {
      showToast('Paste a Google Drive folder URL first.');
      return;
    }
    const orig = btn.textContent;
    btn.textContent = '⏳ Syncing...';
    btn.disabled = true;
    showToast('☁️ Scanning Google Drive folder for ebooks...', 6000);
    try {
      const res = await api('/api/cloud/sync-gdrive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderUrl, profileId: activeProfileId })
      });
      await loadState();
      const errNote = res.errors?.length ? ` (${res.errors.length} failed)` : '';
      showToast(`☁️ Google Drive sync: ${res.added} added, ${res.skipped} already synced${errNote}.`, 5000);
    } catch (err) {
      showToast(err.message, 5500);
    } finally {
      btn.textContent = orig;
      btn.disabled = false;
    }
  });

  // Settings Modal Wiring
  document.getElementById('openSettingsBtn').addEventListener('click', () => {
    populateSettingsUI();
    openModal('settingsModal');
  });
  document.getElementById('apiStatusPill').addEventListener('click', () => {
    populateSettingsUI();
    openModal('settingsModal');
  });
  document.getElementById('cloudSyncBadge')?.addEventListener('click', () => {
    populateSettingsUI();
    openModal('settingsModal');
  });
  document.querySelectorAll('.close-modal').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.modal-backdrop').forEach(bg => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.classList.add('hidden');
    });
  });

  document.getElementById('engineSelect').addEventListener('change', (e) => {
    toggleEngineSections(e.target.value);
  });

  document.getElementById('loadAllEdgeVoicesBtn').addEventListener('click', async () => {
    const btn = document.getElementById('loadAllEdgeVoicesBtn');
    btn.textContent = 'Loading 318 voices...';
    try {
      const res = await api('/api/voices/edge-all');
      if (res.voices?.length) {
        const existingIds = new Set(allEdgeVoices.map(v => v.id));
        for (const v of res.voices) {
          if (!existingIds.has(v.id)) allEdgeVoices.push(v);
        }
        renderEdgeVoiceDropdown(document.getElementById('edgeVoiceSelect').value);
        showToast(`Loaded ${res.voices.length} free Microsoft Edge Neural voices!`);
      }
    } catch (err) {
      showToast(err.message, 4500);
    } finally {
      btn.textContent = '+ Load All 318 Edge Voices';
    }
  });

  document.getElementById('toggleKeyVisBtn').addEventListener('click', () => {
    const inp = document.getElementById('apiKeyInput');
    const btn = document.getElementById('toggleKeyVisBtn');
    inp.type = inp.type === 'password' ? 'text' : 'password';
    btn.textContent = inp.type === 'password' ? 'Show' : 'Hide';
  });

  document.getElementById('stylePresetSelect').addEventListener('change', (e) => {
    if (e.target.value !== '__custom__') {
      document.getElementById('styleCustomInput').value = e.target.value;
    }
  });

  document.getElementById('loadExtendedVoicesBtn').addEventListener('click', async () => {
    const btn = document.getElementById('loadExtendedVoicesBtn');
    btn.textContent = 'Loading...';
    try {
      const res = await api('/api/voices/extended');
      if (res.voices?.length) {
        const existingIds = new Set(allVoices.map(v => v.id));
        for (const v of res.voices) {
          if (!existingIds.has(v.id)) allVoices.push(v);
        }
        renderVoiceDropdown(document.getElementById('voiceSelect').value);
        showToast(`Loaded ${res.voices.length} Extended Audiobook voices!`);
      } else {
        showToast('No additional extended voices returned.');
      }
    } catch (err) {
      showToast(err.message, 4500);
    } finally {
      btn.textContent = '+ Load Extended Audiobook Library';
    }
  });

  document.getElementById('testVoiceBtn').addEventListener('click', async () => {
    const btn = document.getElementById('testVoiceBtn');
    const orig = btn.textContent;
    const engine = document.getElementById('engineSelect').value;
    btn.textContent = '⏳ Generating...';
    btn.disabled = true;
    try {
      const res = await fetch('/api/tts/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engine,
          edgeVoice: document.getElementById('edgeVoiceSelect').value,
          kokoroVoice: document.getElementById('kokoroVoiceSelect')?.value || 'am_michael',
          apiKey: document.getElementById('apiKeyInput').value.trim() || undefined,
          voice: document.getElementById('voiceSelect').value,
          model: document.getElementById('modelSelect').value,
          style: document.getElementById('styleCustomInput').value.trim()
        })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Preview failed (${res.status})`);
      }
      const blob = await res.blob();
      const previewAudio = new Audio(URL.createObjectURL(blob));
      previewAudio.play();
      const label = engine === 'edge'
        ? document.getElementById('edgeVoiceSelect').selectedOptions[0]?.textContent?.split(' — ')[0]
        : document.getElementById('voiceSelect').value;
      showToast(`🔊 Playing ${label} preview`);
    } catch (err) {
      showToast(err.message, 5000);
    } finally {
      btn.textContent = orig;
      btn.disabled = false;
    }
  });

  async function saveAllSettings() {
    const payload = {
      engine: document.getElementById('engineSelect').value,
      edgeVoice: document.getElementById('edgeVoiceSelect').value,
      kokoroVoice: document.getElementById('kokoroVoiceSelect')?.value || 'am_michael',
      model: document.getElementById('modelSelect').value,
      voice: document.getElementById('voiceSelect').value,
      style: document.getElementById('styleCustomInput').value.trim(),
      calibreDir: document.getElementById('calibreDirInput').value.trim(),
      googleDriveUrl: document.getElementById('googleDriveUrlInput')?.value.trim() || '',
      cloudAutoSync: Boolean(document.getElementById('cloudAutoSyncToggle')?.checked)
    };
    const newKey = document.getElementById('apiKeyInput').value.trim();
    if (newKey) payload.apiKey = newKey;

    try {
      await api('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      await loadState();
      if (currentBook && currentChapterData) {
        const refreshed = await api(`/api/books/${encodeURIComponent(currentBook.id)}/chapters/${currentChapterIndex}`);
        currentChapterData = refreshed;
        updateChapterCacheLabel();
        renderTranscript();
        updatePassageUI();
      }
      closeModal('settingsModal');
      window.AudioReadCloudSync?.schedulePush();
      showToast('✅ All settings saved!');
    } catch (err) {
      showToast(err.message, 4000);
    }
  }

  function updateLibraryQueueUI(q) {
    const statusEl = document.getElementById('libraryQueueStatus');
    const stopBtn = document.getElementById('stopLibraryPregenBtn');
    const startBtn = document.getElementById('pregenAllLibraryBtn');
    if (!statusEl) return;
    if (q && q.running) {
      statusEl.textContent = `⏳ Building "${q.activeBookTitle}": ${q.completed}/${q.total} (${q.percent}%)` +
        (q.queuedCount > 0 ? ` • +${q.queuedCount} queued` : '');
      statusEl.classList.remove('hidden');
      stopBtn?.classList.remove('hidden');
      if (startBtn) startBtn.disabled = true;
      if (q.activeBookId) {
        const cardBadge = document.querySelector(`.book-card[data-book-id="${CSS.escape(q.activeBookId)}"] .book-audio-badge`);
        if (cardBadge) {
          cardBadge.className = 'book-audio-badge building';
          cardBadge.textContent = `⏳ ${q.percent}%`;
        }
      }
      if (!libraryQueuePoll) {
        libraryQueuePoll = setInterval(async () => {
          try {
            const st = await api('/api/library/pregenerate/status');
            appState.audioQueue = st;
            updateLibraryQueueUI(st);
            if (!st.running) {
              clearInterval(libraryQueuePoll);
              libraryQueuePoll = null;
              await loadState();
              showToast('✅ Background library audio generation complete!');
            }
          } catch { /* ignore */ }
        }, 3000);
      }
    } else {
      statusEl.classList.add('hidden');
      stopBtn?.classList.add('hidden');
      if (startBtn) startBtn.disabled = false;
    }
  }

  document.getElementById('autoPregenImportToggle')?.addEventListener('change', async (e) => {
    try {
      await api('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoPregenOnImport: Boolean(e.target.checked) })
      });
      showToast(e.target.checked ? '✅ New books will auto-generate audio on import!' : 'Auto-generate on import disabled');
    } catch (err) {
      showToast(err.message, 4000);
    }
  });

  document.getElementById('pregenAllLibraryBtn')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/library/pregenerate', { method: 'POST' });
      appState.audioQueue = res.status;
      updateLibraryQueueUI(res.status);
      showToast(res.queued > 0
        ? `⚡ Queued ${res.queued} book(s) for background audio generation on your Pi!`
        : '✅ Every book in your library is already cached!', 4500);
    } catch (err) {
      showToast(err.message, 4500);
    }
  });

  document.getElementById('stopLibraryPregenBtn')?.addEventListener('click', async () => {
    await api('/api/library/pregenerate/stop', { method: 'POST' });
    showToast('Stopping background library queue...');
  });

  document.getElementById('saveSettingsBtn').addEventListener('click', saveAllSettings);
  document.getElementById('saveSettingsBottomBtn')?.addEventListener('click', saveAllSettings);
  document.getElementById('cloudAutoSyncToggle')?.addEventListener('change', async (e) => {
    try {
      await api('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cloudAutoSync: Boolean(e.target.checked) })
      });
      showToast(e.target.checked ? '✅ Auto-sync enabled (every 10 min)' : 'Auto-sync disabled');
    } catch (err) {
      showToast(err.message, 4000);
    }
  });

  document.getElementById('clearAllCacheBtn').addEventListener('click', async () => {
    if (!confirm('Clear all cached WAV audio files? (Your books and progress will be kept.)')) return;
    await api('/api/cache/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await loadState();
    showToast('Audio cache cleared.');
  });

  document.getElementById('dedupeBooksBtn')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/books/deduplicate', { method: 'POST' });
      await loadState();
      showToast(res.removed > 0
        ? `🧹 Removed ${res.removed} duplicate book${res.removed === 1 ? '' : 's'} (${res.totalBooks} unique books kept)!`
        : `✅ No duplicates found (${res.totalBooks} unique books).`, 4500);
    } catch (err) {
      showToast(err.message, 4000);
    }
  });

  document.getElementById('exportBackupBtn').addEventListener('click', () => {
    window.location.href = '/api/export-backup';
  });

  document.getElementById('importBackupInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      await api('/api/import-backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed)
      });
      await loadState();
      showToast('✅ Backup restored!');
    } catch (err) {
      showToast(`Restore failed: ${err.message}`, 4500);
    } finally {
      e.target.value = '';
    }
  });

  document.getElementById('resetProgressBtn').addEventListener('click', async () => {
    const profLabel = document.getElementById('activeProfileName')?.textContent || 'this profile';
    if (!confirm(`Reset all listening progress and bookmarks for ${profLabel}? (Your books will stay.)`)) return;
    await api('/api/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileId: activeProfileId })
    });
    await loadState();
    showToast(`Progress reset for ${profLabel}.`);
  });

  document.getElementById('networkLinksList').addEventListener('click', (e) => {
    const code = e.target.closest('[data-copy]');
    if (!code) return;
    navigator.clipboard?.writeText(code.dataset.copy).then(() => showToast('Copied URL!'));
  });

  document.getElementById('checkUpdatesBtn')?.addEventListener('click', async () => {
    const statusEl = document.getElementById('updateStatusText');
    const btn = document.getElementById('checkUpdatesBtn');
    btn.disabled = true;
    statusEl.textContent = 'Checking GitHub Releases...';
    try {
      const res = await fetch('https://api.github.com/repos/bambam1995/audiobook-reader/releases/latest');
      if (!res.ok) throw new Error('Could not reach GitHub Releases');
      const rel = await res.json();
      const latest = String(rel.tag_name || '').replace(/^v/i, '');
      const current = String(appState.appVersion || '1.1.0').replace(/^v/i, '');
      if (latest && latest !== current) {
        statusEl.innerHTML = `New release <strong>v${escapeHtml(latest)}</strong> available — <a href="${escapeHtml(rel.html_url)}" target="_blank" rel="noopener">Download Installer</a>`;
      } else {
        statusEl.textContent = `You are up to date (v${current}).`;
      }
    } catch {
      statusEl.innerHTML = 'View releases at <a href="https://github.com/bambam1995/audiobook-reader/releases" target="_blank" rel="noopener">GitHub Releases</a>';
    } finally {
      btn.disabled = false;
    }
  });

  // Keyboard shortcuts (Space = play/pause, Left/Right = skip)
  document.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (!playerView.classList.contains('active')) return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePlayPause();
    } else if (e.code === 'ArrowLeft') {
      audioEl.currentTime = Math.max(0, audioEl.currentTime - 15);
    } else if (e.code === 'ArrowRight') {
      audioEl.currentTime = Math.min(audioEl.duration || 0, audioEl.currentTime + 30);
    }
  });

  // Desktop App Opt-In Update Button (Electron only)
  if (window.desktopUpdater) {
    const updateBtn = document.getElementById('appUpdateBtn');
    const updateText = document.getElementById('appUpdateText');
    let latestUpdateState = null;

    const renderUpdateBtn = (st) => {
      latestUpdateState = st;
      if (!updateBtn || !updateText) return;
      if (!st || st.status === 'idle' || st.status === 'checking') {
        updateBtn.classList.add('hidden');
        updateBtn.classList.remove('ready');
        updateBtn.disabled = false;
        return;
      }
      updateBtn.classList.remove('hidden');
      if (st.status === 'available') {
        updateBtn.classList.remove('ready');
        updateBtn.disabled = false;
        updateText.textContent = `Update v${st.version}`;
        updateBtn.title = `Click to download AudioRead v${st.version} (optional — your books stay safe)`;
      } else if (st.status === 'downloading') {
        updateBtn.classList.remove('ready');
        updateBtn.disabled = true;
        updateText.textContent = `Downloading ${st.percent || 0}%`;
        updateBtn.title = `Downloading AudioRead v${st.version}...`;
      } else if (st.status === 'ready') {
        updateBtn.classList.add('ready');
        updateBtn.disabled = false;
        updateText.textContent = `Restart to Update`;
        updateBtn.title = `AudioRead v${st.version} is ready — click to restart and install`;
      }
    };

    if (updateBtn) {
      updateBtn.addEventListener('click', () => {
        if (!latestUpdateState) return;
        if (latestUpdateState.status === 'available') {
          window.desktopUpdater.downloadUpdate();
        } else if (latestUpdateState.status === 'ready') {
          window.desktopUpdater.installUpdate();
        }
      });
    }

    window.desktopUpdater.onStatus(renderUpdateBtn);
    window.desktopUpdater.getState().then(renderUpdateBtn).catch(() => {});

    // Settings Modal: Version Selector
    const updatesBox = document.getElementById('desktopUpdatesBox');
    const versionSelect = document.getElementById('versionSelect');
    const versionStatusText = document.getElementById('versionStatusText');
    const refreshVersionsBtn = document.getElementById('refreshVersionsBtn');
    const installSelectedBtn = document.getElementById('installSelectedVersionBtn');
    let cachedReleases = [];
    let currentInstalledVersion = '';

    if (updatesBox) {
      updatesBox.classList.remove('hidden');
      document.getElementById('webUpdatesBox')?.classList.add('hidden');

      const loadVersionsList = async () => {
        if (!versionSelect || !versionStatusText) return;
        versionStatusText.textContent = 'Checking GitHub Releases…';
        if (refreshVersionsBtn) refreshVersionsBtn.disabled = true;
        try {
          const data = await window.desktopUpdater.listReleases();
          cachedReleases = data.releases || [];
          currentInstalledVersion = data.currentVersion || '';
          if (cachedReleases.length === 0) {
            versionSelect.innerHTML = `<option value="">No releases found</option>`;
            versionStatusText.textContent = `Current version: v${currentInstalledVersion || '?'}`;
            return;
          }
          versionSelect.innerHTML = cachedReleases.map((r) => {
            const tags = [];
            if (r.isLatest) tags.push('Latest');
            if (r.version === currentInstalledVersion) tags.push('Current');
            const suffix = tags.length ? ` (${tags.join(' • ')})` : '';
            return `<option value="${escapeHtml(r.version)}">v${escapeHtml(r.version)}${suffix}</option>`;
          }).join('');
          const latest = cachedReleases[0];
          versionStatusText.textContent = latest.version === currentInstalledVersion
            ? `Installed: v${currentInstalledVersion} — You're on the latest version!`
            : `Installed: v${currentInstalledVersion} • Latest available: v${latest.version}`;
        } catch (err) {
          versionStatusText.textContent = `Could not load versions (${err.message})`;
        } finally {
          if (refreshVersionsBtn) refreshVersionsBtn.disabled = false;
        }
      };

      if (refreshVersionsBtn) {
        refreshVersionsBtn.addEventListener('click', loadVersionsList);
      }

      if (installSelectedBtn && versionSelect) {
        installSelectedBtn.addEventListener('click', async () => {
          const chosen = cachedReleases.find(r => r.version === versionSelect.value);
          if (!chosen) return;
          if (chosen.version === currentInstalledVersion) {
            showToast(`You are already running v${currentInstalledVersion}!`);
            return;
          }
          // On Windows, if choosing Latest and autoUpdater already sees it, use 1-click in-app updater
          if (
            latestUpdateState &&
            latestUpdateState.platform === 'win32' &&
            chosen.isLatest &&
            latestUpdateState.version === chosen.version
          ) {
            if (latestUpdateState.status === 'ready') {
              window.desktopUpdater.installUpdate();
            } else if (latestUpdateState.status === 'available') {
              window.desktopUpdater.downloadUpdate();
              showToast(`Downloading AudioRead v${chosen.version}… watch the top bar!`);
            }
            return;
          }
          // Otherwise (older rollback version, or Mac .dmg), open that version's direct installer download
          await window.desktopUpdater.openReleaseDownload(chosen.downloadUrl);
          showToast(`Opening installer download for v${chosen.version}…`);
        });
      }

      // Refresh the version list whenever the user opens Settings
      document.getElementById('openSettingsBtn')?.addEventListener('click', () => {
        loadVersionsList();
      });
    }
  }

  // Boot!
  loadState().catch(err => showToast(`Failed to load app: ${err.message}`, 6000));
})();
