// scripts/quran_v2_engine.mjs - Universal Engine for New Quran Workflow
// Reciter: Sheikh Muhammad Siddiq Al-Minshawi (Murattal)
// Standards: 10s per image | 300ms xfade dissolve | 2-5 words with English | Auto State Resume
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync, execFile } from 'child_process';
import { promisify } from 'util';
import { chromium } from 'playwright';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT_DIR, 'output');
const JOBS_DIR = path.join(ROOT_DIR, 'jobs');
const OVERLAYS_DIR = path.join(ROOT_DIR, 'assets', 'overlays');
const CHAPTERS_DIR = path.join(ROOT_DIR, 'assets', 'audio', 'chapters');
const STATE_FILE = path.join(JOBS_DIR, 'quran_v2_progress_state.json');
const QUEUE_FILE = path.join(JOBS_DIR, 'quran_v2_publish_queue.json');

const FLOW_TOKEN_FILE = 'C:/Users/majji/.flow-mcp/token';
const FLOW_API_BASE = 'http://127.0.0.1:8787/api';

[OUTPUT_DIR, JOBS_DIR, CHAPTERS_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

import { THEMATIC_CATEGORIES, CATEGORY_ROTATION, resolveCategoryKey } from './quran_v2_categories.mjs';

export { THEMATIC_CATEGORIES, CATEGORY_ROTATION };

export function loadState() {
  if (fs.existsSync(STATE_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
    } catch {}
  }
  return {
    currentSurah: 1,
    nextAyah: 1,
    reciter: 'Sheikh Muhammad Siddiq Al-Minshawi',
    reciterId: 9,
    history: []
  };
}

export function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
}

export async function checkFlow() {
  const token = fs.readFileSync(FLOW_TOKEN_FILE, 'utf-8').trim();
  const res = await fetch(`${FLOW_API_BASE}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-flow-token': token },
    body: JSON.stringify({ detailed: true })
  });
  if (!res.ok) throw new Error(`Flow status check failed: ${res.status}`);
  const data = await res.json();
  return data.flow || {};
}

export async function calculateNextBatch(surah = 2, startAyah = 1, startWord = 1, minSec = 60.0, maxSec = 75.0) {
  const res = await fetch(`https://api.quran.com/api/v4/chapter_recitations/9/${surah}?segments=true`);
  const data = await res.json();
  const ts = data.audio_file.timestamps;

  let accumulated = 0;
  let endAyah = startAyah;
  let endWord = null;
  let nextAyah = startAyah + 1;
  let nextWord = 1;

  for (let a = startAyah; a <= ts.length; a++) {
    const item = ts.find(t => t.verse_key === `${surah}:${a}`);
    if (!item) break;
    const segs = item.segments || [];
    const curStartW = (a === startAyah && startWord > 1) ? startWord : 1;

    // Locate starting segment for curStartW
    let startSegIdx = 0;
    if (curStartW > 1 && segs.length > 0) {
      const idx = segs.findIndex(s => s[0] >= curStartW);
      startSegIdx = idx >= 0 ? idx : 0;
    }

    const sliceStartMs = (curStartW > 1 && segs[startSegIdx]) ? segs[startSegIdx][1] : item.timestamp_from;
    const dur = (item.timestamp_to - sliceStartMs) / 1000;

    if (accumulated >= minSec && (accumulated + dur > maxSec)) {
      break;
    }

    if (accumulated + dur <= maxSec) {
      accumulated += dur;
      endAyah = a;
      endWord = null;
      nextAyah = a + 1;
      nextWord = 1;
      if (accumulated >= minSec) {
        break;
      }
      continue;
    }

    // Adding the full ayah would exceed maxSec (while accumulated < minSec).
    // Split cleanly at a non-repeated word boundary inside this ayah to stay within [minSec, maxSec].
    if (segs.length > 0) {
      const n = segs.length;
      const suffixMinWord = new Array(n);
      suffixMinWord[n - 1] = segs[n - 1][0];
      for (let k = n - 2; k >= 0; k--) {
        suffixMinWord[k] = Math.min(segs[k][0], suffixMinWord[k + 1]);
      }

      let bestInWindow = null;
      let bestUnderMax = null;

      for (let k = startSegIdx; k < n - 1; k++) {
        const w = segs[k][0];
        // Only split where all remaining segments are strictly > w (never mid-repeat)
        if (suffixMinWord[k + 1] <= w) continue;

        const partDur = (segs[k][2] - sliceStartMs) / 1000;
        const totalWithPart = accumulated + partDur;
        if (totalWithPart <= maxSec) {
          bestUnderMax = { endWord: w, totalDur: totalWithPart };
          if (totalWithPart >= minSec) {
            bestInWindow = { endWord: w, totalDur: totalWithPart };
            // Prefer landing right around ~65-68s if available
            if (totalWithPart >= 64.0) break;
          }
        }
      }

      const chosen = bestInWindow || bestUnderMax;
      if (chosen) {
        accumulated = chosen.totalDur;
        endAyah = a;
        endWord = chosen.endWord;
        nextAyah = a;
        nextWord = chosen.endWord + 1;
        break;
      }
    }

    // Fallback if ayah has no segment split points
    accumulated += dur;
    endAyah = a;
    endWord = null;
    nextAyah = a + 1;
    nextWord = 1;
    break;
  }

  return { surah, startAyah, endAyah, startWord, endWord, nextAyah, nextWord, duration: accumulated };
}

export async function runNextSequentialVideo(categoryOverride = null) {
  const state = loadState();
  const surah = state.currentSurah || 2;
  const startAyah = state.nextAyah || 1;
  const startWord = state.nextWord || 1;
  const seriesNumber = (state.history ? state.history.length : 0) + 1;

  const category = categoryOverride
    ? resolveCategoryKey(categoryOverride)
    : CATEGORY_ROTATION[(seriesNumber - 1) % CATEGORY_ROTATION.length];

  console.log(`[Quran V2 Engine] Calculating optimal range from Surah ${surah}:${startAyah} (word ${startWord})...`);
  const batch = await calculateNextBatch(surah, startAyah, startWord, 60.0, 75.0);
  console.log(`[Quran V2 Engine] Optimal range found: Surah ${surah}:${batch.startAyah}(w${batch.startWord})-${batch.endAyah}(w${batch.endWord || 'end'}) (~${batch.duration.toFixed(2)}s)`);

  const { produceQuranV2Video } = await import('./produce_quran_v2_batch.mjs');
  return produceQuranV2Video({
    surah,
    startAyah: batch.startAyah,
    endAyah: batch.endAyah,
    startWord: batch.startWord,
    endWord: batch.endWord,
    category,
    seriesNumber
  });
}

console.log('[Quran V2 Engine] Universal engine loaded.');

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const catArgIdx = process.argv.indexOf('--category');
  const cat = catArgIdx >= 0 ? process.argv[catArgIdx + 1] : null;
  runNextSequentialVideo(cat).catch(err => {
    console.error('[Quran V2 Engine] Fatal error:', err);
    process.exit(1);
  });
}
