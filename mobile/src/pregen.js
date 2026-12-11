import { getCachedAudioKeys } from './db.js';
import { canPregenerateAudio, getPassageCacheKey, pregenPassage } from './tts.js';

let activeJob = null;

export function isPregenRunning() {
  return Boolean(activeJob && !activeJob.aborted);
}

export function stopPregen() {
  if (activeJob) {
    activeJob.aborted = true;
  }
}

export async function getBookCacheStats(bookContent, activeChapterIndex, settings) {
  if (!bookContent || !canPregenerateAudio(settings)) {
    return {
      supported: false,
      chCached: 0,
      chTotal: 0,
      bookCached: 0,
      bookTotal: 0,
      perChapter: []
    };
  }

  const keySet = await getCachedAudioKeys();
  const chapters = bookContent.chapters || [];
  let bookCached = 0;
  let bookTotal = 0;
  const perChapter = [];

  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i];
    const chunks = ch?.chunks || [];
    let cached = 0;
    const keys = await Promise.all(chunks.map(c => getPassageCacheKey(c.text, settings)));
    for (const k of keys) {
      if (k && keySet.has(k)) cached++;
    }
    perChapter.push({ index: i, cached, total: chunks.length });
    bookCached += cached;
    bookTotal += chunks.length;
  }

  const cur = perChapter[activeChapterIndex] || { cached: 0, total: 0 };
  return {
    supported: true,
    chCached: cur.cached,
    chTotal: cur.total,
    bookCached,
    bookTotal,
    perChapter
  };
}

export async function runPregenTasks({ tasks, label, settings, onProgress, onComplete }) {
  if (isPregenRunning()) {
    throw new Error('Audio generation is already running. Tap Stop first.');
  }

  const list = Array.isArray(tasks) ? tasks : [];
  const total = list.length;
  if (total === 0) {
    const emptyRes = { aborted: false, done: 0, total: 0, generated: 0, skipped: 0, failed: 0, stoppedOnError: null };
    onComplete?.(emptyRes);
    return emptyRes;
  }

  const job = {
    label: label || 'Audio',
    total,
    done: 0,
    generated: 0,
    skipped: 0,
    failed: 0,
    aborted: false
  };
  activeJob = job;

  let wakeLock = null;
  try {
    wakeLock = await navigator.wakeLock?.request?.('screen');
  } catch {
    /* ignore */
  }

  let consecutiveFailures = 0;
  let stoppedOnError = null;

  try {
    const keySet = await getCachedAudioKeys();
    const pending = [];

    for (const task of list) {
      const k = await getPassageCacheKey(task.text, settings);
      if (k && keySet.has(k)) {
        job.done++;
        job.skipped++;
      } else {
        pending.push(task);
      }
    }

    const emitProgress = (currentTitle = '') => {
      const percent = Math.min(100, Math.round((job.done / total) * 100));
      onProgress?.({
        label: job.label,
        done: job.done,
        total,
        percent,
        generated: job.generated,
        skipped: job.skipped,
        failed: job.failed,
        currentTitle
      });
    };

    emitProgress(pending[0]?.chapterTitle || job.label);

    if (pending.length > 0 && !job.aborted) {
      const concurrency = settings?.engine === 'edge' ? 2 : 1;
      let cursor = 0;

      const worker = async () => {
        while (!job.aborted) {
          const idx = cursor++;
          if (idx >= pending.length) break;
          const task = pending[idx];
          try {
            const outcome = await pregenPassage(task.text, settings);
            consecutiveFailures = 0;
            if (outcome === 'cached') job.skipped++;
            else job.generated++;
          } catch (err) {
            job.failed++;
            consecutiveFailures++;
            if (consecutiveFailures >= 5 && !stoppedOnError) {
              stoppedOnError = err?.message || 'Stopped after repeated TTS errors.';
              job.aborted = true;
            }
          } finally {
            job.done++;
            emitProgress(task.chapterTitle || task.bookTitle || job.label);
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }

    const result = {
      aborted: job.aborted,
      done: job.done,
      total,
      generated: job.generated,
      skipped: job.skipped,
      failed: job.failed,
      stoppedOnError
    };
    activeJob = null;
    onComplete?.(result);
    return result;
  } finally {
    if (activeJob === job) activeJob = null;
    try { await wakeLock?.release?.(); } catch { /* ignore */ }
  }
}
