// scripts/veo_generator.mjs - Fully Autonomous Google Flow / Veo Visuals Generator
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const FLOW_TOKEN_FILE = 'C:/Users/majji/.flow-mcp/token';
const FLOW_API_BASE = 'http://127.0.0.1:8787/api';
const FLOW_PROJECT_URL = 'https://flow.google.com/project/76fe10ae-3a20-430a-8dd3-46604e2b0c27?hl=en';
const PROFILE_DIR = 'C:\\Users\\majji\\.flow-mcp\\chrome-profile';
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFlowToken() {
  if (!fs.existsSync(FLOW_TOKEN_FILE)) {
    throw new Error(`Flow token not found at: ${FLOW_TOKEN_FILE}. Ensure flow-mcp is running.`);
  }
  return fs.readFileSync(FLOW_TOKEN_FILE, 'utf-8').trim();
}

/**
 * Checks if the local Flow MCP Bridge is operational and connected to the project canvas.
 */
export async function checkBridgeHealth() {
  try {
    const token = getFlowToken();
    const res = await fetch(`${FLOW_API_BASE}/status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-flow-token': token
      },
      body: JSON.stringify({ detailed: true }),
      signal: AbortSignal.timeout(6000)
    });

    if (!res.ok) return { up: false, reason: `HTTP ${res.status}` };
    const data = await res.json();
    const flow = data.flow || {};

    return {
      up: !!flow.signedIn,
      extensionConnected: true,
      loggedIn: !!flow.signedIn,
      inProject: !!flow.inProject,
      plan: flow.plan,
      credits: flow.credits_remaining,
      url: flow.url,
      composer: flow.composer
    };
  } catch (err) {
    return { up: false, reason: err.message };
  }
}

/**
 * Pre-flight Check & Auto-Healing:
 * Ensures Google Flow is open, connected, logged in, and inside the active project canvas.
 * If disconnected or closed, it auto-launches Chrome directly into the project canvas and waits.
 * Refuses to proceed or use stale fallbacks if Flow cannot be connected.
 */
export async function ensureFlowReady(maxAttempts = 15) {
  console.log(`[Google Flow Engine] 🔍 Pre-flight health check starting...`);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const health = await checkBridgeHealth();

    if (health.up && health.inProject) {
      console.log(`[Google Flow Engine] ✅ Google Flow is CONNECTED and READY inside active project!`);
      console.log(`   - Plan: ${health.plan} | Credits: ${health.credits} | Composer: ${health.composer || 'Ready'}`);
      return health;
    }

    console.log(`[Google Flow Engine] ⚠️ Flow not ready (Attempt ${attempt}/${maxAttempts}): ${health.reason || (health.up ? 'Not inside project canvas' : 'Bridge offline')}`);

    // Trigger auto-healing on first attempt or every 5 attempts
    if (attempt === 1 || attempt % 5 === 0) {
      console.log(`[Google Flow Engine] 🚀 Auto-healing: Launching Chrome with Google Flow Project canvas on port 9333...`);
      try {
        const p = spawn(CHROME_PATH, [
          '--remote-debugging-port=9333',
          `--user-data-dir=${PROFILE_DIR}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--start-maximized',
          FLOW_PROJECT_URL
        ], { detached: true, stdio: 'ignore' });
        p.unref();
      } catch (spawnErr) {
        console.warn(`[Google Flow Engine] Auto-heal spawn warning:`, spawnErr.message);
      }
    }

    await sleep(2500);
  }

  throw new Error(
    `Google Flow pre-flight check FAILED after ${maxAttempts} attempts. ` +
    `Chrome Flow is not connected, logged in, or inside the project canvas. ` +
    `Stopping to protect video quality (STRICT RULE: stale fallback images will NOT be used).`
  );
}

/**
 * Generates Veo / Flow background scenes autonomously via the Flow MCP HTTP Bridge.
 * 100% fresh generation, zero GUI manipulation, zero stale fallbacks.
 */
export async function generateVeoScenes(options = {}) {
  const prompts = options.prompts || [
    "Cinematic vertical 9:16 aerial drone shot of gentle turquoise ocean waves washing over a quiet shoreline at sunset, tranquil sea, slow motion, photorealistic, 4k",
    "Cinematic vertical 9:16 slow motion close-up of a single candle flame flickering softly in a tranquil dark room, warm golden glow, soft bokeh, meditative, calming, 4k",
    "Cinematic vertical 9:16 macro shot of gentle rain droplets sliding down a window pane at twilight, warm glowing amber light in background, slow motion, hyper-realistic, calming, peaceful, 4k",
    "Cinematic vertical 9:16 majestic starry night sky and milky way over silhouetted peaceful mountains, serene cosmic atmosphere, spiritual, awe-inspiring, 4k"
  ];
  const outputDir = options.outputDir || path.join(ROOT_DIR, 'assets', 'visuals', 'veo');
  const count = options.count || Math.min(prompts.length, 4);
  const type = options.type || (options.engine === 'video' ? 'video' : 'image');
  const model = options.model || options.imageModel || (type === 'video' ? 'Veo 3.1 - Fast' : 'Nano Banana 2.1');
  const aspectRatio = options.aspectRatio || '9:16';

  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

  console.log(`\n======================================================`);
  console.log(`[Google Flow Engine] Autonomous Scene Generation`);
  console.log(`Scenes Requested: ${count} | Type: ${type} | Model: ${model}`);
  console.log(`Strict Rule: 100% Fresh Generations (ZERO Stale Image Fallback)`);
  console.log(`======================================================\n`);

  // 1. Mandatory Pre-Flight Health Check & Auto-Healing
  await ensureFlowReady();

  const token = getFlowToken();
  const timestamp = Date.now();
  const projectName = `QuranStudio_${timestamp}`;

  // 2. Prepare scene prompts (Strictly Clean Frames, No Watermarks)
  const cleanPrompts = prompts.slice(0, count).map(p => {
    const raw = typeof p === 'string' ? p : p.prompt;
    const base = raw.replace(/[.\s]+$/, '');
    return `${base}, cinematic vertical 9:16, peaceful spiritual tranquil atmosphere, warm soft lighting, photorealistic 4k, clean frame, absolutely no watermarks, no logos, no text, no signatures.`;
  });

  const scenesPayload = cleanPrompts.map(prompt => ({
    prompt,
    type,
    model,
    aspect_ratio: aspectRatio,
    download_quality: 'original'
  }));

  console.log(`[Google Flow Engine] Submitting batch of ${count} scene(s) to Flow Bridge...`);
  const genRes = await fetch(`${FLOW_API_BASE}/generate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-flow-token': token
    },
    body: JSON.stringify({
      project: projectName,
      scenes: scenesPayload
    })
  });

  if (!genRes.ok) {
    const errText = await genRes.text();
    throw new Error(`Flow generation submission failed (${genRes.status}): ${errText}`);
  }

  const genData = await genRes.json();
  const jobIds = (genData.jobs || []).map(j => j.id);
  console.log(`[Google Flow Engine] Queued ${jobIds.length} scene job(s): ${jobIds.join(', ')}`);

  // 3. Wait for ALL jobs to complete (Paced autonomously by Flow)
  const startTime = Date.now();
  const timeoutMs = Math.max(600000, count * 180000);
  let latestJobs = [];

  while (Date.now() - startTime < timeoutMs) {
    const waitRes = await fetch(`${FLOW_API_BASE}/wait`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-flow-token': token
      },
      body: JSON.stringify({
        job_ids: jobIds,
        timeout_seconds: 35
      })
    });

    if (waitRes.ok) {
      const waitData = await waitRes.json();
      latestJobs = waitData.jobs || [];
      const doneCount = latestJobs.filter(j => j.status === 'done').length;
      console.log(`[Google Flow Engine] Generation Progress: ${doneCount}/${jobIds.length} scenes finished.`);

      // Strict condition: ONLY break when ALL jobs are done!
      if (doneCount >= jobIds.length) {
        break;
      }

      // Check for permanent failures
      const failed = latestJobs.filter(j => j.status === 'failed' || j.status === 'cancelled');
      if (failed.length > 0) {
        throw new Error(`Flow job(s) failed: ${failed.map(f => `${f.id}: ${f.error || 'unknown'}`).join(', ')}`);
      }
    }
    await sleep(2000);
  }

  // 4. Verify and Copy Downloaded Media
  const generatedClips = [];
  const completedJobs = latestJobs.filter(j => j.status === 'done' && j.files && j.files.length > 0);

  if (completedJobs.length < count) {
    throw new Error(`Google Flow generation incomplete: expected ${count} scenes, but only ${completedJobs.length} completed.`);
  }

  for (let i = 0; i < count; i++) {
    const job = completedJobs[i];
    const srcFile = job.files[0];
    if (!srcFile || !fs.existsSync(srcFile) || fs.statSync(srcFile).size < 50000) {
      throw new Error(`Scene ${i + 1} output file missing or corrupted at: ${srcFile}`);
    }

    const ext = path.extname(srcFile);
    const targetFile = path.join(outputDir, `veo_scene_${i + 1}${ext}`);

    fs.copyFileSync(srcFile, targetFile);
    const sizeMb = (fs.statSync(targetFile).size / (1024 * 1024)).toFixed(2);
    console.log(`[Google Flow Engine] ✅ Scene ${i + 1} ready: ${targetFile} (${sizeMb} MB)`);
    generatedClips.push(targetFile);
  }

  return {
    success: generatedClips.length === count,
    generatedCount: generatedClips.length,
    clips: generatedClips
  };
}

if (process.argv[1] && process.argv[1].endsWith('veo_generator.mjs')) {
  ensureFlowReady().then(async (health) => {
    console.log('\nRunning test scene generation...');
    const res = await generateVeoScenes({ count: 1 });
    console.log('Generation Result:', res);
  }).catch(err => {
    console.error('Error:', err);
  });
}
