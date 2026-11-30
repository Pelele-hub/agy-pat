// scripts/produce_quran_v2_batch.mjs - Production Workhorse for Quran V2 Al Shalabi Series (Way2Quran)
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
const QUEUE_FILE = path.join(JOBS_DIR, 'cloud_publish_queue.json');

const FLOW_TOKEN_FILE = 'C:/Users/majji/.flow-mcp/token';
const FLOW_API_BASE = 'http://127.0.0.1:8787/api';

const GITHUB_REPO = 'Pelele-hub/agy-pat';
const GITHUB_TOKEN_FILE = 'C:/Users/majji/.flow-mcp/github_token';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || (fs.existsSync(GITHUB_TOKEN_FILE) ? fs.readFileSync(GITHUB_TOKEN_FILE, 'utf-8').trim() : '');
const RELEASE_TAG = 'stock-videos';

[OUTPUT_DIR, JOBS_DIR, CHAPTERS_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const SURAHS_META_FILE = path.join(ROOT_DIR, 'assets', 'quran_surahs.json');
function getSurahNames(surahId) {
  try {
    if (fs.existsSync(SURAHS_META_FILE)) {
      const list = JSON.parse(fs.readFileSync(SURAHS_META_FILE, 'utf-8'));
      const entry = Array.isArray(list) ? list.find(s => Number(s.id) === Number(surahId)) : null;
      if (entry) {
        return {
          nameSimple: entry.name_simple || `Surah ${surahId}`,
          nameArabic: entry.name_arabic || String(surahId)
        };
      }
    }
  } catch {}
  return { nameSimple: surahId === 2 ? 'Al-Baqarah' : `${surahId}`, nameArabic: surahId === 2 ? 'البقرة' : `${surahId}` };
}

import { THEMATIC_CATEGORIES, resolveCategoryKey } from './quran_v2_categories.mjs';
import { prepareNextShalabiBatch, ensureShalabiSurahMp3, loadState } from './quran_v2_engine.mjs';
import { generateFacebookAssetsForBatch, loadFbQueue, saveFbQueue } from './render_facebook_cards.mjs';

export { THEMATIC_CATEGORIES };

function getFlowToken() {
  if (!fs.existsSync(FLOW_TOKEN_FILE)) {
    throw new Error(`Flow token not found at: ${FLOW_TOKEN_FILE}. Ensure flow-mcp is running.`);
  }
  return fs.readFileSync(FLOW_TOKEN_FILE, 'utf-8').trim();
}

async function verifyFlowBridge() {
  const token = getFlowToken();
  const res = await fetch(`${FLOW_API_BASE}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-flow-token': token },
    body: JSON.stringify({ detailed: true })
  });
  if (!res.ok) throw new Error(`Flow bridge returned HTTP ${res.status}`);
  const data = await res.json();
  const flow = data.flow || {};
  if (!flow.signedIn || !flow.inProject) {
    throw new Error(`Google Flow is not ready: signedIn=${flow.signedIn}, inProject=${flow.inProject}`);
  }
  console.log(`[Flow Bridge] Connected! Plan: ${flow.plan} | Credits: ${flow.credits_remaining}`);
  return flow;
}

async function ghFetch(url, options = {}) {
  const headers = {
    'Authorization': `Bearer ${GITHUB_TOKEN}`,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'QuranStudio-Uploader',
    ...options.headers
  };
  return fetch(url, { ...options, headers });
}

async function uploadFile(uploadUrlTemplate, filePath, filename, contentType = 'video/mp4') {
  const uploadUrl = uploadUrlTemplate.replace(/\{.*\}/, `?name=${encodeURIComponent(filename)}`);
  const stats = fs.statSync(filePath);

  console.log(`[Upload] Uploading ${filename} (${(stats.size / 1024 / 1024).toFixed(2)} MB)...`);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const stream = fs.createReadStream(filePath);
      const res = await ghFetch(uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Type': contentType,
          'Content-Length': stats.size.toString()
        },
        body: stream,
        duplex: 'half'
      });

      if (!res.ok) {
        const err = await res.text();
        throw new Error(`Upload failed (${res.status}): ${err}`);
      }

      const asset = await res.json();
      console.log(`[Upload] ✓ Successfully uploaded! Permanent URL: ${asset.browser_download_url}`);
      return asset.browser_download_url;
    } catch (upErr) {
      console.warn(`[Upload Warning] Upload attempt ${attempt} failed: ${upErr.message}`);
      if (attempt === 3) throw upErr;
      await sleep(3000);
    }
  }
}

export async function fetchStockRelease() {
  const relRes = await ghFetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/tags/${RELEASE_TAG}`);
  if (!relRes.ok) {
    throw new Error(`Failed to fetch release ${RELEASE_TAG}: ${relRes.status}`);
  }
  return relRes.json();
}

export async function uploadOrReplaceReleaseAsset(release, filePath, filename, contentType = 'video/mp4') {
  const existingAsset = (release.assets || []).find(a => a.name === filename);
  if (existingAsset) {
    console.log(`[Upload] Deleting existing release asset ${filename} (id: ${existingAsset.id})...`);
    await ghFetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/assets/${existingAsset.id}`, { method: 'DELETE' });
    await sleep(1500);
  }
  return uploadFile(release.upload_url, filePath, filename, contentType);
}

export async function produceQuranV2Video({
  surah = 2,
  startAyah,
  endAyah,
  startWord = 1,
  endWord = null,
  category,
  seriesNumber,
  jobId: customJobId = null,
  renderOnly = false,
  outputPath: customOutputPath = null,
  prealignedBatch = null
}) {
  const timestamp = Date.now();
  const jobId = customJobId || `quran_v2_shalabi_${timestamp}`;
  const jobDir = path.join(JOBS_DIR, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const resolvedCategory = resolveCategoryKey(category);

  // --- Step 1: Align Way2Quran Audio & Fetch Quran.com Uthmani + English ---
  let batch = prealignedBatch;
  if (!batch) {
    const state = loadState();
    const startOffset = state.nextAudioOffsetSec ?? 0;
    batch = await prepareNextShalabiBatch({
      surah,
      startAyah: startAyah || state.nextAyah || 1,
      startWord: startWord || state.nextWord || 1,
      startOffsetSec: startOffset,
      minSec: 60.0,
      maxSec: 75.0,
      workDir: jobDir
    });
  }

  const resolvedStartAyah = batch.startAyah;
  const resolvedEndAyah = batch.endAyah;
  const resolvedStartWord = batch.startWord;
  const resolvedEndWord = batch.endWord;
  const totalDuration = batch.duration;
  const chunks = batch.chunks;
  const absStartSec = batch.absStartSec;
  const absEndSec = batch.absEndSec;

  console.log(`\n======================================================`);
  console.log(`[Quran Studio V2] BATCH PRODUCTION (Series #${seriesNumber})`);
  console.log(`Job ID: ${jobId}`);
  console.log(`Reciter: Sheikh Ahmad Al Shalabi (الشيخ أحمد الشلبي) [Way2Quran]`);
  console.log(`Passage: Surah ${surah}:${resolvedStartAyah} (word ${resolvedStartWord}) - ${surah}:${resolvedEndAyah} (word ${resolvedEndWord || 'end'})`);
  console.log(`Category: "${resolvedCategory}"${renderOnly ? ' [RENDER-ONLY TEST MODE]' : ''}`);
  console.log(`======================================================\n`);

  const TARGET_SCENE_SECONDS = 15.0;
  const imageCount = Math.max(3, Math.round(totalDuration / TARGET_SCENE_SECONDS));
  const transitionDur = 0.600; // 600ms seamless silky dissolve with zero dip-to-black
  const sceneDur = (totalDuration + (imageCount - 1) * transitionDur) / imageCount;

  console.log(`\n[Planning] Total Duration: ${totalDuration.toFixed(2)}s`);
  console.log(`[Planning] Scene Count: ${imageCount} scenes (~${sceneDur.toFixed(2)}s per image, ${transitionDur * 1000}ms xfade)`);
  console.log(`[Planning] Subtitle Phrase Cards: ${chunks.length} cards\n`);

  // --- Step 3: Slice Master Audio from Way2Quran Surah MP3 ---
  console.log(`[Audio Engine] Slicing Surah ${surah} (Al Shalabi) from ${absStartSec.toFixed(3)}s to ${absEndSec.toFixed(3)}s...`);
  const sMp3 = batch.mp3Path || await ensureShalabiSurahMp3(surah);
  if (!fs.existsSync(sMp3)) throw new Error(`Missing audio file: ${sMp3}`);

  const masterAudio = path.join(jobDir, 'continuous_master_audio.wav');
  const fadeOutStart = Math.max(0.1, totalDuration - 0.18).toFixed(3);
  const sliceArgs = [
    '-y',
    '-ss', absStartSec.toFixed(3),
    '-to', absEndSec.toFixed(3),
    '-i', sMp3,
    '-af', `afade=t=in:st=0:d=0.04,afade=t=out:st=${fadeOutStart}:d=0.18,loudnorm=I=-16:TP=-1.5:LRA=11`,
    '-ar', '44100',
    '-ac', '2',
    masterAudio
  ];
  await execFileAsync('ffmpeg', sliceArgs);
  console.log(`[Audio Engine] Master audio sliced: ${masterAudio}`);

  // --- Step 4: Render Subtitle Cards via Playwright ---
  console.log(`[Typography Engine] Launching Playwright to render ${chunks.length} subtitle phrase cards...`);
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1080, height: 500 } });

  const cardFiles = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const cardPath = path.join(jobDir, `card_${String(i).padStart(2, '0')}.png`);
    const arabicWords = chunk.arabic.split(/\s+/).length;
    const arFontSize = arabicWords <= 3 ? 56 : (arabicWords === 4 ? 48 : 42);
    const enFontSize = arabicWords <= 3 ? 24 : 22;

    const cardHtml = `
<!DOCTYPE html>
<html dir="rtl" lang="ar">
  <head>
    <link href="https://fonts.googleapis.com/css2?family=Amiri+Quran&family=Plus+Jakarta+Sans:wght@500;600&display=swap" rel="stylesheet">
    <style>
      body {
        margin: 0; padding: 0;
        width: 1080px; height: 500px;
        background: transparent;
        display: flex; flex-direction: column;
        align-items: center; justify-content: center;
        box-sizing: border-box;
      }
      .arabic-text {
        font-family: 'Amiri Quran', serif;
        color: #FFFFFF;
        font-size: ${arFontSize}px;
        line-height: 1.8;
        text-align: center;
        padding: 0 70px;
        text-shadow: 0 4px 24px rgba(0, 0, 0, 0.98), 0 0 14px rgba(0, 0, 0, 0.92);
        filter: drop-shadow(0 0 10px rgba(0, 0, 0, 0.95));
      }
      .english-text {
        font-family: 'Plus Jakarta Sans', sans-serif;
        direction: ltr;
        color: #FDE68A;
        font-size: ${enFontSize}px;
        font-weight: 500;
        letter-spacing: 0.4px;
        line-height: 1.4;
        text-align: center;
        margin-top: 14px;
        padding: 0 90px;
        text-shadow: 0 2px 14px rgba(0, 0, 0, 0.98);
        filter: drop-shadow(0 0 8px rgba(0, 0, 0, 0.95));
      }
    </style>
  </head>
  <body>
    <div class="arabic-text">${chunk.arabic}</div>
    <div class="english-text">${chunk.english}</div>
  </body>
</html>
    `;
    await page.setContent(cardHtml);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(200);
    await page.screenshot({ path: cardPath, omitBackground: true });
    cardFiles.push(cardPath);
  }
  await browser.close();
  console.log(`[Typography Engine] All ${chunks.length} subtitle phrase cards rendered!`);

  // --- Step 5: Google Flow Visual Generation (Per-Scene Resume + Auto-Retry) ---
  const sceneImages = [];
  const missingIndices = [];
  for (let i = 0; i < imageCount; i++) {
    const fPath = path.join(jobDir, `scene_${i + 1}.jpeg`);
    if (fs.existsSync(fPath) && fs.statSync(fPath).size > 0) {
      sceneImages[i] = fPath;
    } else {
      missingIndices.push(i);
    }
  }

  if (missingIndices.length === 0) {
    console.log(`[Flow Visuals] Reusing ${imageCount} existing high-res Flow scenes from ${jobDir}...`);
  } else {
    if (missingIndices.length < imageCount) {
      console.log(`[Flow Visuals] Resuming: ${imageCount - missingIndices.length}/${imageCount} scenes already cached, generating ${missingIndices.length} missing scene(s)...`);
    }
    await verifyFlowBridge();
    const promptsPool = THEMATIC_CATEGORIES[resolvedCategory] || THEMATIC_CATEGORIES.islamic_architecture;
    const startOffset = ((Number(seriesNumber) || 1) - 1) * imageCount;
    const token = getFlowToken();
    const projectName = `QuranV2_${timestamp}`;

    const scenesPayload = missingIndices.map((idx) => {
      const prompt = promptsPool[(startOffset + idx) % promptsPool.length];
      return {
        prompt: prompt.endsWith('.') ? prompt : `${prompt}.`,
        model: 'Nano Banana 2.1',
        aspect_ratio: '9:16',
        download_quality: 'original',
        type: 'image',
        scene: `scene-${String(idx + 1).padStart(2, '0')}`
      };
    });

    console.log(`\n[Flow Visuals] Submitting ${scenesPayload.length} prompt(s) for category: "${resolvedCategory}"...`);
    let genRes;
    for (let gAttempt = 1; gAttempt <= 3; gAttempt++) {
      try {
        genRes = await fetch(`${FLOW_API_BASE}/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-flow-token': token },
          body: JSON.stringify({ project: projectName, scenes: scenesPayload })
        });
        if (genRes.ok) break;
        const err = await genRes.text();
        console.warn(`[Flow Visuals] Generate attempt ${gAttempt} returned ${genRes.status}: ${err}`);
      } catch (e) {
        console.warn(`[Flow Visuals] Generate attempt ${gAttempt} network error: ${e.message}`);
      }
      await sleep(3000);
    }

    if (!genRes || !genRes.ok) {
      throw new Error(`Flow generate failed after 3 attempts`);
    }

    const genData = await genRes.json();
    const submittedJobs = genData.jobs || [];
    const jobToSceneIdx = new Map();
    const retryCounts = new Map();
    const jobIds = submittedJobs.map((j, pos) => {
      jobToSceneIdx.set(j.id, missingIndices[pos]);
      retryCounts.set(j.id, 0);
      return j.id;
    });
    console.log(`[Flow Visuals] Flow jobs submitted: ${jobIds.map(id => id.slice(0, 8)).join(', ')}`);

    console.log(`[Flow Visuals] Waiting for ${jobIds.length} scene(s) to complete (with auto-retry on failure)...`);
    const flowStart = Date.now();
    const savedJobs = new Set();

    while (Date.now() - flowStart < 15 * 60 * 1000) {
      try {
        const waitRes = await fetch(`${FLOW_API_BASE}/wait`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-flow-token': token },
          body: JSON.stringify({ job_ids: jobIds, timeout_seconds: 30 })
        });
        if (waitRes.ok) {
          const waitData = await waitRes.json();
          const currentJobs = waitData.jobs || [];
          const failedToRetry = [];

          for (const j of currentJobs) {
            const sceneIdx = jobToSceneIdx.get(j.id);
            if (j.status === 'done' && j.files?.[0] && !savedJobs.has(j.id)) {
              const targetFile = path.join(jobDir, `scene_${sceneIdx + 1}.jpeg`);
              fs.copyFileSync(j.files[0], targetFile);
              sceneImages[sceneIdx] = targetFile;
              savedJobs.add(j.id);
              console.log(`[Flow Visuals] ✅ Scene ${sceneIdx + 1} ready: ${targetFile}`);
            } else if (j.status === 'failed') {
              const tries = retryCounts.get(j.id) || 0;
              if (tries < 3) {
                retryCounts.set(j.id, tries + 1);
                failedToRetry.push(j.id);
              } else {
                throw new Error(`Flow scene ${sceneIdx + 1} (${j.id}) failed after 3 retries: ${j.error || 'unknown'}`);
              }
            }
          }

          if (failedToRetry.length > 0) {
            console.warn(`[Flow Visuals] Auto-retrying ${failedToRetry.length} failed Flow job(s): ${failedToRetry.join(', ')}`);
            await fetch(`${FLOW_API_BASE}/retry`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-flow-token': token },
              body: JSON.stringify({ job_ids: failedToRetry })
            }).catch(() => {});
          }

          console.log(`[Flow Visuals] Progress: ${savedJobs.size}/${jobIds.length} missing scenes saved.`);
          if (savedJobs.size === jobIds.length) {
            break;
          }
        } else {
          console.warn(`[Flow Visuals] Wait returned status ${waitRes.status}, continuing to poll...`);
        }
      } catch (waitErr) {
        if (waitErr.message?.includes('failed after 3 retries')) throw waitErr;
        console.warn(`[Flow Visuals] Polling connection hiccup (${waitErr.message}), retrying in 4s...`);
      }
      await sleep(4000);
    }

    if (savedJobs.size < jobIds.length) {
      throw new Error(`Flow scenes generation timed out! Finished: ${savedJobs.size}/${jobIds.length}`);
    }
  }

  // --- Step 6: Master FFmpeg Composite Pipeline ---
  console.log(`\n[Composite Engine] Constructing multi-layer filtergraph for ${imageCount} scenes (~${sceneDur.toFixed(2)}s each)...`);
  const phoneFrame = path.join(OVERLAYS_DIR, 'phone_frame_clean.png');
  const outputMp4 = customOutputPath || path.join(OUTPUT_DIR, `${jobId}_output.mp4`);

  const dFrames = Math.ceil(sceneDur * 30);
  const progressNorm = `on/${Math.max(1, dFrames - 1)}`;
  // Smooth cosine ease-in-out (0 -> 1) so camera motion glides naturally like a cinema gimbal
  const ease = `(0.5*(1-cos(PI*(${progressNorm}))))`;
  // Deeper alternating cinematic Ken Burns motions (~15s per scene) at 4K supersampling:
  const cameraProfiles = [
    {
      name: 'deep_zoom_in_rise',
      zoom: `1.00+0.28*(${ease})`,
      x: `iw/2-(iw/zoom/2)+(iw*0.015)*(${ease})`,
      y: `ih/2-(ih/zoom/2)-(ih*0.020)*(${ease})`
    },
    {
      name: 'pan_left_to_right_push',
      zoom: `1.18+0.12*(${ease})`,
      x: `(iw-iw/zoom)*(${ease})`,
      y: `ih/2-(ih/zoom/2)`
    },
    {
      name: 'grand_zoom_out_reveal',
      zoom: `1.30-0.28*(${ease})`,
      x: `iw/2-(iw/zoom/2)`,
      y: `ih/2-(ih/zoom/2)+(ih*0.015)*(1-(${ease}))`
    },
    {
      name: 'pan_right_to_left_push',
      zoom: `1.28-0.10*(${ease})`,
      x: `(iw-iw/zoom)*(1-(${ease}))`,
      y: `ih/2-(ih/zoom/2)`
    },
    {
      name: 'crane_bottom_to_top',
      zoom: `1.24+0.04*(${ease})`,
      x: `iw/2-(iw/zoom/2)`,
      y: `(ih-ih/zoom)*(1-(${ease}))`
    },
    {
      name: 'crane_top_to_bottom',
      zoom: `1.22+0.06*(${ease})`,
      x: `iw/2-(iw/zoom/2)`,
      y: `(ih-ih/zoom)*(${ease})`
    }
  ];

  const inputArgs = [];
  for (let i = 0; i < imageCount; i++) {
    // Single-frame input so scale + zoompan generate exactly dFrames once (not once per looped frame)
    inputArgs.push('-i', sceneImages[i]);
  }
  inputArgs.push('-i', phoneFrame);
  for (let i = 0; i < chunks.length; i++) {
    inputArgs.push('-loop', '1', '-t', totalDuration.toFixed(2), '-i', cardFiles[i]);
  }
  inputArgs.push('-i', masterAudio);

  const maskIdx = imageCount;
  const cardStartIdx = imageCount + 1;
  const audioIdx = imageCount + 1 + chunks.length;

  let f = '';
  // 1. Zoompan for each scene (2.5x 2700x4800 supersampling gives >2076x3692 headroom at 1.30x zoom with fast CPU throughput)
  for (let i = 0; i < imageCount; i++) {
    const p = cameraProfiles[i % cameraProfiles.length];
    console.log(`  [Camera] Scene ${i + 1}: ${p.name}`);
    f += `[${i}:v]scale=2700:4800:flags=lanczos,zoompan=z='${p.zoom}':d=${dFrames}:x='${p.x}':y='${p.y}':s=1080x1920:fps=30,setsar=1,trim=duration=${sceneDur.toFixed(3)},setpts=PTS-STARTPTS[sc${i}];`;
  }

  // 2. Cascade xfade transitions (True 300ms soft dissolve with zero black dip)
  let prevXf = 'sc0';
  let curOffset = sceneDur - transitionDur;
  for (let i = 1; i < imageCount; i++) {
    const outLabel = i === imageCount - 1 ? 'bg_concat' : `xf${i}`;
    f += `[${prevXf}][sc${i}]xfade=transition=fade:duration=${transitionDur.toFixed(3)}:offset=${curOffset.toFixed(3)}[${outLabel}];`;
    prevXf = outLabel;
    curOffset += sceneDur - transitionDur;
  }

  f += `[bg_concat]unsharp=5:5:0.40:5:5:0.0,noise=alls=6:allf=t+u,eq=contrast=1.07:brightness=-0.015:saturation=1.05,vignette=PI/4.8[bg_graded];`;
  f += `[bg_graded][${maskIdx}:v]overlay=0:0[bg_bezeled];`;

  const cardY = 760;
  let prevLayer = 'bg_bezeled';

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const cardIdx = cardStartIdx + i;
    const layerName = i === chunks.length - 1 ? 'v_final' : `layer_${i}`;
    const cardLabel = `card_fade_${i}`;

    const dur = Math.max(0.25, chunk.end - chunk.start);
    const inTarget = chunk.has_pause_before === false ? 0.06 : 0.14;
    const outTarget = chunk.has_pause_after === false ? 0.06 : 0.16;
    const fadeInDur = Math.min(inTarget, dur * 0.28);
    const fadeOutDur = Math.min(outTarget, dur * 0.28);
    const fadeInStart = Math.max(0, chunk.start).toFixed(3);
    const fadeOutStart = Math.max(chunk.start, chunk.end - fadeOutDur).toFixed(3);

    f += `[${cardIdx}:v]format=rgba,fade=t=in:st=${fadeInStart}:d=${fadeInDur.toFixed(3)}:alpha=1,fade=t=out:st=${fadeOutStart}:d=${fadeOutDur.toFixed(3)}:alpha=1[${cardLabel}];`;
    f += `[${prevLayer}][${cardLabel}]overlay=0:${cardY}:enable='between(t,${chunk.start.toFixed(3)},${chunk.end.toFixed(3)})'[${layerName}];`;
    prevLayer = layerName;
  }

  // Use libx264 directly (h264_mf MFT can deadlock on EOS flush with multi-input overlays)
  const vcodec = 'libx264';
  const codecExtra = ['-preset', 'fast', '-crf', '18'];
  console.log('[Encoder] Using deterministic software encoder (libx264 -preset fast -crf 18)');

  const ffmpegArgs = [
    '-y',
    ...inputArgs,
    '-filter_complex', f,
    '-map', '[v_final]',
    '-map', `${audioIdx}:a`,
    '-c:v', vcodec,
    ...codecExtra,
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-movflags', '+faststart',
    '-t', totalDuration.toFixed(2),
    outputMp4
  ];

  console.log(`[Composite Engine] Rendering master composite video...`);
  const startRender = Date.now();
  await execFileAsync('ffmpeg', ffmpegArgs, { maxBuffer: 100 * 1024 * 1024 });
  const renderSecs = ((Date.now() - startRender) / 1000).toFixed(1);
  console.log(`[Composite Engine] ✅ Render complete in ${renderSecs}s! File: ${outputMp4}`);

  // High-res Thumbnail extraction (captures at 0.5s with clean visual + frame ready)
  const thumbPath = path.join(OUTPUT_DIR, `${jobId}_thumbnail.jpg`);
  try {
    execSync(`ffmpeg -y -ss 00:00:00.500 -i "${outputMp4}" -frames:v 1 -q:v 2 "${thumbPath}"`, { stdio: 'ignore' });
    console.log(`[Thumbnail] ✅ Extracted high-res cover frame: ${thumbPath}`);
  } catch {}

  if (renderOnly) {
    console.log(`\n[Render-Only Test Mode] Skipping GitHub release upload, cloud queue update, state tracking, and git push.`);
    return {
      success: true,
      renderOnly: true,
      jobId,
      outputMp4,
      totalDuration,
      sceneDur,
      imageCount,
      category: resolvedCategory,
      renderSecs,
      nextAyah: batch.nextAyah,
      surahRange: `${surah}:${resolvedStartAyah} -> ${surah}:${resolvedEndAyah}`
    };
  }

  // --- Step 7: Upload to GitHub Releases Vault ---
  console.log(`\n[GitHub Vault] Fetching release metadata for tag: "${RELEASE_TAG}"...`);
  const release = await fetchStockRelease();
  const downloadUrl = await uploadOrReplaceReleaseAsset(release, outputMp4, path.basename(outputMp4), 'video/mp4');

  // --- Step 8: Update Cloud Publish Queue ---
  console.log(`[Cloud Queue] Syncing latest cloud queue from origin/main...`);
  try {
    execSync(`git fetch origin main`, { cwd: ROOT_DIR, stdio: 'ignore' });
    for (const qFile of ['jobs/cloud_publish_queue.json', 'jobs/cloud_fb_posts_queue.json']) {
      try {
        const dirtyQueue = execSync(`git status --porcelain ${qFile}`, { cwd: ROOT_DIR }).toString().trim();
        if (!dirtyQueue) {
          execSync(`git checkout origin/main -- ${qFile}`, { cwd: ROOT_DIR, stdio: 'ignore' });
        }
      } catch {}
    }
  } catch (syncErr) {
    console.warn(`[Cloud Queue] Could not refresh queue from origin/main:`, syncErr.message);
  }
  console.log(`[Cloud Queue] Updating ${path.basename(outputMp4)} in cloud publish queue...`);
  let cloudQueue = { items: [] };
  if (fs.existsSync(QUEUE_FILE)) {
    try { cloudQueue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf-8')); } catch {}
  }
  if (!cloudQueue.items) cloudQueue.items = [];
  const { nameSimple, nameArabic } = getSurahNames(surah);
  const ayahRangeLabel = resolvedStartAyah === resolvedEndAyah ? `${surah}:${resolvedStartAyah}` : `${surah}:${resolvedStartAyah} - ${surah}:${resolvedEndAyah}`;
  const reelTitle = `Surah ${nameSimple} (${ayahRangeLabel})`;
  const reelCaption = `سورة ${nameArabic} الآيات (${resolvedStartAyah} - ${resolvedEndAyah})\nبصوت الشيخ أحمد الشلبي تلاوة خاشعة تريح القلوب.\n\n${reelTitle} recited with deep serenity by Sheikh Ahmad Al Shalabi.\n\n#قرآن #أحمد_الشلبي #سورة_${nameArabic.replace(/\s+/g, '_')} #تلاوة_خاشعة #Quran #Islam #AhmadAlShalabi #Recitation #QuranV2`;

  const existingQueueIdx = cloudQueue.items.findIndex(i => i.videoFilename === path.basename(outputMp4));
  const queueEntry = {
    id: existingQueueIdx >= 0 ? cloudQueue.items[existingQueueIdx].id : `quran_v2_shalabi_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
    jobId: path.basename(outputMp4, '.mp4'),
    title: reelTitle,
    caption: reelCaption,
    videoFilename: path.basename(outputMp4),
    cloudVideoUrl: downloadUrl,
    surah,
    reciter: 'Sheikh Ahmad Al Shalabi',
    engine: 'quran_v2_shalabi',
    status: 'pending',
    createdAt: existingQueueIdx >= 0 ? cloudQueue.items[existingQueueIdx].createdAt : new Date().toISOString(),
    publishedAt: null
  };
  if (existingQueueIdx >= 0) {
    cloudQueue.items[existingQueueIdx] = queueEntry;
  } else {
    cloudQueue.items.push(queueEntry);
  }
  cloudQueue.updatedAt = new Date().toISOString();
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(cloudQueue, null, 2), 'utf-8');

  // --- Step 8b: Generate & Queue Facebook 4:5 Dua Photo Post, 9:16 Ayah Story & Evening Dua Text Post ---
  let fbAssets = null;
  try {
    console.log(`[Facebook Cards] Generating 4:5 Dua Photo Post, 9:16 Ayah Story & Night Dua Text Post...`);
    fbAssets = await generateFacebookAssetsForBatch({
      jobId,
      surah,
      startAyah: resolvedStartAyah,
      endAyah: resolvedEndAyah,
      uploadToRelease: true,
      releaseUploadFn: (fp, fn, ct) => uploadOrReplaceReleaseAsset(release, fp, fn, ct)
    });
    const fbQueue = loadFbQueue();
    for (const newEntry of [fbAssets.storyEntry, fbAssets.photoEntry, fbAssets.textEntry]) {
      const idx = fbQueue.items.findIndex(i => i.id === newEntry.id);
      if (idx >= 0) fbQueue.items[idx] = newEntry;
      else fbQueue.items.push(newEntry);
    }
    saveFbQueue(fbQueue);
    console.log(`[Facebook Cards] ✓ Queued Story (${fbAssets.storyEntry.ayah}), Photo Dua (${fbAssets.photoEntry.duaId}), Text Dua (${fbAssets.textEntry.duaId})`);
  } catch (fbErr) {
    console.warn(`[Facebook Cards Warning] Card generation failed (video reel remains valid):`, fbErr.message);
  }

  // --- Step 9: Update State Tracker ---
  let state = {
    currentSurah: surah,
    nextAyah: 6,
    nextWord: 1,
    nextAudioOffsetSec: 62.90,
    reciter: 'Sheikh Ahmad Al Shalabi',
    reciterArabic: 'الشيخ أحمد الشلبي',
    source: 'way2quran.com',
    history: []
  };
  if (fs.existsSync(STATE_FILE)) {
    try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')); } catch {}
  }
  const computedNextAyah = batch.nextAyah;
  const computedNextWord = batch.nextWord;
  const computedNextOffset = batch.nextAudioOffsetSec;
  state.reciter = 'Sheikh Ahmad Al Shalabi';
  state.reciterArabic = 'الشيخ أحمد الشلبي';
  state.source = 'way2quran.com';
  state.currentSurah = surah;
  state.nextAyah = computedNextAyah;
  state.nextWord = computedNextWord;
  state.nextAudioOffsetSec = computedNextOffset;
  state.lastRunAt = new Date().toISOString();
  state.lastBatch = {
    surahRange: `${surah}:${resolvedStartAyah} -> ${surah}:${resolvedEndAyah}`,
    startWord: resolvedStartWord,
    endWord: resolvedEndWord,
    duration: totalDuration,
    category: resolvedCategory,
    imageDuration: sceneDur,
    imageCount,
    absStartSec,
    absEndSec,
    outputMp4: path.basename(outputMp4),
    completedAt: new Date().toISOString()
  };
  if (!Array.isArray(state.history)) state.history = [];
  const existingHistoryIdx = state.history.findIndex(h => h.outputFile === path.basename(outputMp4));
  const historyEntry = {
    start: `${surah}:${resolvedStartAyah}${resolvedStartWord > 1 ? `w${resolvedStartWord}` : ''}`,
    end: `${surah}:${resolvedEndAyah}${resolvedEndWord ? `w${resolvedEndWord}` : ''}`,
    duration: totalDuration.toFixed(2),
    category: resolvedCategory,
    outputFile: path.basename(outputMp4),
    timestamp: new Date().toISOString()
  };
  if (existingHistoryIdx >= 0) {
    state.history[existingHistoryIdx] = historyEntry;
  } else {
    state.history.push(historyEntry);
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
  console.log(`[State Tracker] Progress updated! Next pointer is: ${surah}:${state.nextAyah} (word ${state.nextWord}, offset ${state.nextAudioOffsetSec}s)`);

  // --- Step 10: Git Commit & Push ---
  console.log(`[Git Sync] Syncing updated queue & state to origin/main...`);
  try {
    const syncFiles = ['jobs/cloud_publish_queue.json', 'jobs/quran_v2_progress_state.json'];
    if (fs.existsSync(path.join(JOBS_DIR, 'cloud_fb_posts_queue.json'))) {
      syncFiles.push('jobs/cloud_fb_posts_queue.json');
    }
    execSync(`git add ${syncFiles.join(' ')}`, { cwd: ROOT_DIR });
    execSync(`git commit -m "feat: produce and queue Quran V2 Al Shalabi Video #${seriesNumber} (${reelTitle}) [skip ci]" -- ${syncFiles.join(' ')}`, { cwd: ROOT_DIR });
    try {
      execSync(`git push origin main`, { cwd: ROOT_DIR });
    } catch {
      execSync(`git fetch origin main`, { cwd: ROOT_DIR });
      try {
        execSync(`git rebase --autostash origin/main`, { cwd: ROOT_DIR });
      } catch (rebaseErr) {
        try { execSync(`git rebase --abort`, { cwd: ROOT_DIR }); } catch {}
        throw rebaseErr;
      }
      execSync(`git push origin main`, { cwd: ROOT_DIR });
    }
    console.log(`[Git Sync] ✓ Committed and pushed to GitHub!`);
  } catch (gitErr) {
    console.warn(`[Git Sync Notice]:`, gitErr.message);
  }

  return {
    success: true,
    jobId,
    title: reelTitle,
    outputMp4,
    downloadUrl,
    totalDuration,
    renderSecs,
    nextAyah: computedNextAyah,
    nextWord: computedNextWord,
    nextAudioOffsetSec: computedNextOffset,
    surahRange: `${surah}:${resolvedStartAyah} -> ${surah}:${resolvedEndAyah}`
  };
}
