export const GRAPH_API_VERSION = 'v26.0';
export const GRAPH_BASE = 'https://graph.facebook.com/' + GRAPH_API_VERSION;
export const RUPLOAD_BASE = 'https://rupload.facebook.com/video-upload/' + GRAPH_API_VERSION;
export const MIN_SCHEDULE_LEAD_SEC = 10 * 60;
export const MAX_SCHEDULE_LEAD_SEC = 75 * 24 * 3600;

export function hasFacebookDirectConfig(env = process.env) {
  return parseBoolEnv(env?.FB_DIRECT_ENABLED, false) && Boolean(env?.FB_PAGE_ID && env?.FB_PAGE_ACCESS_TOKEN);
}

export function parseBoolEnv(value, defaultValue = true) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '') return defaultValue;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  return defaultValue;
}

export function normalizeGraphTimestamp(val) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    const d = new Date(val * 1000);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num)) return null;
      const d = new Date(num * 1000);
      return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    }
    const d = new Date(trimmed);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  return null;
}

function sanitizeSecret(text, pageToken) {
  let out = String(text ?? '');
  if (pageToken) {
    out = out.replaceAll(pageToken, '[REDACTED]');
    const encoded = encodeURIComponent(pageToken);
    if (encoded && encoded !== pageToken) {
      out = out.replaceAll(encoded, '[REDACTED]');
    }
  }
  return out;
}

async function readJsonSafe(res) {
  if (typeof res.text === 'function') {
    const raw = await res.text();
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return { _rawText: raw };
    }
  }
  if (typeof res.json === 'function') {
    return (await res.json()) || {};
  }
  return {};
}

function formatGraphError(prefix, res, data, pageToken) {
  const apiMsg = data?.error?.message || data?._rawText || `HTTP ${res?.status ?? 'unknown'}`;
  return sanitizeSecret(`${prefix}: ${apiMsg}`, pageToken);
}

export async function fetchFacebookReels({ pageId, pageToken, limit = 30, fetchImpl = fetch }) {
  if (!pageId) throw new Error('fetchFacebookReels requires pageId');
  if (!pageToken) throw new Error('fetchFacebookReels requires pageToken');

  const url = `${GRAPH_BASE}/${encodeURIComponent(pageId)}/video_reels?fields=id,description,status,scheduled_publish_time,created_time&limit=${limit}&access_token=${encodeURIComponent(pageToken)}`;

  let res;
  let data;
  try {
    res = await fetchImpl(url);
    data = await readJsonSafe(res);
  } catch (err) {
    throw new Error(sanitizeSecret(`Facebook video_reels fetch failed: ${err?.message || err}`, pageToken));
  }

  if (!res.ok || data?.error) {
    throw new Error(formatGraphError('Facebook video_reels API error', res, data, pageToken));
  }

  const nowMs = Date.now();
  const nodes = Array.isArray(data?.data) ? data.data : [];

  return nodes.map(node => {
    const publishStatus = node.status?.publishing_phase?.publish_status;
    const publishTime = normalizeGraphTimestamp(node.status?.publishing_phase?.publish_time);
    const schedTime = normalizeGraphTimestamp(node.scheduled_publish_time);
    const createdTime = normalizeGraphTimestamp(node.created_time);

    const isScheduled =
      publishStatus === 'scheduled' ||
      Boolean(schedTime && publishStatus !== 'published' && new Date(schedTime).getTime() > nowMs);

    if (isScheduled) {
      return {
        id: node.id,
        status: 'scheduled',
        dueAt: schedTime,
        sentAt: null,
        transport: 'facebook_direct'
      };
    }

    return {
      id: node.id,
      status: 'sent',
      dueAt: schedTime || publishTime || createdTime,
      sentAt: publishTime || createdTime,
      transport: 'facebook_direct'
    };
  });
}

export async function scheduleFacebookReel({
  pageId,
  pageToken,
  videoUrl,
  description,
  scheduledTimeIso,
  isAiGenerated = true,
  fetchImpl = fetch
}) {
  if (!pageId) throw new Error('scheduleFacebookReel requires pageId');
  if (!pageToken) throw new Error('scheduleFacebookReel requires pageToken');
  if (!videoUrl) throw new Error('scheduleFacebookReel requires videoUrl');
  if (!scheduledTimeIso) throw new Error('scheduleFacebookReel requires scheduledTimeIso');

  const scheduledMs = new Date(scheduledTimeIso).getTime();
  const scheduledUnix = Math.floor(scheduledMs / 1000);
  if (!Number.isFinite(scheduledMs) || !Number.isFinite(scheduledUnix)) {
    throw new Error(`Invalid scheduledTimeIso: ${scheduledTimeIso}`);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const minUnix = nowSec + MIN_SCHEDULE_LEAD_SEC;
  const maxUnix = nowSec + MAX_SCHEDULE_LEAD_SEC;
  if (scheduledUnix < minUnix || scheduledUnix > maxUnix) {
    throw new Error(
      `scheduledTimeIso (${scheduledTimeIso}) is outside allowed Meta scheduling window [${MIN_SCHEDULE_LEAD_SEC}s..${MAX_SCHEDULE_LEAD_SEC}s from now]`
    );
  }

  const reelsEndpoint = `${GRAPH_BASE}/${encodeURIComponent(pageId)}/video_reels`;

  try {
    const startRes = await fetchImpl(reelsEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upload_phase: 'start',
        access_token: pageToken
      })
    });
    const startJson = await readJsonSafe(startRes);
    if (!startRes.ok || startJson?.error || !startJson?.video_id) {
      throw new Error(formatGraphError('Facebook Reels start phase failed', startRes, startJson, pageToken));
    }

    const videoId = String(startJson.video_id);
    const uploadUrl = startJson.upload_url || `${RUPLOAD_BASE}/${videoId}`;

    const videoRes = await fetchImpl(videoUrl);
    if (!videoRes.ok) {
      throw new Error(`Failed to download source video (${videoRes.status ?? 'unknown'}) from ${videoUrl}`);
    }
    const videoBytes = Buffer.from(await videoRes.arrayBuffer());
    if (videoBytes.byteLength === 0) {
      throw new Error(`Downloaded empty video bytes from ${videoUrl}`);
    }

    const uploadRes = await fetchImpl(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: 'OAuth ' + pageToken,
        offset: '0',
        file_size: String(videoBytes.byteLength),
        'Content-Type': 'application/octet-stream'
      },
      body: videoBytes
    });
    const uploadJson = await readJsonSafe(uploadRes);
    if (!uploadRes.ok || uploadJson?.error) {
      throw new Error(formatGraphError('Facebook Reels upload phase failed', uploadRes, uploadJson, pageToken));
    }

    const finishRes = await fetchImpl(reelsEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upload_phase: 'finish',
        video_id: videoId,
        video_state: 'SCHEDULED',
        scheduled_publish_time: scheduledUnix,
        description: description || '',
        is_ai_generated: Boolean(isAiGenerated),
        access_token: pageToken
      })
    });
    const finishJson = await readJsonSafe(finishRes);
    if (!finishRes.ok || finishJson?.error || finishJson?.success === false) {
      throw new Error(formatGraphError('Facebook Reels finish phase failed', finishRes, finishJson, pageToken));
    }

    return {
      postId: videoId,
      status: 'scheduled',
      dueAt: scheduledTimeIso,
      isAiGenerated: Boolean(isAiGenerated),
      transport: 'facebook_direct'
    };
  } catch (err) {
    throw new Error(sanitizeSecret(err?.message || err, pageToken));
  }
}
