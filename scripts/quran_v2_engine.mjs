// scripts/quran_v2_engine.mjs - Universal Engine for Quran V2 Studio (Sheikh Ahmad Al Shalabi / Way2Quran)
// Standards: 15s per image | 500ms xfade dissolve | Boxless floating Uthmani + English | Way2Quran + faster-whisper alignment
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT_DIR, 'output');
const JOBS_DIR = path.join(ROOT_DIR, 'jobs');
const CHAPTERS_DIR = path.join(ROOT_DIR, 'assets', 'audio', 'chapters');
const SCRATCH_DIR = path.join(ROOT_DIR, 'scratch');
const STATE_FILE = path.join(JOBS_DIR, 'quran_v2_progress_state.json');

const FLOW_TOKEN_FILE = 'C:/Users/majji/.flow-mcp/token';
const FLOW_API_BASE = 'http://127.0.0.1:8787/api';
const PYTHON_WHISPER = 'C:/Users/majji/.cache/watch/whisperx-venv/Scripts/python.exe';
const ALIGNER_SCRIPT = path.join(__dirname, 'align_shalabi_batch.py');
const WAY2QURAN_BASE = 'https://media.way2quran.com/ahmed-galal-al-shalabi/hafs-an-asim';

[OUTPUT_DIR, JOBS_DIR, CHAPTERS_DIR, SCRATCH_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

import { THEMATIC_CATEGORIES, CATEGORY_ROTATION, resolveCategoryKey } from './quran_v2_categories.mjs';

export { THEMATIC_CATEGORIES, CATEGORY_ROTATION };

export function loadState() {
  if (fs.existsSync(STATE_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
    } catch {}
  }
  return {
    currentSurah: 2,
    nextAyah: 6,
    nextWord: 1,
    nextAudioOffsetSec: 62.90,
    reciter: 'Sheikh Ahmad Al Shalabi',
    reciterArabic: 'الشيخ أحمد الشلبي',
    source: 'way2quran.com',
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

export async function ensureShalabiSurahMp3(surah) {
  const mp3Path = path.join(CHAPTERS_DIR, `surah_${surah}_shalabi.mp3`);
  if (fs.existsSync(mp3Path) && fs.statSync(mp3Path).size > 10000) {
    return mp3Path;
  }
  const padded = String(surah).padStart(3, '0');
  const url = `${WAY2QURAN_BASE}/${padded}.mp3`;
  console.log(`[Way2Quran] Downloading Surah ${surah} (Sheikh Ahmad Al Shalabi) from ${url}...`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Way2Quran download failed for Surah ${surah}: HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(mp3Path, buf);
  console.log(`[Way2Quran] Cached ${mp3Path} (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);
  return mp3Path;
}

export async function fetchCanonicalWordsWindow(surah, startAyah, startWord = 1, targetWords = 165) {
  const words = [];
  for (let a = startAyah; a <= 286; a++) {
    const verseKey = `${surah}:${a}`;
    let vRes = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(
          `https://api.quran.com/api/v4/verses/by_key/${verseKey}?words=true&translations=131&word_fields=text_uthmani,text_imlaei`
        );
        if (res.status === 404) {
          vRes = null;
          break;
        }
        const json = await res.json();
        if (json && json.verse) {
          vRes = json;
          break;
        }
      } catch (err) {
        if (attempt === 3) throw err;
        await new Promise(r => setTimeout(r, 1500));
      }
    }
    if (!vRes || !vRes.verse) break;

    const verseWords = vRes.verse.words.filter(w => w.char_type_name === 'word');
    for (const w of verseWords) {
      if (a === startAyah && w.position < startWord) continue;
      words.push({
        ayah: a,
        word_num: w.position,
        uthmani: w.text_uthmani,
        imlaei: w.text_imlaei || w.text_uthmani,
        english: w.translation?.text || ''
      });
    }
    if (words.length >= targetWords) break;
  }
  if (words.length === 0) {
    throw new Error(`No canonical words fetched starting from ${surah}:${startAyah} (word ${startWord})`);
  }
  return words;
}

export async function prepareNextShalabiBatch({
  surah = 2,
  startAyah = 6,
  startWord = 1,
  startOffsetSec = 62.90,
  minSec = 60.0,
  maxSec = 75.0,
  workDir = SCRATCH_DIR
}) {
  const mp3Path = await ensureShalabiSurahMp3(surah);
  const words = await fetchCanonicalWordsWindow(surah, startAyah, startWord, 165);

  const sliceStartSec = Math.max(0, Number(startOffsetSec) || 0);
  const sliceWav = path.join(workDir, `shalabi_s${surah}_a${startAyah}_w${startWord}_slice.wav`);
  const inJson = path.join(workDir, `shalabi_s${surah}_a${startAyah}_w${startWord}_in.json`);
  const outJson = path.join(workDir, `shalabi_s${surah}_a${startAyah}_w${startWord}_out.json`);

  console.log(`[Shalabi Engine] Slicing 160s window from ${sliceStartSec.toFixed(2)}s in ${path.basename(mp3Path)}...`);
  await execFileAsync('ffmpeg', [
    '-y',
    '-ss', sliceStartSec.toFixed(3),
    '-t', '160',
    '-i', mp3Path,
    '-ar', '16000',
    '-ac', '1',
    sliceWav
  ]);

  fs.writeFileSync(
    inJson,
    JSON.stringify({
      surah,
      wav_path: sliceWav,
      slice_start_sec: sliceStartSec,
      min_sec: minSec,
      max_sec: maxSec,
      words
    }, null, 2),
    'utf-8'
  );

  console.log(`[Shalabi Engine] Running faster-whisper forced alignment (${words.length} candidate words)...`);
  await execFileAsync(PYTHON_WHISPER, [ALIGNER_SCRIPT, '--input', inJson, '--output', outJson], {
    maxBuffer: 20 * 1024 * 1024
  });

  const aligned = JSON.parse(fs.readFileSync(outJson, 'utf-8'));
  return {
    surah,
    mp3Path,
    startAyah: aligned.start_ayah,
    endAyah: aligned.end_ayah,
    startWord: aligned.start_word,
    endWord: aligned.end_word,
    nextAyah: aligned.next_ayah,
    nextWord: aligned.next_word,
    nextAudioOffsetSec: aligned.next_audio_offset_sec,
    absStartSec: aligned.abs_start_sec,
    absEndSec: aligned.abs_end_sec,
    duration: aligned.total_duration,
    avgWordSimilarity: aligned.avg_word_similarity,
    chunks: aligned.chunks
  };
}

export async function runNextSequentialVideo(categoryOverride = null) {
  const state = loadState();
  const surah = state.currentSurah || 2;
  const startAyah = state.nextAyah || 6;
  const startWord = state.nextWord || 1;
  const startOffsetSec = state.nextAudioOffsetSec ?? 62.90;
  const seriesNumber = (state.history ? state.history.length : 0) + 1;

  const category = categoryOverride
    ? resolveCategoryKey(categoryOverride)
    : CATEGORY_ROTATION[(seriesNumber - 1) % CATEGORY_ROTATION.length];

  console.log(`[Quran V2 Engine] Preparing Sheikh Ahmad Al Shalabi batch from Surah ${surah}:${startAyah} (word ${startWord}, offset ${startOffsetSec}s)...`);
  const batch = await prepareNextShalabiBatch({
    surah,
    startAyah,
    startWord,
    startOffsetSec,
    minSec: 60.0,
    maxSec: 75.0
  });
  console.log(
    `[Quran V2 Engine] Optimal range aligned: Surah ${surah}:${batch.startAyah}(w${batch.startWord})-${batch.endAyah}(w${batch.endWord || 'end'}) ` +
    `(${batch.duration.toFixed(2)}s, sim=${batch.avgWordSimilarity}, ${batch.chunks.length} cards)`
  );

  const { produceQuranV2Video } = await import('./produce_quran_v2_batch.mjs');
  return produceQuranV2Video({
    surah,
    startAyah: batch.startAyah,
    endAyah: batch.endAyah,
    startWord: batch.startWord,
    endWord: batch.endWord,
    category,
    seriesNumber,
    prealignedBatch: batch
  });
}

console.log('[Quran V2 Engine] Sheikh Ahmad Al Shalabi (Way2Quran) engine loaded.');

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const catArgIdx = process.argv.indexOf('--category');
  const cat = catArgIdx >= 0 ? process.argv[catArgIdx + 1] : null;
  runNextSequentialVideo(cat).catch(err => {
    console.error('[Quran V2 Engine] Fatal error:', err);
    process.exit(1);
  });
}
