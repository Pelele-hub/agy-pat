// scripts/render_facebook_cards.mjs - 4:5 Dua Photo Posts, 9:16 Ayah Reflection Stories & Evening Dua Text Posts
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ROOT_DIR, 'assets');
const OUTPUT_DIR = path.join(ROOT_DIR, 'output');
const JOBS_DIR = path.join(ROOT_DIR, 'jobs');
const DUAS_FILE = path.join(ASSETS_DIR, 'verified_duas.json');
const FB_QUEUE_FILE = path.join(JOBS_DIR, 'cloud_fb_posts_queue.json');
const SURAHS_META_FILE = path.join(ASSETS_DIR, 'quran_surahs.json');

const FONT_AMIRI_QURAN_B64 = fs.readFileSync(path.join(ASSETS_DIR, 'fonts', 'AmiriQuran-Regular.ttf')).toString('base64');
const FONT_AMIRI_B64 = fs.readFileSync(path.join(ASSETS_DIR, 'fonts', 'Amiri-Regular.ttf')).toString('base64');

export function loadVerifiedDuas() {
  return JSON.parse(fs.readFileSync(DUAS_FILE, 'utf-8'));
}

export function loadFbQueue() {
  if (!fs.existsSync(FB_QUEUE_FILE)) {
    return { items: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(FB_QUEUE_FILE, 'utf-8'));
    return { items: Array.isArray(parsed.items) ? parsed.items : [], ...parsed };
  } catch {
    return { items: [] };
  }
}

export function saveFbQueue(queueData) {
  queueData.updatedAt = new Date().toISOString();
  fs.writeFileSync(FB_QUEUE_FILE, JSON.stringify(queueData, null, 2), 'utf-8');
}

function getSurahMeta(surahId) {
  try {
    const list = JSON.parse(fs.readFileSync(SURAHS_META_FILE, 'utf-8'));
    const found = Array.isArray(list) ? list.find(s => Number(s.id) === Number(surahId)) : null;
    if (found) {
      return {
        nameSimple: found.name_simple || `Surah ${surahId}`,
        nameArabic: found.name_arabic || String(surahId)
      };
    }
  } catch {}
  return { nameSimple: surahId === 2 ? 'Al-Baqarah' : `Surah ${surahId}`, nameArabic: surahId === 2 ? 'البقرة' : String(surahId) };
}

function pickNextDua(pool, usedIdsSet) {
  const fresh = pool.find(d => !usedIdsSet.has(d.id));
  if (fresh) return fresh;
  return pool[usedIdsSet.size % pool.length];
}

function selectSceneImages(jobDir) {
  if (!fs.existsSync(jobDir)) return [];
  return fs.readdirSync(jobDir)
    .filter(f => /^scene_\d+\.jpe?g$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map(f => path.join(jobDir, f));
}

// Shared Playwright renderer for both 4:5 (1080x1350) Dua Feed Photos and 9:16 (1080x1920) Ayah Stories.
async function renderAtmosphericCard({
  browser,
  bgImagePath,
  outputJpgPath,
  width,
  height,
  isStory = false,
  headerAr,
  headerEn,
  arabicText,
  quoteStyle = 'ayah', // 'ayah' wraps with Mushaf braces ﴿ ﴾; 'dua' omits braces
  englishText,
  footerAr,
  footerEn
}) {
  const bgB64 = fs.readFileSync(bgImagePath).toString('base64');
  const wordCount = arabicText.split(/\s+/).length;
  const arFontSize = isStory
    ? (wordCount <= 16 ? 54 : wordCount <= 26 ? 46 : 40)
    : (wordCount <= 12 ? 54 : wordCount <= 20 ? 48 : 42);
  const enFontSize = isStory
    ? (wordCount <= 22 ? 25 : 22)
    : (wordCount <= 16 ? 25 : 22);

  // Story safe zones avoid Facebook Stories top profile header (170px) and bottom reply bar (220px).
  const padTop = isStory ? 185 : 88;
  const padBottom = isStory ? 230 : 88;
  const padSides = isStory ? 84 : 96;

  const ornamentOpen = quoteStyle === 'ayah' ? '<span class="ornament">﴿</span> ' : '';
  const ornamentClose = quoteStyle === 'ayah' ? ' <span class="ornament">﴾</span>' : '';

  const html = `<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
<meta charset="utf-8" />
<style>
  @font-face {
    font-family: 'LocalAmiriQuran';
    src: url(data:font/ttf;base64,${FONT_AMIRI_QURAN_B64}) format('truetype');
  }
  @font-face {
    font-family: 'LocalAmiri';
    src: url(data:font/ttf;base64,${FONT_AMIRI_B64}) format('truetype');
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    position: relative;
    background: #070B14;
    font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
  }
  .bg {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: center;
    filter: brightness(0.88) contrast(1.06) saturate(1.08);
  }
  .scrim {
    position: absolute;
    inset: 0;
    background:
      radial-gradient(circle at 50% 48%, rgba(5, 8, 18, 0.56) 0%, rgba(5, 8, 18, 0.72) 55%, rgba(4, 6, 14, 0.88) 100%),
      linear-gradient(180deg, rgba(4, 6, 14, 0.80) 0%, rgba(4, 6, 14, 0.28) 28%, rgba(4, 6, 14, 0.34) 72%, rgba(4, 6, 14, 0.88) 100%);
  }
  .frame {
    position: absolute;
    inset: ${isStory ? '52px 36px' : '38px'};
    border: 1px solid rgba(253, 230, 138, 0.24);
    border-radius: 20px;
    pointer-events: none;
  }
  .frame-inner {
    position: absolute;
    inset: ${isStory ? '60px 44px' : '46px'};
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    pointer-events: none;
  }
  .content {
    position: relative;
    z-index: 2;
    width: 100%;
    height: 100%;
    padding: ${padTop}px ${padSides}px ${padBottom}px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: space-between;
    text-align: center;
  }
  .header-pill {
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
  }
  .header-ar {
    font-family: 'LocalAmiri', serif;
    font-size: ${isStory ? 30 : 28}px;
    color: #FDE68A;
    letter-spacing: 0.4px;
  }
  .header-en {
    direction: ltr;
    font-size: 16px;
    font-weight: 600;
    letter-spacing: 3px;
    text-transform: uppercase;
    color: rgba(255, 255, 255, 0.80);
  }
  .center-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: ${isStory ? 36 : 32}px;
    max-width: ${width - padSides * 2 + 20}px;
  }
  .arabic-body {
    font-family: '${quoteStyle === 'ayah' ? 'LocalAmiriQuran' : 'LocalAmiri'}', 'LocalAmiriQuran', serif;
    font-size: ${arFontSize}px;
    line-height: ${quoteStyle === 'ayah' ? 2.05 : 1.92};
    color: #FFFFFF;
    text-shadow: 0 6px 28px rgba(0, 0, 0, 0.96), 0 0 18px rgba(0, 0, 0, 0.86);
  }
  .ornament {
    color: #FDE68A;
    font-family: 'LocalAmiri', serif;
    font-size: ${Math.max(38, arFontSize - 6)}px;
    opacity: 0.88;
  }
  .divider {
    width: 180px;
    height: 1.5px;
    background: linear-gradient(90deg, transparent, rgba(253, 230, 138, 0.88), transparent);
  }
  .english-body {
    direction: ltr;
    font-size: ${enFontSize}px;
    font-weight: 500;
    line-height: 1.62;
    color: #FDE68A;
    max-width: ${width - 240}px;
    text-shadow: 0 3px 16px rgba(0, 0, 0, 0.96);
  }
  .footer {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
  }
  .footer-ar {
    font-family: 'LocalAmiri', serif;
    font-size: 23px;
    color: rgba(255, 255, 255, 0.90);
  }
  .footer-en {
    direction: ltr;
    font-size: 14px;
    font-weight: 600;
    letter-spacing: 2.3px;
    text-transform: uppercase;
    color: rgba(253, 230, 138, 0.84);
  }
</style>
</head>
<body>
  <img class="bg" src="data:image/jpeg;base64,${bgB64}" />
  <div class="scrim"></div>
  <div class="frame"></div>
  <div class="frame-inner"></div>
  <div class="content">
    <div class="header-pill">
      <div class="header-ar">${headerAr}</div>
      <div class="header-en">${headerEn}</div>
    </div>
    <div class="center-card">
      <div class="arabic-body">${ornamentOpen}${arabicText}${ornamentClose}</div>
      <div class="divider"></div>
      <div class="english-body">${englishText}</div>
    </div>
    <div class="footer">
      <div class="footer-ar">${footerAr}</div>
      <div class="footer-en">${footerEn}</div>
    </div>
  </div>
</body>
</html>`;

  const page = await browser.newPage({ viewport: { width, height } });
  try {
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: outputJpgPath, type: 'jpeg', quality: 93 });
  } finally {
    await page.close();
  }
  return outputJpgPath;
}

// Fetch the most concise readable complete Ayah in [startAyah, endAyah] from Quran.com v4
async function pickBestAyahFromRange(surah, startAyah, endAyah) {
  const candidates = [];
  for (let a = startAyah; a <= endAyah; a++) {
    try {
      const res = await fetch(`https://api.quran.com/api/v4/verses/by_key/${surah}:${a}?translations=20&fields=text_uthmani`);
      const json = await res.json();
      const v = json?.verse;
      if (!v?.text_uthmani) continue;
      const arabic = v.text_uthmani.trim();
      const english = (v.translations?.[0]?.text || '')
        .replace(/<sup[^>]*>.*?<\/sup>/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      const wordCount = arabic.split(/\s+/).length;
      candidates.push({ ayah: a, arabic, english, wordCount });
    } catch {}
  }
  if (candidates.length === 0) {
    throw new Error(`Could not fetch any Ayah for ${surah}:${startAyah}-${endAyah}`);
  }
  // Prefer complete ayahs between 8 and 30 words so 9:16 Story card typography stays spacious
  const scored = candidates
    .map(c => ({
      ...c,
      score: Math.abs(c.wordCount - 18) + (c.wordCount > 36 ? 40 : 0) + (c.wordCount < 6 ? 25 : 0)
    }))
    .sort((a, b) => a.score - b.score);
  return scored[0];
}

function toArabicIndicDigits(num) {
  const map = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
  return String(num).replace(/\d/g, d => map[Number(d)]);
}

/**
 * Generates for a video job:
 *  1) 4:5 (1080x1350) Dua Photo Post JPG (`${jobId}_fb_dua_post.jpg`)
 *  2) 9:16 (1080x1920) Ayah Reflection Story JPG (`${jobId}_fb_ayah_story.jpg`)
 *  3) Nightly Pure Dua Text Post entry (verified & distinct from the Photo Dua)
 */
export async function generateFacebookAssetsForBatch({
  jobId,
  surah = 2,
  startAyah,
  endAyah,
  uploadToRelease = false,
  releaseUploadFn = null
}) {
  const jobDir = path.join(JOBS_DIR, jobId);
  const scenes = selectSceneImages(jobDir);
  if (scenes.length === 0) {
    throw new Error(`No scene_*.jpeg files found in ${jobDir} for job ${jobId}`);
  }

  // Pick distinct scenes from the video batch so Feed Photo and Story use separate backgrounds
  const photoScene = scenes[Math.min(1, scenes.length - 1)];
  const storyScene = scenes[Math.min(3, scenes.length - 1)] === photoScene
    ? scenes[0]
    : scenes[Math.min(3, scenes.length - 1)];

  const duas = loadVerifiedDuas();
  const fbQueue = loadFbQueue();
  const usedPhotoIds = new Set(fbQueue.items.filter(x => x.kind === 'photo_post').map(x => x.duaId).filter(Boolean));
  const usedTextIds = new Set(fbQueue.items.filter(x => x.kind === 'text_post').map(x => x.duaId).filter(Boolean));

  const photoDua = pickNextDua(duas.photoDuas, usedPhotoIds);
  // Ensure nightly text post never uses the same Dua ID as the daytime photo post
  const textCandidates = duas.textDuas.filter(d => d.id !== photoDua.id);
  const textDua = pickNextDua(textCandidates.length ? textCandidates : duas.textDuas, usedTextIds);

  const bestAyah = await pickBestAyahFromRange(surah, startAyah, endAyah);
  const { nameSimple, nameArabic } = getSurahMeta(surah);

  const photoOutPath = path.join(OUTPUT_DIR, `${jobId}_fb_dua_post.jpg`);
  const storyOutPath = path.join(OUTPUT_DIR, `${jobId}_fb_ayah_story.jpg`);

  const browser = await chromium.launch({ headless: true });
  try {
    await renderAtmosphericCard({
      browser,
      bgImagePath: photoScene,
      outputJpgPath: photoOutPath,
      width: 1080,
      height: 1350,
      isStory: false,
      headerAr: 'دُعَاءٌ مُخْتَار',
      headerEn: 'Daily Supplication • Dua',
      arabicText: photoDua.arabic,
      quoteStyle: photoDua.sourceType === 'quran' ? 'ayah' : 'dua',
      englishText: `“${photoDua.english}”`,
      footerAr: `${photoDua.refAr} • أنوار التلاوة`,
      footerEn: `${photoDua.refEn} • Lights of Recitation`
    });

    await renderAtmosphericCard({
      browser,
      bgImagePath: storyScene,
      outputJpgPath: storyOutPath,
      width: 1080,
      height: 1920,
      isStory: true,
      headerAr: `سُورَةُ ${nameArabic} • الآيَةُ ${toArabicIndicDigits(bestAyah.ayah)}`,
      headerEn: `Surah ${nameSimple} • Ayah ${surah}:${bestAyah.ayah}`,
      arabicText: bestAyah.arabic,
      quoteStyle: 'ayah',
      englishText: `“${bestAyah.english}”`,
      footerAr: 'أنوار التلاوة • الشيخ أحمد الشلبي',
      footerEn: 'Lights of Recitation'
    });
  } finally {
    await browser.close();
  }

  let photoCloudUrl = null;
  let storyCloudUrl = null;
  if (uploadToRelease && typeof releaseUploadFn === 'function') {
    photoCloudUrl = await releaseUploadFn(photoOutPath, path.basename(photoOutPath), 'image/jpeg');
    storyCloudUrl = await releaseUploadFn(storyOutPath, path.basename(storyOutPath), 'image/jpeg');
  }

  const photoCaption =
    `🤲 ${photoDua.arabic}\n\n` +
    `"${photoDua.english}"\n` +
    `— ${photoDua.refAr} (${photoDua.refEn})\n\n` +
    `#دعاء #أدعية #القرآن_الكريم #أنوار_التلاوة #Dua #IslamicReminders #Quran`;

  const textCaption =
    `🌙 دعاء المساء:\n\n` +
    `${textDua.arabic}\n\n` +
    `"${textDua.english}"\n` +
    `— ${textDua.refAr} (${textDua.refEn})\n\n` +
    `#دعاء_المساء #أذكار #دعاء #أنوار_التلاوة #EveningDua #Dua`;

  const createdAt = new Date().toISOString();
  const baseTag = `${jobId}`;

  const photoEntry = {
    id: `fb_photo_${baseTag}`,
    kind: 'photo_post',
    facebookType: 'post',
    sourceVideoJobId: jobId,
    duaId: photoDua.id,
    title: `Dua • ${photoDua.refEn}`,
    caption: photoCaption,
    imageFilename: path.basename(photoOutPath),
    cloudImageUrl: photoCloudUrl,
    status: 'pending',
    createdAt,
    publishedAt: null
  };

  const storyEntry = {
    id: `fb_story_${baseTag}`,
    kind: 'ayah_story',
    facebookType: 'story',
    sourceVideoJobId: jobId,
    surah,
    ayah: bestAyah.ayah,
    title: `Surah ${nameSimple} (${surah}:${bestAyah.ayah}) Story`,
    caption: '', // Facebook Stories via Buffer do not accept text captions
    imageFilename: path.basename(storyOutPath),
    cloudImageUrl: storyCloudUrl,
    status: 'pending',
    createdAt,
    publishedAt: null
  };

  const textEntry = {
    id: `fb_text_${baseTag}`,
    kind: 'text_post',
    facebookType: 'post',
    sourceVideoJobId: jobId,
    duaId: textDua.id,
    title: `Evening Dua • ${textDua.refEn}`,
    caption: textCaption,
    imageFilename: null,
    cloudImageUrl: null,
    status: 'pending',
    createdAt,
    publishedAt: null
  };

  return {
    photoOutPath,
    storyOutPath,
    photoEntry,
    storyEntry,
    textEntry
  };
}
