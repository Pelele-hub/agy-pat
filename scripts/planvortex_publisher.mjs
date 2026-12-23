// scripts/planvortex_publisher.mjs - PlanVortex REST API client for Hybrid Publishing (YouTube + TikTok)
const API_BASE = process.env.PLANVORTEX_API_BASE || 'https://api.planvortex.com/v1.0.0';

export function hasPlanVortexConfig() {
  return Boolean(
    (process.env.PLANVORTEX_CLIENT_ID || '').trim() &&
    (process.env.PLANVORTEX_CLIENT_SECRET || '').trim()
  );
}

export class PlanVortexClient {
  constructor({
    clientId = (process.env.PLANVORTEX_CLIENT_ID || '').trim(),
    clientSecret = (process.env.PLANVORTEX_CLIENT_SECRET || '').trim(),
    organizationId = (process.env.PLANVORTEX_ORGANIZATION_ID || '').trim()
  } = {}) {
    if (!clientId || !clientSecret) {
      throw new Error('PLANVORTEX_CLIENT_ID and PLANVORTEX_CLIENT_SECRET are required.');
    }
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.organizationId = organizationId || null;
    this.accessToken = null;
    this.tokenExpiresAtMs = 0;
  }

  async ensureToken() {
    if (this.accessToken && Date.now() < this.tokenExpiresAtMs - 60_000) {
      return this.accessToken;
    }
    const res = await fetch(`${API_BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.clientId,
        client_secret: this.clientSecret
      })
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`PlanVortex OAuth HTTP ${res.status}: ${text.slice(0, 400)}`);
    }
    const json = JSON.parse(text);
    if (!json.access_token) {
      throw new Error(`PlanVortex OAuth missing access_token: ${text.slice(0, 400)}`);
    }
    this.accessToken = json.access_token;
    this.tokenExpiresAtMs = Date.now() + (Number(json.expires_in || 1500) * 1000);
    return this.accessToken;
  }

  async request(method, apiPath, { headers = {}, body = undefined, maxRetries = 3 } = {}) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const token = await this.ensureToken();
      const res = await fetch(`${API_BASE}${apiPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...headers
        },
        body
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = { raw: text };
      }

      if (res.status === 429 && attempt < maxRetries) {
        // Code 815 (daily upload bytes) and 926 (monthly cap) won't clear in seconds; fail fast
        if (parsed?.code === 815 || parsed?.code === 926 || parsed?.code === 979) {
          throw new Error(`PlanVortex ${method} ${apiPath} HTTP 429 (code ${parsed.code}): ${parsed.message || text.slice(0, 300)}`);
        }
        const retryAfter = Number(res.headers.get('retry-after')) || parsed?.data?.retry_after || (2 ** attempt);
        const waitSec = Math.min(Math.max(retryAfter, 1), 65);
        console.warn(`[PlanVortex] HTTP 429 on ${method} ${apiPath}, retrying in ${waitSec}s...`);
        await new Promise(r => setTimeout(r, waitSec * 1000));
        continue;
      }

      if (res.status === 401 && attempt < maxRetries) {
        this.accessToken = null;
        continue;
      }

      if (!res.ok) {
        throw new Error(`PlanVortex ${method} ${apiPath} HTTP ${res.status}: ${parsed?.message || text.slice(0, 400)}`);
      }
      return parsed;
    }
  }

  async resolveOrganizationId() {
    if (this.organizationId) return this.organizationId;
    const data = await this.request('GET', '/clients_organizations');
    const orgId = data?.clients?.[0]?.organizations?.[0]?._id;
    if (!orgId) {
      throw new Error(`Could not resolve PlanVortex organizationId: ${JSON.stringify(data).slice(0, 300)}`);
    }
    this.organizationId = orgId;
    return orgId;
  }
}

export async function fetchPlanVortexContext(client) {
  const orgId = await client.resolveOrganizationId();
  const [acctData, pubData, useData] = await Promise.all([
    client.request('GET', `/organizations/${orgId}/accounts`),
    client.request('GET', `/organizations/${orgId}/publish?limit=100`),
    client.request('GET', `/organizations/${orgId}/use`)
  ]);

  const accounts = (acctData?.accounts || []).filter(a => !a.deleted && !a.paused);
  const youtubeAccount = accounts.find(a => a.social_network === 'youtube') || null;
  const tiktokAccount = accounts.find(a => a.social_network === 'tiktok') || null;

  let tiktokPublishSettings = null;
  if (tiktokAccount) {
    try {
      const ps = await client.request('GET', `/organizations/${orgId}/accounts/${tiktokAccount._id}/publish_settings`);
      tiktokPublishSettings = ps?.publish_settings || null;
    } catch (err) {
      console.warn(`[PlanVortex] Could not fetch TikTok publish_settings:`, err.message);
    }
  }

  return {
    orgId,
    accounts,
    youtubeAccount,
    tiktokAccount,
    tiktokPublishSettings,
    publications: pubData?.publications || [],
    usage: useData || null
  };
}

/**
 * Convert PlanVortex publications into per-platform slot records compatible with isSlotSafe.
 */
export function buildPlanVortexPostLists(publications, youtubeAccount, tiktokAccount) {
  const ytPosts = [];
  const ttPosts = [];

  for (const pub of publications) {
    if (pub?.deleted || !pub?.publish_date || pub?.state === 'withErrors' || pub?.state === 'draft') continue;
    const acctId = typeof pub.id_account === 'object' ? (pub.id_account?._id || pub.id_account?.id) : pub.id_account;
    const mapped = {
      id: `pv_${pub._id}`,
      status: pub.state === 'sended' ? 'sent' : 'scheduled',
      dueAt: pub.publish_date,
      sentAt: pub.state === 'sended' ? pub.publish_date : null
    };
    if (youtubeAccount && (acctId === youtubeAccount._id || pub.social_network === 'youtube')) {
      ytPosts.push(mapped);
    }
    if (tiktokAccount && (acctId === tiktokAccount._id || pub.social_network === 'tiktok')) {
      ttPosts.push(mapped);
    }
  }
  return { ytPosts, ttPosts };
}

export async function ensurePlanVortexMedia(client, orgId, { videoUrl, filename, isAiGenerated = false }) {
  if (filename) {
    const listData = await client.request('GET', `/organizations/${orgId}/uploads?limit=100`);
    const existing = (listData?.uploads || []).find(
      u => !u.deleted_from_local && u.name === filename
    );
    if (existing?._id) {
      return { fileId: existing._id, reused: true };
    }
  }

  const dlRes = await fetch(videoUrl);
  if (!dlRes.ok) {
    throw new Error(`Failed to download video from ${videoUrl}: HTTP ${dlRes.status}`);
  }
  const buf = Buffer.from(await dlRes.arrayBuffer());
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'video/mp4' }), filename || 'video.mp4');
  fd.append('ai_generated', isAiGenerated ? 'true' : 'false');

  const upData = await client.request('POST', `/organizations/${orgId}/uploads`, {
    body: fd
  });
  const fileId = upData?.upload?._id || upData?.upload?.id || upData?._id;
  if (!fileId) {
    throw new Error(`PlanVortex upload did not return file ID: ${JSON.stringify(upData).slice(0, 300)}`);
  }
  return { fileId, reused: false };
}

export async function scheduleViaPlanVortex(client, orgId, {
  targets,
  whenIso,
  content,
  fileId,
  youtubeAccount,
  youtubeMeta,
  tiktokAccount,
  tiktokPublishSettings,
  tiktokLabel = 'TikTok',
  youtubeLabel = 'YouTube Shorts'
}) {
  const results = [];

  for (const target of targets) {
    if (target === 'youtube' && youtubeAccount) {
      const payload = {
        social_network: 'youtube',
        title: String(youtubeMeta?.title || 'Short Video').slice(0, 100),
        text: String(youtubeMeta?.description || content || '').slice(0, 5000),
        files: [fileId],
        visibility: 'public',
        made_for_kids: false,
        publication_type: 'profile',
        ...(whenIso ? { publish_date: whenIso } : {})
      };
      try {
        const res = await client.request('POST', `/organizations/${orgId}/accounts/${youtubeAccount._id}/publish`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const pub = res?.publication;
        if (!pub?._id || pub.state === 'withErrors') {
          const errMsg = JSON.stringify(pub?.publication_errors || res);
          results.push({ platform: 'youtube', channelName: youtubeLabel, accountId: youtubeAccount._id, ok: false, error: errMsg });
        } else {
          results.push({
            platform: 'youtube',
            channelName: youtubeLabel,
            accountId: youtubeAccount._id,
            ok: true,
            postId: pub._id,
            dueAt: pub.publish_date || whenIso,
            state: pub.state
          });
        }
      } catch (err) {
        results.push({ platform: 'youtube', channelName: youtubeLabel, accountId: youtubeAccount._id, ok: false, error: err.message });
      }
    }

    if (target === 'tiktok' && tiktokAccount) {
      const opts = tiktokPublishSettings?.visibility_options || ['public'];
      const visibility = opts.includes('public') ? 'public' : (opts[0] || 'public');
      const payload = {
        social_network: 'tiktok',
        title: String(youtubeMeta?.title || 'Short Video').slice(0, 150),
        text: String(content || youtubeMeta?.description || '').slice(0, 2200),
        files: [fileId],
        visibility,
        interactions: { comments: true, duet: false, stitch: false },
        publication_type: 'profile',
        ...(whenIso ? { publish_date: whenIso } : {})
      };
      try {
        const res = await client.request('POST', `/organizations/${orgId}/accounts/${tiktokAccount._id}/publish`, {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const pub = res?.publication;
        if (!pub?._id || pub.state === 'withErrors') {
          const errMsg = JSON.stringify(pub?.publication_errors || res);
          results.push({ platform: 'tiktok', channelName: tiktokLabel, accountId: tiktokAccount._id, ok: false, error: errMsg });
        } else {
          results.push({
            platform: 'tiktok',
            channelName: tiktokLabel,
            accountId: tiktokAccount._id,
            ok: true,
            postId: pub._id,
            dueAt: pub.publish_date || whenIso,
            state: pub.state
          });
        }
      } catch (err) {
        results.push({ platform: 'tiktok', channelName: tiktokLabel, accountId: tiktokAccount._id, ok: false, error: err.message });
      }
    }
  }

  return results;
}
