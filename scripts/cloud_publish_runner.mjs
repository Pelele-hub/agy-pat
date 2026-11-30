// scripts/cloud_publish_runner.mjs - Cloud-to-Buffer Scheduler for GitHub Actions (Quran Studio)
// Pre-schedules upcoming posts directly onto Buffer at exact 6:00 AM & 6:00 PM Africa/Casablanca slots
// using Buffer's `customScheduled` mode so GitHub Actions cron delays never shift publish times.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const QUEUE_FILE = path.join(ROOT_DIR, 'jobs', 'cloud_publish_queue.json');
const FB_QUEUE_FILE = path.join(ROOT_DIR, 'jobs', 'cloud_fb_posts_queue.json');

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
const SLOT_TIMES = ['06:00:00', '18:00:00'];
const TARGET_BUFFERED_SLOTS = Math.min(Math.max(Number(process.env.QURAN_BUFFERED_SLOTS || 2), 1), 6);
const TARGET_FB_BUFFERED_PER_KIND = Math.min(Math.max(Number(process.env.QURAN_FB_BUFFERED_PER_KIND || 1), 1), 2);
const BUFFER_FREE_MAX_SCHEDULED = 9; // Hard cap safely below Buffer Free's 10-post queue limit
const MIN_LEAD_MS = 20 * 60 * 1000;
const YOUTUBE_DAILY_MAX = 2;

const FB_EXTRA_SLOTS = [
  { kind: 'ayah_story', timeStr: '09:00:00', targetHour: 9, fbType: 'story', requiresImage: true },
  { kind: 'photo_post', timeStr: '12:00:00', targetHour: 12, fbType: 'post', requiresImage: true },
  { kind: 'text_post',  timeStr: '21:00:00', targetHour: 21, fbType: 'post', requiresImage: false }
];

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

async function fetchDailyLimits() {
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
  const res = await queryBuffer(query, { input: { channelIds: CHANNELS.map(c => c.channelId) } });
  if (res.errors?.length) {
    throw new Error(`Buffer dailyPostingLimits query failed: ${res.errors[0].message}`);
  }
  return res.data?.dailyPostingLimits || [];
}

function getPostTimestampMs(post) {
  const iso = post.sentAt || post.dueAt;
  return iso ? new Date(iso).getTime() : NaN;
}

function getLocalMinutesOfDay(date, timeZone = TIMEZONE) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  }).formatToParts(date);
  const p = {};
  parts.forEach(part => { p[part.type] = Number(part.value); });
  if (p.hour === 24) p.hour = 0;
  return p.hour * 60 + p.minute;
}

function isPostNearHours(post, targetHours, windowMin = 90) {
  const t = getPostTimestampMs(post);
  if (!Number.isFinite(t)) return false;
  const mins = getLocalMinutesOfDay(new Date(t));
  return targetHours.some(h => Math.abs(mins - h * 60) <= windowMin);
}

function isSlotSafe(slotDate, postsByChannel, youtubeChannelId) {
  const slotMs = slotDate.getTime();
  const slotDayKey = getLocalDateKey(slotDate);
  const oneDayMs = 24 * 3600 * 1000;

  // Avoid double-booking the same window on any channel (90m window keeps 06:00/09:00/12:00/18:00/21:00 separate)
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
    return Number.isFinite(t) && t <= slotMs && (slotMs - t) < (oneDayMs - 15 * 60 * 1000);
  }).length;
  if (trailing24hCount >= YOUTUBE_DAILY_MAX) return false;

  const forward24hCount = ytPosts.filter(p => {
    const t = getPostTimestampMs(p);
    return Number.isFinite(t) && t >= slotMs && (t - slotMs) < (oneDayMs - 15 * 60 * 1000);
  }).length;
  if (forward24hCount >= YOUTUBE_DAILY_MAX) return false;

  return true;
}

function findNextSafeSlot(postsByChannel, youtubeChannelId) {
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
    }
  }
  throw new Error('Could not find an available 6:00 AM / 6:00 PM slot within 30 days.');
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

  if (pendingItems.length === 0) {
    console.log(`[Cloud Scheduler] All videos scheduled/published! Queue is empty. Please add more stock.`);
    return { ok: true, message: 'Queue empty', scheduledCount: 0 };
  }

  const youtubeChannelId = CHANNELS.find(c => c.service === 'youtube').channelId;
  const fbChannelId = CHANNELS.find(c => c.service === 'facebook').channelId;
  const postsByChannel = {};
  for (const ch of CHANNELS) {
    postsByChannel[ch.channelId] = await fetchChannelPosts(ch.channelId);
  }
  const limits = await fetchDailyLimits();

  // Count how many upcoming Reel slots (06:00 / 18:00) each channel has queued in Buffer
  // (Excludes Facebook Story/Photo/Text extras at 09:00 / 12:00 / 21:00 so they never block Reels.)
  const existingFutureReelCounts = CHANNELS.map(ch => {
    const futurePosts = postsByChannel[ch.channelId].filter(p => p.status === 'scheduled');
    const futureReels = ch.service === 'facebook'
      ? futurePosts.filter(p => isPostNearHours(p, [6, 18], 90))
      : futurePosts;
    const lim = limits.find(l => l.channelId === ch.channelId);
    console.log(
      `[Cloud Scheduler] ${ch.channelName}: scheduledReels=${futureReels.length} (totalScheduled=${futurePosts.length})` +
      (lim ? ` (dailySent=${lim.sent}/${lim.limit ?? '∞'})` : '')
    );
    return ch.service === 'facebook'
      ? futureReels.length
      : Math.max(futureReels.length, lim?.scheduled || 0);
  });

  const fbTotalScheduled = postsByChannel[fbChannelId].filter(p => p.status === 'scheduled').length;
  const maxChannelTotal = Math.max(
    fbTotalScheduled,
    ...CHANNELS.map(ch => postsByChannel[ch.channelId].filter(p => p.status === 'scheduled').length),
    0
  );
  const currentMaxScheduled = Math.max(...existingFutureReelCounts, 0);
  const scheduledRuns = [];

  if (pendingItems.length === 0) {
    console.log(`[Cloud Scheduler] All videos scheduled/published! Reel queue is empty.`);
  } else if (maxChannelTotal >= BUFFER_FREE_MAX_SCHEDULED) {
    console.log(`[Cloud Scheduler] Channel queue near free cap (${maxChannelTotal}/${BUFFER_FREE_MAX_SCHEDULED} scheduled). Skipping reels.`);
  } else {
    const slotsToFill = Math.min(TARGET_BUFFERED_SLOTS - currentMaxScheduled, pendingItems.length);
    if (slotsToFill <= 0) {
      console.log(`[Cloud Scheduler] Already have ${currentMaxScheduled} upcoming Reel slot(s) scheduled (target: ${TARGET_BUFFERED_SLOTS}).`);
    } else {
      for (let i = 0; i < slotsToFill; i++) {
        const nextItem = pendingItems[i];
        if (!nextItem.cloudVideoUrl) {
          console.error(`[Cloud Scheduler] Item ${nextItem.id} is missing cloudVideoUrl! Marking error_missing_url.`);
          nextItem.status = 'error_missing_url';
          continue;
        }

        const slotDate = findNextSafeSlot(postsByChannel, youtubeChannelId);
        const dueAtIso = slotDate.toISOString();
        const localLabel = slotDate.toLocaleString('en-GB', { timeZone: TIMEZONE, timeZoneName: 'short' });

        console.log(`\n[Cloud Scheduler] Reel Slot #${i + 1}: "${nextItem.title || nextItem.id}"`);
        console.log(`[Cloud Scheduler] Target Buffer time: ${dueAtIso} (${localLabel})`);

        if (dryRun) {
          for (const ch of CHANNELS) {
            postsByChannel[ch.channelId].push({ id: `dry_reel_${i}`, status: 'scheduled', dueAt: dueAtIso });
          }
          scheduledRuns.push({ id: nextItem.id, dueAt: dueAtIso, dryRun: true });
          continue;
        }

        const dispatched = [];
        let allSuccess = true;

        for (const ch of CHANNELS) {
          console.log(`[Cloud Scheduler] Scheduling Reel on ${ch.channelName} for ${dueAtIso}...`);
          try {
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

        const anySucceeded = dispatched.some(d => d.postId && d.status !== 'error');
        nextItem.status = allSuccess ? 'scheduled' : (anySucceeded ? 'partially_scheduled' : 'pending');
        nextItem.scheduledAt = new Date().toISOString();
        nextItem.scheduledSlot = dueAtIso;
        nextItem.scheduledDueAt = dueAtIso;
        nextItem.dispatchedPosts = dispatched;
        scheduledRuns.push({ id: nextItem.id, status: nextItem.status, dueAt: dueAtIso, dispatched });

        if (!allSuccess) {
          console.warn(`[Cloud Scheduler] Stopping Reel loop early due to partial/failed dispatch.`);
          break;
        }
      }
    }
  }

  if (!dryRun && scheduledRuns.length > 0) {
    data.updatedAt = new Date().toISOString();
    fs.writeFileSync(QUEUE_FILE, JSON.stringify(data, null, 2), 'utf-8');
    console.log(`\n[Cloud Scheduler] Video queue saved (${QUEUE_FILE}).`);
  }

  // Phase 2: Facebook Stories (09:00), Dua Photo Posts (12:00) & Evening Dua Text Posts (21:00)
  const fbScheduledRuns = await scheduleFacebookExtras({ postsByChannel, fbChannelId, dryRun });

  return {
    ok: true,
    scheduledCount: scheduledRuns.length,
    scheduledRuns,
    fbScheduledCount: fbScheduledRuns.length,
    fbScheduledRuns
  };
}

function findNextFbExtraSlot(fbPosts, timeStr) {
  const now = new Date();
  for (let dayOffset = 0; dayOffset < 30; dayOffset++) {
    const baseDate = new Date(now.getTime() + dayOffset * 24 * 3600 * 1000);
    const dateStr = getLocalDateKey(baseDate);
    const slotDate = localToUtc(dateStr, timeStr, TIMEZONE);
    const slotMs = slotDate.getTime();
    if (slotMs <= now.getTime() + MIN_LEAD_MS) continue;
    const conflict = fbPosts.some(p => {
      const t = getPostTimestampMs(p);
      return Number.isFinite(t) && Math.abs(t - slotMs) < 90 * 60 * 1000;
    });
    if (!conflict) return slotDate;
  }
  throw new Error(`Could not find available Facebook slot for ${timeStr} within 30 days.`);
}

async function scheduleFacebookExtras({ postsByChannel, fbChannelId, dryRun }) {
  if (!fs.existsSync(FB_QUEUE_FILE)) {
    console.log(`[FB Scheduler] No ${FB_QUEUE_FILE} found; skipping Stories/Photo/Text posts.`);
    return [];
  }

  let fbData;
  try {
    fbData = JSON.parse(fs.readFileSync(FB_QUEUE_FILE, 'utf-8'));
  } catch (e) {
    console.warn(`[FB Scheduler] Failed to parse FB queue:`, e.message);
    return [];
  }

  const fbItems = Array.isArray(fbData.items) ? fbData.items : [];
  const fbPosts = postsByChannel[fbChannelId];
  const fbScheduledRuns = [];
  let dirty = false;

  for (const spec of FB_EXTRA_SLOTS) {
    const pendingOfKind = fbItems.filter(i => i.status === 'pending' && i.kind === spec.kind);
    if (pendingOfKind.length === 0) {
      console.log(`[FB Scheduler] ${spec.kind}: no pending items.`);
      continue;
    }

    const totalScheduledNow = fbPosts.filter(p => p.status === 'scheduled').length;
    if (totalScheduledNow >= BUFFER_FREE_MAX_SCHEDULED) {
      console.log(`[FB Scheduler] Facebook queue at ${totalScheduledNow}/${BUFFER_FREE_MAX_SCHEDULED} cap; stopping FB extras.`);
      break;
    }

    const existingKindFuture = fbPosts.filter(
      p => p.status === 'scheduled' && isPostNearHours(p, [spec.targetHour], 90)
    ).length;

    const toFill = Math.min(
      TARGET_FB_BUFFERED_PER_KIND - existingKindFuture,
      pendingOfKind.length,
      BUFFER_FREE_MAX_SCHEDULED - totalScheduledNow
    );
    if (toFill <= 0) {
      console.log(`[FB Scheduler] ${spec.kind} (@${spec.timeStr}): already ${existingKindFuture} scheduled (target: ${TARGET_FB_BUFFERED_PER_KIND}).`);
      continue;
    }

    for (let i = 0; i < toFill; i++) {
      const item = pendingOfKind[i];
      if (spec.requiresImage && !item.cloudImageUrl) {
        item.status = 'error_missing_url';
        dirty = true;
        continue;
      }

      const slotDate = findNextFbExtraSlot(fbPosts, spec.timeStr);
      const dueAtIso = slotDate.toISOString();
      const localLabel = slotDate.toLocaleString('en-GB', { timeZone: TIMEZONE, timeZoneName: 'short' });
      console.log(`[FB Scheduler] Scheduling ${spec.kind} ("${item.title}") @ ${dueAtIso} (${localLabel})`);

      if (dryRun) {
        fbPosts.push({ id: `dry_fb_${spec.kind}_${i}`, status: 'scheduled', dueAt: dueAtIso });
        fbScheduledRuns.push({ id: item.id, kind: spec.kind, dueAt: dueAtIso, dryRun: true });
        continue;
      }

      try {
        const res = await createBufferPost({
          channelId: fbChannelId,
          service: 'facebook',
          facebookType: spec.fbType,
          text: item.caption || '',
          title: item.title,
          imageUrl: spec.requiresImage ? item.cloudImageUrl : null,
          dueAt: dueAtIso
        });
        const post = res.data?.createPost?.post;
        if (post && post.id && post.status !== 'error') {
          console.log(`[FB Scheduler] ✓ ${spec.kind} SCHEDULED (Post ID: ${post.id}, Due: ${post.dueAt})`);
          item.status = 'scheduled';
          item.scheduledAt = new Date().toISOString();
          item.scheduledDueAt = post.dueAt || dueAtIso;
          item.postId = post.id;
          fbPosts.push({ id: post.id, status: post.status, dueAt: item.scheduledDueAt });
          fbScheduledRuns.push({ id: item.id, kind: spec.kind, postId: post.id, dueAt: item.scheduledDueAt });
          dirty = true;
        } else {
          const errMsg = res.data?.createPost?.message || JSON.stringify(res.errors || res);
          console.error(`[FB Scheduler] ✗ ${spec.kind} FAILED:`, errMsg);
        }
      } catch (err) {
        console.error(`[FB Scheduler] ✗ ${spec.kind} EXCEPTION:`, err.message);
      }
    }
  }

  if (!dryRun && dirty) {
    fbData.updatedAt = new Date().toISOString();
    fs.writeFileSync(FB_QUEUE_FILE, JSON.stringify(fbData, null, 2), 'utf-8');
    console.log(`[FB Scheduler] Saved Facebook queue (${FB_QUEUE_FILE}).`);
  }

  return fbScheduledRuns;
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
