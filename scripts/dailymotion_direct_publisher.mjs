// Direct Dailymotion API v2 Video Publisher (cloud & local)
import { parseBoolEnv } from './facebook_reels_publisher.mjs';

const DM_TOKEN_URL = 'https://oauth2.dailymotion.com/v2/token';
const DM_API_BASE = 'https://api.dailymotion.com/v2';

export function hasDailymotionDirectConfig(env = process.env) {
  return (
    parseBoolEnv(env?.DM_DIRECT_ENABLED, true) &&
    Boolean(env?.DM_CLIENT_ID && env?.DM_CLIENT_SECRET)
  );
}

export async function getDailymotionAccessToken({
  clientId = process.env.DM_CLIENT_ID,
  clientSecret = process.env.DM_CLIENT_SECRET,
  scope = 'account.read video.manage',
  fetchImpl = fetch
} = {}) {
  if (!clientId || !clientSecret) {
    throw new Error('Missing DM_CLIENT_ID or DM_CLIENT_SECRET');
  }
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: String(clientId).trim(),
    client_secret: String(clientSecret).trim()
  });
  if (scope) body.set('scope', scope);

  const res = await fetchImpl(DM_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`Dailymotion OAuth token failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

export async function resolveDailymotionProfileId(accessToken, {
  profileId = process.env.DM_PROFILE_ID,
  fetchImpl = fetch
} = {}) {
  if (profileId && String(profileId).trim()) {
    return String(profileId).trim();
  }
  const res = await fetchImpl(`${DM_API_BASE}/me`, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`
    }
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Dailymotion GET /v2/me failed (${res.status}): ${JSON.stringify(data)}`);
  }
  const resolved = data?.profiles?.[0]?.profile_id;
  if (!resolved) {
    throw new Error('No Dailymotion profile_id found on account.');
  }
  return resolved;
}

export async function publishDailymotionVideo({
  clientId = process.env.DM_CLIENT_ID,
  clientSecret = process.env.DM_CLIENT_SECRET,
  profileId = process.env.DM_PROFILE_ID,
  videoUrl,
  title,
  description = '',
  tags = [],
  visibility = 'public',
  isForKids = false,
  fetchImpl = fetch
}) {
  if (!videoUrl) throw new Error('publishDailymotionVideo requires videoUrl');

  const accessToken = await getDailymotionAccessToken({ clientId, clientSecret, fetchImpl });
  const targetProfileId = await resolveDailymotionProfileId(accessToken, { profileId, fetchImpl });

  let videoBytes = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const dl = await fetchImpl(videoUrl);
    if (dl.ok) {
      videoBytes = Buffer.from(await dl.arrayBuffer());
      break;
    }
    if (attempt === 2) {
      throw new Error(`Failed downloading videoUrl (${dl.status}): ${videoUrl}`);
    }
    await new Promise(r => setTimeout(r, 2000));
  }

  // 1. Initialize Dailymotion upload session
  const sessRes = await fetchImpl(`${DM_API_BASE}/files/upload_sessions`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`
    }
  });
  const sessData = await sessRes.json();
  if (!sessRes.ok || !sessData?.upload_url) {
    throw new Error(`Dailymotion upload_sessions failed (${sessRes.status}): ${JSON.stringify(sessData)}`);
  }

  // 2. Upload MP4 bytes via multipart/form-data
  const filename = (() => {
    try {
      const p = new URL(videoUrl).pathname.split('/').pop();
      return p && p.includes('.') ? p : 'video.mp4';
    } catch {
      return 'video.mp4';
    }
  })();

  const form = new FormData();
  form.append('file', new Blob([videoBytes], { type: 'video/mp4' }), filename);
  const upRes = await fetchImpl(sessData.upload_url, {
    method: 'POST',
    body: form
  });
  const upData = await upRes.json();
  if (!upRes.ok || !upData?.url) {
    throw new Error(`Dailymotion file upload failed (${upRes.status}): ${JSON.stringify(upData)}`);
  }

  // 3. Create & publish video object on the target profile
  const cleanTags = Array.isArray(tags)
    ? tags.map(t => String(t).replace(/^#+/, '').trim()).filter(Boolean).slice(0, 12)
    : [];

  const payload = {
    title: String(title || 'Video').slice(0, 255),
    visibility: visibility || 'public',
    is_for_kids: Boolean(isForKids),
    source: { file_url: upData.url }
  };
  if (description && String(description).trim()) {
    payload.description = String(description).trim();
  }
  if (cleanTags.length > 0) {
    payload.tags = cleanTags;
  }

  const createRes = await fetchImpl(`${DM_API_BASE}/profiles/${encodeURIComponent(targetProfileId)}/videos`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`
    },
    body: JSON.stringify(payload)
  });
  const createData = await createRes.json();
  if (!createRes.ok) {
    throw new Error(`Dailymotion create video failed (${createRes.status}): ${JSON.stringify(createData)}`);
  }

  const videoId = createData.video_id || createData.id;
  return {
    postId: videoId,
    profileId: targetProfileId,
    videoUrl: videoId ? `https://www.dailymotion.com/video/${videoId}` : null,
    status: 'sent',
    dueAt: createData.created_at || new Date().toISOString(),
    transport: 'dailymotion_direct_immediate'
  };
}
