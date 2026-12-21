// Direct YouTube Data API v3 Shorts Publisher & Scheduler (cloud & local)
export function parseBoolEnv(value, defaultValue = true) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '') return defaultValue;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  return defaultValue;
}

export function hasYouTubeDirectConfig(env = process.env) {
  return (
    parseBoolEnv(env?.YT_DIRECT_ENABLED, true) &&
    Boolean(env?.YT_CLIENT_ID && env?.YT_CLIENT_SECRET && env?.YT_REFRESH_TOKEN)
  );
}

export async function getYouTubeAccessToken({
  clientId = process.env.YT_CLIENT_ID,
  clientSecret = process.env.YT_CLIENT_SECRET,
  refreshToken = process.env.YT_REFRESH_TOKEN,
  fetchImpl = fetch
} = {}) {
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Missing YT_CLIENT_ID, YT_CLIENT_SECRET, or YT_REFRESH_TOKEN');
  }
  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId.trim(),
      client_secret: clientSecret.trim(),
      refresh_token: refreshToken.trim(),
      grant_type: 'refresh_token'
    })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`YouTube OAuth token refresh failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

export async function fetchYouTubeChannelPosts({
  clientId = process.env.YT_CLIENT_ID,
  clientSecret = process.env.YT_CLIENT_SECRET,
  refreshToken = process.env.YT_REFRESH_TOKEN,
  maxResults = 25,
  fetchImpl = fetch
} = {}) {
  const accessToken = await getYouTubeAccessToken({ clientId, clientSecret, refreshToken, fetchImpl });

  const chRes = await fetchImpl(
    'https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true',
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const chData = await chRes.json();
  if (!chRes.ok) {
    throw new Error(`YouTube channels.list failed (${chRes.status}): ${JSON.stringify(chData)}`);
  }
  const uploadsPlaylistId = chData.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploadsPlaylistId) return [];

  const plRes = await fetchImpl(
    `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(uploadsPlaylistId)}&maxResults=${Math.min(50, maxResults)}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const plData = await plRes.json();
  if (!plRes.ok) {
    throw new Error(`YouTube playlistItems.list failed (${plRes.status}): ${JSON.stringify(plData)}`);
  }
  const ids = (plData.items || [])
    .map(i => i.contentDetails?.videoId)
    .filter(Boolean);
  if (ids.length === 0) return [];

  const vidRes = await fetchImpl(
    `https://www.googleapis.com/youtube/v3/videos?part=snippet,status&id=${encodeURIComponent(ids.join(','))}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const vidData = await vidRes.json();
  if (!vidRes.ok) {
    throw new Error(`YouTube videos.list failed (${vidRes.status}): ${JSON.stringify(vidData)}`);
  }

  const nowMs = Date.now();
  const mapped = [];
  for (const v of vidData.items || []) {
    const privacy = v.status?.privacyStatus;
    const publishAt = v.status?.publishAt || null;
    const publishedAt = v.snippet?.publishedAt || null;

    if (privacy === 'private' && publishAt && new Date(publishAt).getTime() > nowMs) {
      mapped.push({
        id: v.id,
        status: 'scheduled',
        dueAt: publishAt,
        sentAt: null,
        transport: 'youtube_direct'
      });
    } else if (privacy === 'public') {
      const ts = publishAt || publishedAt;
      mapped.push({
        id: v.id,
        status: 'sent',
        dueAt: ts,
        sentAt: ts,
        transport: 'youtube_direct'
      });
    }
  }
  return mapped;
}

export async function scheduleYouTubeShort({
  clientId = process.env.YT_CLIENT_ID,
  clientSecret = process.env.YT_CLIENT_SECRET,
  refreshToken = process.env.YT_REFRESH_TOKEN,
  videoUrl,
  title,
  description = '',
  tags = [],
  categoryId = '22',
  defaultLanguage = null,
  defaultAudioLanguage = null,
  scheduledTimeIso = null,
  madeForKids = false,
  notifySubscribers = true,
  fetchImpl = fetch
}) {
  if (!videoUrl) throw new Error('scheduleYouTubeShort requires videoUrl');

  const accessToken = await getYouTubeAccessToken({ clientId, clientSecret, refreshToken, fetchImpl });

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

  const useSchedule = Boolean(scheduledTimeIso);
  const statusObj = {
    privacyStatus: useSchedule ? 'private' : 'public',
    selfDeclaredMadeForKids: Boolean(madeForKids)
  };
  if (useSchedule) {
    statusObj.publishAt = scheduledTimeIso;
  }

  const snippet = {
    title: String(title || 'Short').slice(0, 95),
    description: String(description || ''),
    tags: Array.isArray(tags) ? tags : [],
    categoryId: String(categoryId || '22')
  };
  if (defaultLanguage) {
    snippet.defaultLanguage = String(defaultLanguage);
  }
  if (defaultAudioLanguage) {
    snippet.defaultAudioLanguage = String(defaultAudioLanguage);
  }

  const metadata = {
    snippet,
    status: statusObj
  };

  const notifyParam = notifySubscribers ? 'true' : 'false';
  const initRes = await fetchImpl(
    `https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=${notifyParam}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(videoBytes.length),
        'X-Upload-Content-Type': 'video/mp4'
      },
      body: JSON.stringify(metadata)
    }
  );
  if (!initRes.ok) {
    const errText = await initRes.text();
    throw new Error(`YouTube resumable init failed (${initRes.status}): ${errText}`);
  }

  const uploadLocation = initRes.headers.get('location');
  if (!uploadLocation) {
    throw new Error('YouTube resumable init missing Location header.');
  }

  const putRes = await fetchImpl(uploadLocation, {
    method: 'PUT',
    headers: {
      'Content-Length': String(videoBytes.length),
      'Content-Type': 'video/mp4'
    },
    body: videoBytes
  });
  const result = await putRes.json();
  if (!putRes.ok || !result?.id) {
    throw new Error(`YouTube upload failed (${putRes.status}): ${JSON.stringify(result)}`);
  }

  return {
    postId: result.id,
    videoUrl: `https://www.youtube.com/watch?v=${result.id}`,
    status: useSchedule ? 'scheduled' : 'sent',
    dueAt: result.status?.publishAt || scheduledTimeIso || result.snippet?.publishedAt || new Date().toISOString(),
    transport: useSchedule ? 'youtube_direct' : 'youtube_direct_immediate'
  };
}
