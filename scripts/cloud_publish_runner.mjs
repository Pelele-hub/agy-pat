// scripts/cloud_publish_runner.mjs - Cloud-to-Buffer Scheduler for GitHub Actions (Quran Studio)
// Pre-schedules upcoming posts directly onto Buffer at exact 6:00 AM & 6:00 PM Africa/Casablanca slots
// using Buffer's `customScheduled` mode so GitHub Actions cron delays never shift publish times.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  hasFacebookDirectConfig,
  parseBoolEnv,
  fetchFacebookReels,
  scheduleFacebookReel
} from './facebook_reels_publisher.mjs';
import {
  hasYouTubeDirectConfig,
  fetchYouTubeChannelPosts,
  scheduleYouTubeShort
} from './youtube_direct_publisher.mjs';
import {
  hasDailymotionDirectConfig,
  publishDailymotionVideo
} from './dailymotion_direct_publisher.mjs';
import {
  hasPlanVortexConfig,
  PlanVortexClient,
  fetchPlanVortexContext,
  buildPlanVortexPostLists,
  ensurePlanVortexMedia,
  scheduleViaPlanVortex
} from './planvortex_publisher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const QUEUE_FILE = path.join(ROOT_DIR, 'jobs', 'cloud_publish_queue.json');

// Auto-load .env if present
const envPath = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = (match[2] || '').trim().replace(/\r$/, '');
    }
  }
}

const BUFFER_TOKEN = process.env.BUFFER_TOKEN || 'UzOAWwEy9YPqjz67tZ6sqeyt2hqv0UNz00R1EDkfjib';
const BUFFER_API_URL = 'https://api.buffer.com';
const BUFFER_ORG_ID = '69ac22cb51aa2532be8a91fd';
const TIMEZONE = 'Africa/Casablanca';
const PLANVORTEX_ENABLED = hasPlanVortexConfig() && parseBoolEnv(process.env.PLANVORTEX_ENABLED, true);
const SLOT_TIMES = PLANVORTEX_ENABLED ? ['09:00:00', '18:00:00'] : ['06:00:00', '18:00:00'];
const TARGET_BUFFERED_SLOTS = Math.min(Math.max(Number(process.env.QURAN_BUFFERED_SLOTS || (PLANVORTEX_ENABLED ? 9 : 2)), 1), 9);
const BUFFER_FREE_MAX_SCHEDULED = 9; // Hard cap safely below Buffer Free's 10-post queue limit
const MIN_LEAD_MS = 20 * 60 * 1000;
const YOUTUBE_DAILY_MAX = 2;
const EXPECTED_SEND_LAG_MS = 6 * 60 * 1000;
const ROLLING_24H_WINDOW_MS = 24 * 3600 * 1000 + 10 * 60 * 1000;
const MAX_SLOT_NUDGE_MS = 90 * 60 * 1000;
const IMMEDIATE_EARLY_WINDOW_MS = 15 * 60 * 1000;
const IMMEDIATE_MIN_GAP_MS = 4 * 3600 * 1000;

const CHANNELS = [
  {
    channelName: 'YouTube Shorts',
    channelId: '6b0ae1038541f09ecbd3a32e',
    service: 'youtube'
  },
  {
    channelName: 'TikTok',
    channelId: '6afafea9ece6dfde5fe3e185',
    service: 'tiktok'
  },
  {
    channelName: 'Facebook Reels',
    channelId: '6af0714462b70b94b0bde62b',
    service: 'facebook'
  }
];

async function queryBuffer(query, variables = {}) {
  const res = await fetch(BUFFER_API_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${BUFFER_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ query, variables })
  });
  return res.json();
}

// Convert YYYY-MM-DD + HH:MM:SS in target IANA timezone to exact UTC Date
function localToUtc(dateStr, timeStr, timeZone = TIMEZONE) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [h, min, s] = timeStr.split(':').map(Number);
  let candidate = new Date(Date.UTC(y, m - 1, d, h, min, s));

  for (let i = 0; i < 3; i++) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hour12: false
    }).formatToParts(candidate);

    const p = {};
    parts.forEach(part => { p[part.type] = Number(part.value); });
    if (p.hour === 24) p.hour = 0;

    const currentLocalMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const desiredLocalMs = Date.UTC(y, m - 1, d, h, min, s);
    const diff = desiredLocalMs - currentLocalMs;
    if (diff === 0) break;
    candidate = new Date(candidate.getTime() + diff);
  }
  return candidate;
}

function getLocalDateKey(date, timeZone = TIMEZONE) {
  return date.toLocaleDateString('en-CA', { timeZone });
}

async function fetchChannelPosts(channelId) {
  const query = `
    query GetChannelPosts($orgId: OrganizationId!, $channelIds: [ChannelId!]) {
      posts(
        input: {
          organizationId: $orgId
          filter: { channelIds: $channelIds, status: [scheduled, sent, sending] }
          sort: [{ field: dueAt, direction: desc }]
        }
        first: 30
      ) {
        edges {
          node {
            id
            status
            dueAt
            sentAt
          }
        }
      }
    }
  `;
  const res = await queryBuffer(query, { orgId: BUFFER_ORG_ID, channelIds: [channelId] });
  if (res.errors?.length) {
    throw new Error(`Buffer posts query failed for ${channelId}: ${res.errors[0].message}`);
  }
  return (res.data?.posts?.edges || []).map(e => e.node);
}

async function fetchDailyLimits(channelIds = CHANNELS.map(c => c.channelId)) {
  if (channelIds.length === 0) return [];
  const query = `
    query GetDailyLimits($input: DailyPostingLimitsInput!) {
      dailyPostingLimits(input: $input) {
        channelId
        isAtLimit
        limit
        scheduled
        sent
      }
    }
  `;
  const res = await queryBuffer(query, { input: { channelIds } });
  if (res.errors?.length) {
    throw new Error(`Buffer dailyPostingLimits query failed: ${res.errors[0].message}`);
  }
  return res.data?.dailyPostingLimits || [];
}

export function getPostTimestampMs(post) {
  if (post?.sentAt) return new Date(post.sentAt).getTime();
  if (post?.dueAt) return new Date(post.dueAt).getTime() + EXPECTED_SEND_LAG_MS;
  return NaN;
}

export function isSlotSafe(slotDate, postsByChannel, youtubeChannelId) {
  const slotMs = slotDate.getTime();
  const slotDayKey = getLocalDateKey(slotDate);

  // Avoid double-booking the same window on any channel
  for (const ch of CHANNELS) {
    const chPosts = postsByChannel[ch.channelId] || [];
    const nearExisting = chPosts.some(p => {
      const t = getPostTimestampMs(p);
      return Number.isFinite(t) && Math.abs(t - slotMs) < 90 * 60 * 1000;
    });
    if (nearExisting) return false;
  }

  // Enforce YouTube's strict 2/day & rolling-24h cap across sent + scheduled posts
  const ytPosts = postsByChannel[youtubeChannelId] || [];
  const sameDayCount = ytPosts.filter(p => {
    const t = getPostTimestampMs(p);
    return Number.isFinite(t) && getLocalDateKey(new Date(t)) === slotDayKey;
  }).length;
  if (sameDayCount >= YOUTUBE_DAILY_MAX) return false;

  const trailing24hCount = ytPosts.filter(p => {
    const t = getPostTimestampMs(p);
    return Number.isFinite(t) && t <= slotMs && (slotMs - t) < ROLLING_24H_WINDOW_MS;
  }).length;
  if (trailing24hCount >= YOUTUBE_DAILY_MAX) return false;

  const forward24hCount = ytPosts.filter(p => {
    const t = getPostTimestampMs(p);
    return Number.isFinite(t) && t >= slotMs && (t - slotMs) < ROLLING_24H_WINDOW_MS;
  }).length;
  if (forward24hCount >= YOUTUBE_DAILY_MAX) return false;

  return true;
}

export function findNextSafeSlot(postsByChannel, youtubeChannelId) {
  const now = new Date();
  for (let dayOffset = 0; dayOffset < 30; dayOffset++) {
    const baseDate = new Date(now.getTime() + dayOffset * 24 * 3600 * 1000);
    const dateStr = getLocalDateKey(baseDate);

    for (const timeStr of SLOT_TIMES) {
      const slotDate = localToUtc(dateStr, timeStr, TIMEZONE);
      if (slotDate.getTime() <= now.getTime() + MIN_LEAD_MS) continue;
      if (isSlotSafe(slotDate, postsByChannel, youtubeChannelId)) {
        return slotDate;
      }

      const slotMs = slotDate.getTime();
      const ytPosts = postsByChannel[youtubeChannelId] || [];
      const blocking = ytPosts
        .map(getPostTimestampMs)
        .filter(t => Number.isFinite(t) && t <= slotMs && (slotMs - t) < ROLLING_24H_WINDOW_MS)
        .sort((a, b) => a - b);
      if (blocking.length >= YOUTUBE_DAILY_MAX) {
        const oldestToClearMs = blocking[blocking.length - YOUTUBE_DAILY_MAX];
        const nudgedMs = Math.ceil((oldestToClearMs + ROLLING_24H_WINDOW_MS) / 60000) * 60000;
        if (nudgedMs > slotMs && (nudgedMs - slotMs) <= MAX_SLOT_NUDGE_MS) {
          const nudgedDate = new Date(nudgedMs);
          if (isSlotSafe(nudgedDate, postsByChannel, youtubeChannelId)) {
            return nudgedDate;
          }
        }
      }
    }
  }
  throw new Error('Could not find an available 6:00 AM / 6:00 PM slot within 30 days.');
}

export function canPublishImmediateYouTubeNow(nowMs, ytPosts = []) {
  const dayKey = getLocalDateKey(new Date(nowMs));
  const sentToday = ytPosts.filter(p => {
    if (p.status !== 'sent') return false;
    const t = getPostTimestampMs(p);
    return Number.isFinite(t) && getLocalDateKey(new Date(t)) === dayKey;
  }).length;
  if (sentToday >= YOUTUBE_DAILY_MAX) return false;

  const hasConflict = ytPosts.some(p => {
    if (p.status !== 'sent' && p.status !== 'scheduled') return false;
    const t = getPostTimestampMs(p);
    return Number.isFinite(t) && Math.abs(t - nowMs) < IMMEDIATE_MIN_GAP_MS;
  });
  return !hasConflict;
}

export function buildQuranYouTubeMetadata(item) {
  const baseDesc = String(item?.caption || item?.title || '').trim();
  const lowerDesc = baseDesc.toLowerCase();
  const description = lowerDesc.includes('#shorts')
    ? baseDesc
    : `${baseDesc}${baseDesc.includes('#') ? ' ' : '\n\n'}#Shorts`;

  return {
    title: item?.title || 'تلاوة مباركة خاشعة',
    description,
    tags: ['Quran', 'القرآن_الكريم', 'Shorts'],
    defaultLanguage: 'ar',
    defaultAudioLanguage: 'ar'
  };
}

export function buildQuranDailymotionMetadata(item) {
  const description = String(item?.caption || item?.title || '').trim();
  const tags = ['Quran', 'Islam', 'Recitation', 'Tilawah', 'AlQuran'];
  if (item?.reciter) tags.push(String(item.reciter).replace(/\s+/g, ''));
  return {
    title: item?.title || 'Quran Recitation',
    description,
    tags
  };
}

async function createBufferPost({ channelId, service, facebookType = 'reel', text, title, videoUrl, imageUrl, dueAt }) {
  const metadata = {};
  if (service === 'youtube') {
    metadata.youtube = {
      title: (title || 'تلاوة مباركة خاشعة').slice(0, 95),
      privacy: 'public',
      madeForKids: false,
      categoryId: '22'
    };
  } else if (service === 'tiktok') {
    metadata.tiktok = {
      title: (title || 'تلاوة مباركة خاشعة').slice(0, 90),
      isAiGenerated: false
    };
  } else if (service === 'facebook') {
    metadata.facebook = {
      type: facebookType || 'reel'
    };
  }

  const input = {
    channelId,
    schedulingType: 'automatic',
    mode: 'customScheduled',
    dueAt,
    needsApproval: false,
    metadata
  };
  if (text && String(text).trim().length > 0) {
    input.text = text;
  }
  if (videoUrl) {
    input.assets = [{ video: { url: videoUrl } }];
  } else if (imageUrl) {
    input.assets = [{ image: { url: imageUrl } }];
  }

  const mutation = `
    mutation CreatePost($input: CreatePostInput!) {
      createPost(input: $input) {
        ... on PostActionSuccess {
          post {
            id
            status
            dueAt
          }
        }
        ... on InvalidInputError {
          message
        }
        ... on LimitReachedError {
          message
        }
        ... on UnexpectedError {
          message
        }
      }
    }
  `;

  return queryBuffer(mutation, { input });
}

export async function runDailyPublish({ dryRun = false } = {}) {
  console.log(`[Cloud Scheduler] Starting Quran Buffer scheduler at ${new Date().toISOString()} (dryRun=${dryRun})...`);

  if (!fs.existsSync(QUEUE_FILE)) {
    console.error(`[Cloud Scheduler] Queue file not found: ${QUEUE_FILE}`);
    return { ok: false, error: 'Queue file missing' };
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf-8'));
  } catch (e) {
    console.error(`[Cloud Scheduler] Failed to parse queue:`, e.message);
    return { ok: false, error: e.message };
  }

  const items = Array.isArray(data.items) ? data.items : [];
  const pendingItems = items.filter(i => i.status === 'pending');

  const facebookDirect = hasFacebookDirectConfig();
  const youtubeDirect = hasYouTubeDirectConfig();
  const dailymotionDirect = hasDailymotionDirectConfig();
  const hybridPlanVortex = PLANVORTEX_ENABLED;
  const youtubeImmediatePublic = youtubeDirect && parseBoolEnv(process.env.YT_IMMEDIATE_PUBLIC, true);
  const hasPendingDirect = items.some(item =>
    (item.dispatchedPosts || []).some(d => d.status === 'pending_direct')
  );

  if (pendingItems.length === 0 && !hasPendingDirect) {
    console.log(`[Cloud Scheduler] All videos scheduled/published! Queue is empty. Please add more stock.`);
    return { ok: true, message: 'Queue empty', scheduledCount: 0 };
  }

  let pvClient = null;
  let pvContext = null;
  let pvLists = { ytPosts: [], ttPosts: [] };
  if (hybridPlanVortex) {
    pvClient = new PlanVortexClient();
    pvContext = await fetchPlanVortexContext(pvClient);
    pvLists = buildPlanVortexPostLists(pvContext.publications, pvContext.youtubeAccount, pvContext.tiktokAccount);
    console.log(
      `[Cloud Scheduler] PlanVortex hybrid active: YT=${pvContext.youtubeAccount?._id || 'none'} ` +
      `(${pvLists.ytPosts.length} posts), TT=${pvContext.tiktokAccount?._id || 'none'} (${pvLists.ttPosts.length} posts)`
    );
  }

  const bufferChannels = CHANNELS.filter(
    c =>
      !(facebookDirect && c.service === 'facebook') &&
      !(youtubeDirect && !hybridPlanVortex && c.service === 'youtube') &&
      !(hybridPlanVortex && (c.service === 'youtube' || c.service === 'tiktok'))
  );
  const youtubeChannel = CHANNELS.find(c => c.service === 'youtube');
  const youtubeChannelId = youtubeChannel.channelId;
  const postsByChannel = {};
  const FIVE_MINUTES_MS = 5 * 60 * 1000;

  const mergeUniqueByTime = (...lists) => {
    const out = [];
    for (const list of lists) {
      for (const p of list || []) {
        const ms = getPostTimestampMs(p);
        if (Number.isFinite(ms) && out.some(ep => {
          const ems = getPostTimestampMs(ep);
          return Number.isFinite(ems) && Math.abs(ems - ms) <= FIVE_MINUTES_MS && ep.status === p.status;
        })) {
          continue;
        }
        out.push(p);
      }
    }
    return out;
  };

  const pendingDirectPosts = [];
  if (youtubeImmediatePublic) {
    for (const item of items) {
      for (const d of item.dispatchedPosts || []) {
        if ((d.channelId === youtubeChannelId || (d.channel || '').toLowerCase().includes('youtube')) && d.status === 'pending_direct' && d.dueAt) {
          pendingDirectPosts.push({ id: `pending_${item.id}`, status: 'pending_direct', dueAt: d.dueAt });
        }
      }
    }
  }

  for (const ch of CHANNELS) {
    if (facebookDirect && ch.service === 'facebook') {
      const [fbReels, bufferFbPosts] = await Promise.all([
        fetchFacebookReels({
          pageId: process.env.FB_PAGE_ID,
          pageToken: process.env.FB_PAGE_ACCESS_TOKEN
        }),
        fetchChannelPosts(ch.channelId)
      ]);
      const extraBufferScheduled = bufferFbPosts.filter(bp => {
        if (bp.status !== 'scheduled') return false;
        const bpMs = bp.dueAt ? new Date(bp.dueAt).getTime() : NaN;
        if (!Number.isFinite(bpMs)) return true;
        return !fbReels.some(fp => {
          const fpMs = fp.dueAt ? new Date(fp.dueAt).getTime() : NaN;
          return Number.isFinite(fpMs) && Math.abs(fpMs - bpMs) <= FIVE_MINUTES_MS;
        });
      });
      postsByChannel[ch.channelId] = [...fbReels, ...extraBufferScheduled];
    } else if (youtubeDirect && ch.service === 'youtube') {
      const [ytDirectPosts, bufferYtPosts] = await Promise.all([
        fetchYouTubeChannelPosts(),
        fetchChannelPosts(ch.channelId)
      ]);
      postsByChannel[ch.channelId] = mergeUniqueByTime(ytDirectPosts, bufferYtPosts, pendingDirectPosts, pvLists.ytPosts);
    } else if (hybridPlanVortex && ch.service === 'youtube') {
      const bufferYtPosts = await fetchChannelPosts(ch.channelId);
      postsByChannel[ch.channelId] = mergeUniqueByTime(bufferYtPosts, pvLists.ytPosts);
    } else if (hybridPlanVortex && ch.service === 'tiktok') {
      const bufferTtPosts = await fetchChannelPosts(ch.channelId);
      postsByChannel[ch.channelId] = mergeUniqueByTime(bufferTtPosts, pvLists.ttPosts);
    } else {
      postsByChannel[ch.channelId] = await fetchChannelPosts(ch.channelId);
    }
  }

  let queueDirty = false;
  const directPublishedRuns = [];

  if (hybridPlanVortex) {
    for (const item of items) {
      if (item.status !== 'partially_scheduled') continue;
      const pvErrors = (item.dispatchedPosts || []).filter(
        d => d.transport === 'planvortex' && d.status === 'error'
      );
      if (pvErrors.length === 0) continue;

      const targetIso = item.scheduledDueAt || item.scheduledSlot ||
        (item.dispatchedPosts || []).find(d => d.dueAt)?.dueAt;
      if (!targetIso) continue;

      const pvTargets = pvErrors
        .map(d => ((d.channel || '').toLowerCase().includes('youtube') ? 'youtube' : 'tiktok'))
        .filter((v, idx, a) => a.indexOf(v) === idx);
      if (pvTargets.length === 0) continue;

      if (dryRun) {
        console.log(`[Cloud Scheduler] [dryRun] Would retry PlanVortex for "${item.title || item.id}" (${pvTargets.join(',')}) at ${targetIso}`);
        continue;
      }

      try {
        const filename = item.videoFilename || path.basename(new URL(item.cloudVideoUrl).pathname) || `${item.id}.mp4`;
        const media = await ensurePlanVortexMedia(pvClient, pvContext.orgId, {
          videoUrl: item.cloudVideoUrl,
          filename,
          isAiGenerated: Boolean(item.isAiGenerated)
        });
        const ytMeta = buildQuranYouTubeMetadata(item);
        const results = await scheduleViaPlanVortex(pvClient, pvContext.orgId, {
          targets: pvTargets,
          whenIso: targetIso,
          content: item.caption || item.title || '',
          fileId: media.fileId,
          youtubeAccount: pvContext.youtubeAccount,
          youtubeMeta: ytMeta,
          tiktokAccount: pvContext.tiktokAccount,
          tiktokPublishSettings: pvContext.tiktokPublishSettings
        });
        for (const r of results) {
          const errEntry = pvErrors.find(e =>
            (r.platform === 'youtube' && (e.channel || '').toLowerCase().includes('youtube')) ||
            (r.platform === 'tiktok' && (e.channel || '').toLowerCase().includes('tiktok'))
          );
          if (!errEntry) continue;
          if (r.ok) {
            errEntry.postId = r.postId;
            errEntry.dueAt = r.dueAt || targetIso;
            errEntry.status = 'scheduled';
            delete errEntry.error;
            const bufCh = CHANNELS.find(c => c.service === r.platform);
            if (bufCh) {
              postsByChannel[bufCh.channelId].push({ id: `pv_${r.postId}`, status: 'scheduled', dueAt: errEntry.dueAt });
            }
            console.log(`[Cloud Scheduler] ✓ Retried PlanVortex ${r.channelName} for "${item.title || item.id}" (Post ID: ${r.postId}, Due: ${errEntry.dueAt})`);
          } else {
            errEntry.error = r.error;
            console.error(`[Cloud Scheduler] ✗ PlanVortex retry failed (${r.channelName}):`, r.error);
          }
        }
        if ((item.dispatchedPosts || []).every(d => d.status !== 'error')) {
          item.status = 'scheduled';
        }
        queueDirty = true;
      } catch (err) {
        for (const errEntry of pvErrors) {
          errEntry.error = err.message;
        }
        queueDirty = true;
        console.error(`[Cloud Scheduler] ✗ PlanVortex retry failed for "${item.title || item.id}":`, err.message);
      }
    }
  }

  // Auto-heal any transient Buffer errors on upcoming partially_scheduled items
  for (const item of items) {
    if (item.status !== 'partially_scheduled') continue;
    const bufErrors = (item.dispatchedPosts || []).filter(
      d => (!d.transport || d.transport === 'buffer') && d.status === 'error'
    );
    if (bufErrors.length === 0) continue;

    const targetIso = item.scheduledDueAt || item.scheduledSlot ||
      (item.dispatchedPosts || []).find(d => d.dueAt)?.dueAt;
    if (!targetIso) continue;
    const targetMs = new Date(targetIso).getTime();
    if (!Number.isFinite(targetMs) || targetMs <= Date.now() + MIN_LEAD_MS) continue;

    if (dryRun) {
      console.log(`[Cloud Scheduler] [dryRun] Would retry Buffer for "${item.title || item.id}" at ${targetIso}`);
      continue;
    }

    for (const errEntry of bufErrors) {
      const ch = CHANNELS.find(c => c.channelId === errEntry.channelId || c.channelName === errEntry.channel);
      if (!ch) continue;
      const existing = (postsByChannel[ch.channelId] || []).find(p => {
        const pm = p.dueAt ? new Date(p.dueAt).getTime() : NaN;
        return Number.isFinite(pm) && Math.abs(pm - targetMs) <= FIVE_MINUTES_MS;
      });
      if (existing) {
        errEntry.postId = existing.id;
        errEntry.dueAt = existing.dueAt || targetIso;
        errEntry.status = existing.status || 'scheduled';
        delete errEntry.error;
        queueDirty = true;
        console.log(`[Cloud Scheduler] ✓ Buffer ${ch.channelName} already scheduled (${existing.id}) for "${item.title || item.id}"`);
        continue;
      }
      try {
        const res = await createBufferPost({
          channelId: ch.channelId,
          service: ch.service,
          facebookType: 'reel',
          text: item.caption,
          title: item.title,
          videoUrl: item.cloudVideoUrl,
          dueAt: targetIso
        });
        const post = res.data?.createPost?.post;
        if (post && post.id && post.status !== 'error') {
          errEntry.postId = post.id;
          errEntry.dueAt = post.dueAt || targetIso;
          errEntry.status = post.status;
          delete errEntry.error;
          postsByChannel[ch.channelId].push({ id: post.id, status: post.status, dueAt: errEntry.dueAt });
          queueDirty = true;
          console.log(`[Cloud Scheduler] ✓ Retried Buffer ${ch.channelName} for "${item.title || item.id}" (Post ID: ${post.id}, Due: ${errEntry.dueAt})`);
        } else {
          errEntry.error = res.data?.createPost?.message || JSON.stringify(res.errors || res);
          queueDirty = true;
          console.error(`[Cloud Scheduler] ✗ Buffer retry failed (${ch.channelName}):`, errEntry.error);
        }
      } catch (err) {
        errEntry.error = err.message;
        queueDirty = true;
        console.error(`[Cloud Scheduler] ✗ Buffer retry exception (${ch.channelName}):`, err.message);
      }
    }
    if ((item.dispatchedPosts || []).every(d => d.status !== 'error')) {
      item.status = 'scheduled';
      queueDirty = true;
    }
  }

  if (youtubeImmediatePublic) {
    const nowMs = Date.now();
    const dueEntries = [];
    for (const item of items) {
      const ytEntry = (item.dispatchedPosts || []).find(
        d => (d.channelId === youtubeChannelId || (d.channel || '').toLowerCase().includes('youtube')) && d.status === 'pending_direct'
      );
      if (!ytEntry || !ytEntry.dueAt) continue;
      const dueMs = new Date(ytEntry.dueAt).getTime();
      if (Number.isFinite(dueMs) && nowMs >= dueMs - IMMEDIATE_EARLY_WINDOW_MS) {
        dueEntries.push({ item, ytEntry, dueMs });
      }
    }
    dueEntries.sort((a, b) => a.dueMs - b.dueMs);

    if (dueEntries.length > 0) {
      const target = dueEntries[0];
      if (!canPublishImmediateYouTubeNow(nowMs, postsByChannel[youtubeChannelId])) {
        console.log(`[Cloud Scheduler] Due YouTube post "${target.item.title || target.item.id}" deferred by 4h/daily safety gap.`);
      } else if (dryRun) {
        console.log(`[Cloud Scheduler] [dryRun] Would publish YouTube immediately as public: "${target.item.title || target.item.id}" (dueAt=${target.ytEntry.dueAt})`);
        directPublishedRuns.push({ id: target.item.id, dueAt: target.ytEntry.dueAt, dryRun: true });
      } else {
        const ytMeta = buildQuranYouTubeMetadata(target.item);
        console.log(`[Cloud Scheduler] Publishing due YouTube Short immediately as public: "${ytMeta.title}" (slot ${target.ytEntry.dueAt})...`);
        try {
          const ytRes = await scheduleYouTubeShort({
            videoUrl: target.item.cloudVideoUrl,
            title: ytMeta.title,
            description: ytMeta.description,
            tags: ytMeta.tags,
            categoryId: '22',
            defaultLanguage: ytMeta.defaultLanguage,
            defaultAudioLanguage: ytMeta.defaultAudioLanguage,
            scheduledTimeIso: null,
            madeForKids: false,
            notifySubscribers: true
          });
          const publishedAtIso = new Date().toISOString();
          target.ytEntry.postId = ytRes.postId;
          target.ytEntry.dueAt = ytRes.dueAt || publishedAtIso;
          target.ytEntry.publishedAt = publishedAtIso;
          target.ytEntry.status = 'sent';
          target.ytEntry.externalLink = ytRes.videoUrl;
          target.ytEntry.transport = 'youtube_direct_immediate';
          delete target.ytEntry.error;
          target.item.publishedAt = target.item.publishedAt || publishedAtIso;
          if (target.item.status === 'partially_scheduled' && target.item.dispatchedPosts.every(d => d.status !== 'error')) {
            target.item.status = 'scheduled';
          }
          postsByChannel[youtubeChannelId] = postsByChannel[youtubeChannelId]
            .filter(p => p.id !== `pending_${target.item.id}`)
            .concat({ id: ytRes.postId, status: 'sent', dueAt: target.ytEntry.dueAt });
          queueDirty = true;
          directPublishedRuns.push({ id: target.item.id, postId: ytRes.postId, videoUrl: ytRes.videoUrl });
          console.log(`[Cloud Scheduler] ✓ ${youtubeChannel.channelName} PUBLISHED PUBLIC (${ytRes.videoUrl})`);
        } catch (err) {
          target.ytEntry.error = err.message;
          target.ytEntry.lastAttemptAt = new Date().toISOString();
          queueDirty = true;
          console.error(`[Cloud Scheduler] ✗ Immediate YouTube publish failed for ${target.item.id}:`, err.message);
        }
      }
    }
  }

  if (dailymotionDirect) {
    const nowMs = Date.now();
    const dmDueEntries = [];
    for (const item of items) {
      const dmEntry = (item.dispatchedPosts || []).find(
        d => ((d.channel || '').toLowerCase() === 'dailymotion' || d.transport === 'dailymotion_direct_immediate') && d.status === 'pending_direct'
      );
      if (!dmEntry || !dmEntry.dueAt) continue;
      const dueMs = new Date(dmEntry.dueAt).getTime();
      if (Number.isFinite(dueMs) && nowMs >= dueMs - IMMEDIATE_EARLY_WINDOW_MS) {
        dmDueEntries.push({ item, dmEntry, dueMs });
      }
    }
    dmDueEntries.sort((a, b) => a.dueMs - b.dueMs);

    if (dmDueEntries.length > 0) {
      const target = dmDueEntries[0];
      if (dryRun) {
        console.log(`[Cloud Scheduler] [dryRun] Would publish Dailymotion immediately as public: "${target.item.title || target.item.id}" (dueAt=${target.dmEntry.dueAt})`);
        directPublishedRuns.push({ id: target.item.id, channel: 'Dailymotion', dueAt: target.dmEntry.dueAt, dryRun: true });
      } else {
        const dmMeta = buildQuranDailymotionMetadata(target.item);
        console.log(`[Cloud Scheduler] Publishing due Dailymotion video immediately as public: "${dmMeta.title}" (slot ${target.dmEntry.dueAt})...`);
        try {
          const dmRes = await publishDailymotionVideo({
            videoUrl: target.item.cloudVideoUrl,
            title: dmMeta.title,
            description: dmMeta.description,
            tags: dmMeta.tags,
            visibility: 'public',
            isForKids: false
          });
          const publishedAtIso = new Date().toISOString();
          target.dmEntry.postId = dmRes.postId;
          target.dmEntry.channelId = dmRes.profileId;
          target.dmEntry.dueAt = dmRes.dueAt || publishedAtIso;
          target.dmEntry.publishedAt = publishedAtIso;
          target.dmEntry.status = 'sent';
          target.dmEntry.externalLink = dmRes.videoUrl;
          target.dmEntry.transport = 'dailymotion_direct_immediate';
          delete target.dmEntry.error;
          target.item.publishedAt = target.item.publishedAt || publishedAtIso;
          if (target.item.status === 'partially_scheduled' && target.item.dispatchedPosts.every(d => d.status !== 'error')) {
            target.item.status = 'scheduled';
          }
          queueDirty = true;
          directPublishedRuns.push({ id: target.item.id, channel: 'Dailymotion', postId: dmRes.postId, videoUrl: dmRes.videoUrl });
          console.log(`[Cloud Scheduler] ✓ Dailymotion PUBLISHED PUBLIC (${dmRes.videoUrl})`);
        } catch (err) {
          target.dmEntry.error = err.message;
          target.dmEntry.lastAttemptAt = new Date().toISOString();
          queueDirty = true;
          console.error(`[Cloud Scheduler] ✗ Immediate Dailymotion publish failed for ${target.item.id}:`, err.message);
        }
      }
    }
  }

  if (pendingItems.length === 0) {
    if (!dryRun && queueDirty) {
      data.updatedAt = new Date().toISOString();
      fs.writeFileSync(QUEUE_FILE, JSON.stringify(data, null, 2), 'utf-8');
      console.log(`\n[Cloud Scheduler] Video queue saved (${QUEUE_FILE}).`);
    }
    return { ok: true, message: 'No pending items to pre-schedule', scheduledCount: 0, directPublishedRuns };
  }

  const limits = await fetchDailyLimits(bufferChannels.map(c => c.channelId));

  // Count how many upcoming Reel slots (06:00 / 18:00) each channel has queued
  const existingFutureReelCounts = CHANNELS.map(ch => {
    const futurePosts = postsByChannel[ch.channelId].filter(p => p.status === 'scheduled' || p.status === 'pending_direct');
    const lim = limits.find(l => l.channelId === ch.channelId);
    console.log(
      `[Cloud Scheduler] ${ch.channelName}: scheduledReels=${futurePosts.length}` +
      (facebookDirect && ch.service === 'facebook' ? ' (direct Meta Graph)' : '') +
      (youtubeDirect && ch.service === 'youtube' ? (youtubeImmediatePublic ? ' (direct YouTube API immediate-public)' : ' (direct YouTube API)') : '') +
      (lim ? ` (dailySent=${lim.sent}/${lim.limit ?? '∞'})` : '')
    );
    return Math.max(futurePosts.length, lim?.scheduled || 0);
  });

  const maxChannelTotal = Math.max(
    ...bufferChannels.map(ch => postsByChannel[ch.channelId].filter(p => p.status === 'scheduled').length),
    0
  );
  const currentMaxScheduled = Math.max(...existingFutureReelCounts, 0);
  const scheduledRuns = [];

  if (maxChannelTotal >= BUFFER_FREE_MAX_SCHEDULED) {
    console.log(`[Cloud Scheduler] Channel queue near free cap (${maxChannelTotal}/${BUFFER_FREE_MAX_SCHEDULED} scheduled). Skipping reels.`);
  } else {
    const slotsToFill = Math.min(
      TARGET_BUFFERED_SLOTS - currentMaxScheduled,
      BUFFER_FREE_MAX_SCHEDULED - maxChannelTotal,
      pendingItems.length
    );
    if (slotsToFill <= 0) {
      console.log(`[Cloud Scheduler] Already have ${currentMaxScheduled} upcoming Reel slot(s) scheduled (target: ${TARGET_BUFFERED_SLOTS}).`);
    } else {
      for (let i = 0; i < slotsToFill; i++) {
        const nextItem = pendingItems[i];
        if (!nextItem.cloudVideoUrl) {
          console.error(`[Cloud Scheduler] Item ${nextItem.id} is missing cloudVideoUrl! Marking error_missing_url.`);
          nextItem.status = 'error_missing_url';
          queueDirty = true;
          continue;
        }

        const slotDate = findNextSafeSlot(postsByChannel, youtubeChannelId);
        const dueAtIso = slotDate.toISOString();
        const isMorningSlot = slotDate.getUTCHours() < 14;
        const localLabel = slotDate.toLocaleString('en-GB', { timeZone: TIMEZONE, timeZoneName: 'short' });

        console.log(`\n[Cloud Scheduler] Reel Slot #${i + 1}: "${nextItem.title || nextItem.id}"`);
        console.log(`[Cloud Scheduler] Target time: ${dueAtIso} (${localLabel}, ${isMorningSlot ? 'MORNING_HYBRID' : 'NIGHT_HYBRID'})`);

        if (dryRun) {
          for (const ch of CHANNELS) {
            postsByChannel[ch.channelId].push({ id: `dry_reel_${i}`, status: 'scheduled', dueAt: dueAtIso });
          }
          scheduledRuns.push({ id: nextItem.id, dueAt: dueAtIso, dryRun: true });
          continue;
        }

        const dispatched = [];
        let allSuccess = true;

        if (hybridPlanVortex) {
          // 1) PlanVortex handles ALL YouTube + ALL TikTok slots
          const pvTargets = [];
          if (pvContext.youtubeAccount) pvTargets.push('youtube');
          if (pvContext.tiktokAccount) pvTargets.push('tiktok');

          if (pvTargets.length > 0) {
            try {
              const filename = nextItem.videoFilename || path.basename(new URL(nextItem.cloudVideoUrl).pathname) || `${nextItem.id}.mp4`;
              const media = await ensurePlanVortexMedia(pvClient, pvContext.orgId, {
                videoUrl: nextItem.cloudVideoUrl,
                filename,
                isAiGenerated: Boolean(nextItem.isAiGenerated)
              });
              const ytMeta = buildQuranYouTubeMetadata(nextItem);
              const results = await scheduleViaPlanVortex(pvClient, pvContext.orgId, {
                targets: pvTargets,
                whenIso: dueAtIso,
                content: nextItem.caption || nextItem.title || '',
                fileId: media.fileId,
                youtubeAccount: pvContext.youtubeAccount,
                youtubeMeta: ytMeta,
                tiktokAccount: pvContext.tiktokAccount,
                tiktokPublishSettings: pvContext.tiktokPublishSettings
              });
              for (const r of results) {
                const bufCh = CHANNELS.find(c => c.service === r.platform);
                if (r.ok) {
                  console.log(`[Cloud Scheduler] ✓ ${r.channelName} SCHEDULED via PlanVortex (Post ID: ${r.postId}, Due: ${r.dueAt})`);
                  dispatched.push({
                    channel: r.channelName,
                    channelId: r.accountId,
                    postId: r.postId,
                    dueAt: r.dueAt,
                    status: 'scheduled',
                    transport: 'planvortex'
                  });
                  if (bufCh) {
                    postsByChannel[bufCh.channelId].push({ id: `pv_${r.postId}`, status: 'scheduled', dueAt: r.dueAt });
                  }
                } else {
                  console.error(`[Cloud Scheduler] ✗ ${r.channelName} PlanVortex FAILED:`, r.error);
                  dispatched.push({
                    channel: r.channelName,
                    channelId: r.accountId,
                    error: r.error,
                    status: 'error',
                    transport: 'planvortex'
                  });
                  allSuccess = false;
                }
              }
            } catch (err) {
              console.error(`[Cloud Scheduler] ✗ PlanVortex FAILED:`, err.message);
              for (const t of pvTargets) {
                const isYt = t === 'youtube';
                dispatched.push({
                  channel: isYt ? 'YouTube Shorts' : 'TikTok',
                  channelId: isYt ? pvContext.youtubeAccount._id : pvContext.tiktokAccount._id,
                  error: err.message,
                  status: 'error',
                  transport: 'planvortex'
                });
              }
              allSuccess = false;
            }
          }

          // 2) Buffer handles Facebook Reels (all slots)
          const bufferServicesForSlot = ['facebook'];
          for (const ch of CHANNELS.filter(c => bufferServicesForSlot.includes(c.service))) {
            console.log(`[Cloud Scheduler] Scheduling Reel on ${ch.channelName} via Buffer for ${dueAtIso}...`);
            try {
              if (facebookDirect && ch.service === 'facebook') {
                const fbRes = await scheduleFacebookReel({
                  pageId: process.env.FB_PAGE_ID,
                  pageToken: process.env.FB_PAGE_ACCESS_TOKEN,
                  videoUrl: nextItem.cloudVideoUrl,
                  description: nextItem.caption || nextItem.title || '',
                  scheduledTimeIso: dueAtIso,
                  isAiGenerated: typeof nextItem.isAiGenerated === 'boolean'
                    ? nextItem.isAiGenerated
                    : parseBoolEnv(process.env.FB_IS_AI_GENERATED, false)
                });
                dispatched.push({
                  channel: ch.channelName,
                  channelId: ch.channelId,
                  postId: fbRes.postId,
                  dueAt: fbRes.dueAt,
                  status: fbRes.status,
                  transport: 'facebook_direct',
                  isAiGenerated: fbRes.isAiGenerated
                });
                postsByChannel[ch.channelId].push({ id: fbRes.postId, status: fbRes.status, dueAt: fbRes.dueAt });
              } else {
                const res = await createBufferPost({
                  channelId: ch.channelId,
                  service: ch.service,
                  facebookType: 'reel',
                  text: nextItem.caption,
                  title: nextItem.title,
                  videoUrl: nextItem.cloudVideoUrl,
                  dueAt: dueAtIso
                });
                const post = res.data?.createPost?.post;
                if (post && post.id && post.status !== 'error') {
                  console.log(`[Cloud Scheduler] ✓ ${ch.channelName} SCHEDULED via Buffer (Post ID: ${post.id}, Due: ${post.dueAt})`);
                  dispatched.push({
                    channel: ch.channelName,
                    channelId: ch.channelId,
                    postId: post.id,
                    dueAt: post.dueAt,
                    status: post.status,
                    transport: 'buffer'
                  });
                  postsByChannel[ch.channelId].push({ id: post.id, status: post.status, dueAt: post.dueAt || dueAtIso });
                } else {
                  const errMsg = res.data?.createPost?.message || (post?.status === 'error' ? 'Buffer returned error status' : JSON.stringify(res.errors || res));
                  console.error(`[Cloud Scheduler] ✗ ${ch.channelName} FAILED:`, errMsg);
                  dispatched.push({
                    channel: ch.channelName,
                    channelId: ch.channelId,
                    ...(post?.id ? { postId: post.id } : {}),
                    error: errMsg,
                    status: 'error',
                    transport: 'buffer'
                  });
                  allSuccess = false;
                }
              }
            } catch (err) {
              console.error(`[Cloud Scheduler] ✗ ${ch.channelName} EXCEPTION:`, err.message);
              dispatched.push({
                channel: ch.channelName,
                channelId: ch.channelId,
                error: err.message,
                status: 'error'
              });
              allSuccess = false;
            }
          }
        } else {
          for (const ch of CHANNELS) {
            console.log(`[Cloud Scheduler] Scheduling Reel on ${ch.channelName} for ${dueAtIso}...`);
            try {
              if (youtubeImmediatePublic && ch.service === 'youtube') {
                console.log(`[Cloud Scheduler] ⏳ ${ch.channelName} DEFERRED to immediate public upload at ${dueAtIso}`);
                dispatched.push({
                  channel: ch.channelName,
                  channelId: ch.channelId,
                  dueAt: dueAtIso,
                  status: 'pending_direct',
                  transport: 'youtube_direct_immediate'
                });
                postsByChannel[ch.channelId].push({ id: `pending_${nextItem.id}`, status: 'pending_direct', dueAt: dueAtIso });
              } else if (youtubeDirect && ch.service === 'youtube') {
                const ytMeta = buildQuranYouTubeMetadata(nextItem);
                const ytRes = await scheduleYouTubeShort({
                  videoUrl: nextItem.cloudVideoUrl,
                  title: ytMeta.title,
                  description: ytMeta.description,
                  tags: ytMeta.tags,
                  categoryId: '22',
                  defaultLanguage: ytMeta.defaultLanguage,
                  defaultAudioLanguage: ytMeta.defaultAudioLanguage,
                  scheduledTimeIso: dueAtIso,
                  madeForKids: false
                });
                console.log(
                  `[Cloud Scheduler] ✓ ${ch.channelName} SCHEDULED via YouTube Data API ` +
                  `(Video ID: ${ytRes.postId}, Status: ${ytRes.status}, Due: ${ytRes.dueAt})`
                );
                dispatched.push({
                  channel: ch.channelName,
                  channelId: ch.channelId,
                  postId: ytRes.postId,
                  dueAt: ytRes.dueAt,
                  status: ytRes.status,
                  externalLink: ytRes.videoUrl,
                  transport: 'youtube_direct'
                });
                postsByChannel[ch.channelId].push({ id: ytRes.postId, status: ytRes.status, dueAt: ytRes.dueAt });
              } else if (facebookDirect && ch.service === 'facebook') {
                const fbRes = await scheduleFacebookReel({
                  pageId: process.env.FB_PAGE_ID,
                  pageToken: process.env.FB_PAGE_ACCESS_TOKEN,
                  videoUrl: nextItem.cloudVideoUrl,
                  description: nextItem.caption || nextItem.title || '',
                  scheduledTimeIso: dueAtIso,
                  isAiGenerated: typeof nextItem.isAiGenerated === 'boolean'
                    ? nextItem.isAiGenerated
                    : parseBoolEnv(process.env.FB_IS_AI_GENERATED, false)
                });
                console.log(
                  `[Cloud Scheduler] ✓ ${ch.channelName} SCHEDULED via Meta Graph ` +
                  `(Post ID: ${fbRes.postId}, Status: ${fbRes.status}, Due: ${fbRes.dueAt}, AI: ${fbRes.isAiGenerated})`
                );
                dispatched.push({
                  channel: ch.channelName,
                  channelId: ch.channelId,
                  postId: fbRes.postId,
                  dueAt: fbRes.dueAt,
                  status: fbRes.status,
                  transport: 'facebook_direct',
                  isAiGenerated: fbRes.isAiGenerated
                });
                postsByChannel[ch.channelId].push({ id: fbRes.postId, status: fbRes.status, dueAt: fbRes.dueAt });
              } else {
                const res = await createBufferPost({
                  channelId: ch.channelId,
                  service: ch.service,
                  facebookType: 'reel',
                  text: nextItem.caption,
                  title: nextItem.title,
                  videoUrl: nextItem.cloudVideoUrl,
                  dueAt: dueAtIso
                });

                const post = res.data?.createPost?.post;
                if (post && post.id && post.status !== 'error') {
                  console.log(`[Cloud Scheduler] ✓ ${ch.channelName} SCHEDULED (Post ID: ${post.id}, Status: ${post.status}, Due: ${post.dueAt})`);
                  dispatched.push({
                    channel: ch.channelName,
                    channelId: ch.channelId,
                    postId: post.id,
                    dueAt: post.dueAt,
                    status: post.status
                  });
                  postsByChannel[ch.channelId].push({ id: post.id, status: post.status, dueAt: post.dueAt || dueAtIso });
                } else {
                  const errMsg = res.data?.createPost?.message || (post?.status === 'error' ? 'Buffer returned error status' : JSON.stringify(res.errors || res));
                  console.error(`[Cloud Scheduler] ✗ ${ch.channelName} FAILED:`, errMsg);
                  dispatched.push({
                    channel: ch.channelName,
                    channelId: ch.channelId,
                    ...(post?.id ? { postId: post.id } : {}),
                    error: errMsg,
                    status: 'error'
                  });
                  allSuccess = false;
                }
              }
            } catch (err) {
              console.error(`[Cloud Scheduler] ✗ ${ch.channelName} EXCEPTION:`, err.message);
              dispatched.push({
                channel: ch.channelName,
                channelId: ch.channelId,
                error: err.message,
                status: 'error'
              });
              allSuccess = false;
            }
          }
        }

        if (dailymotionDirect) {
          console.log(`[Cloud Scheduler] ⏳ Dailymotion DEFERRED to immediate public upload at ${dueAtIso}`);
          dispatched.push({
            channel: 'Dailymotion',
            channelId: process.env.DM_PROFILE_ID || 'dailymotion',
            dueAt: dueAtIso,
            status: 'pending_direct',
            transport: 'dailymotion_direct_immediate'
          });
        }

        const anySucceeded = dispatched.some(d => (d.postId || d.status === 'pending_direct') && d.status !== 'error');
        nextItem.status = allSuccess ? 'scheduled' : (anySucceeded ? 'partially_scheduled' : 'pending');
        nextItem.scheduledAt = new Date().toISOString();
        nextItem.scheduledSlot = dueAtIso;
        nextItem.scheduledDueAt = dueAtIso;
        nextItem.dispatchedPosts = dispatched;
        queueDirty = true;
        scheduledRuns.push({ id: nextItem.id, status: nextItem.status, dueAt: dueAtIso, dispatched });

        if (!allSuccess) {
          console.warn(`[Cloud Scheduler] Stopping Reel loop early due to partial/failed dispatch.`);
          break;
        }
      }
    }
  }

  if (!dryRun && queueDirty) {
    data.updatedAt = new Date().toISOString();
    fs.writeFileSync(QUEUE_FILE, JSON.stringify(data, null, 2), 'utf-8');
    console.log(`\n[Cloud Scheduler] Video queue saved (${QUEUE_FILE}).`);
  }

  return { ok: true, scheduledCount: scheduledRuns.length, scheduledRuns, directPublishedRuns };
}

// If executed directly
const isMain = process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
if (isMain) {
  const dryRun = process.argv.includes('--dry-run');
  runDailyPublish({ dryRun }).then(res => {
    if (!res.ok) process.exit(1);
  }).catch(e => {
    console.error(e);
    process.exit(1);
  });
}
