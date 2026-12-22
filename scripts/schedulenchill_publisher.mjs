// scripts/schedulenchill_publisher.mjs - Schedule & Chill MCP HTTP client for Hybrid Publishing
const MCP_URL = process.env.SCHEDULENCHILL_MCP_URL || 'https://schedulenchill.com/mcp';

export function hasScheduleNChillConfig() {
  return Boolean((process.env.SCHEDULENCHILL_TOKEN || '').trim());
}

export class ScheduleNChillClient {
  constructor(token = (process.env.SCHEDULENCHILL_TOKEN || '').trim()) {
    if (!token) throw new Error('SCHEDULENCHILL_TOKEN is required.');
    this.token = token;
    this.sessionId = null;
    this.reqId = 1;
    this.initialized = false;
  }

  async _post(payload) {
    const headers = {
      'Authorization': `Bearer ${this.token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream'
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;

    const res = await fetch(MCP_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Schedule & Chill HTTP ${res.status}: ${text.slice(0, 400)}`);
    }
    return text ? JSON.parse(text) : null;
  }

  async ensureInitialized() {
    if (this.initialized) return;
    await this._post({
      jsonrpc: '2.0',
      id: this.reqId++,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'hybrid-cloud-publisher', version: '1.0' }
      }
    });
    await this._post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.initialized = true;
  }

  async callTool(name, args = {}) {
    await this.ensureInitialized();
    const res = await this._post({
      jsonrpc: '2.0',
      id: this.reqId++,
      method: 'tools/call',
      params: { name, arguments: args }
    });
    if (res?.error) {
      throw new Error(`MCP ${name} error: ${JSON.stringify(res.error)}`);
    }
    const result = res?.result;
    const rawText = result?.content?.[0]?.text || '';
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = { raw: rawText };
    }
    if (result?.isError) {
      throw new Error(`Schedule & Chill ${name} failed: ${rawText || JSON.stringify(result)}`);
    }
    return parsed;
  }
}

export async function fetchScheduleNChillContext(client) {
  const accData = await client.callTool('get_accounts', {});
  const accounts = (accData?.accounts || []).filter(a => a.is_active);
  const youtubeAccount = accounts.find(a => a.platform === 'youtube') || null;
  const tiktokAccount = accounts.find(a => a.platform === 'tiktok') || null;

  let tiktokCreatorInfo = null;
  if (tiktokAccount) {
    tiktokCreatorInfo = await client.callTool('get_tiktok_creator_info', {
      account_id: tiktokAccount.id
    });
  }

  const postsData = await client.callTool('list_posts', { status: 'all', limit: 50 });
  const posts = postsData?.posts || [];

  return { accounts, youtubeAccount, tiktokAccount, tiktokCreatorInfo, posts };
}

/**
 * Convert Schedule & Chill posts into per-platform slot records compatible with isSlotSafe.
 */
export function buildScheduleNChillPostLists(posts, youtubeAccount, tiktokAccount) {
  const ytPosts = [];
  const ttPosts = [];

  for (const post of posts) {
    if (!post?.scheduled_at) continue;
    const perAccounts = post.accounts || [];
    for (const ch of perAccounts) {
      if (ch.status === 'failed' || ch.status === 'cancelled') continue;
      const mapped = {
        id: `sc_${post.id}_${ch.account_id}`,
        status: ch.status === 'published' ? 'sent' : 'scheduled',
        dueAt: post.scheduled_at,
        sentAt: ch.status === 'published' ? post.scheduled_at : null
      };
      if (youtubeAccount && ch.account_id === youtubeAccount.id) ytPosts.push(mapped);
      if (tiktokAccount && ch.account_id === tiktokAccount.id) ttPosts.push(mapped);
    }
  }
  return { ytPosts, ttPosts };
}

export async function ensureUploadedMedia(client, { videoUrl, filename, folder, altText, maxRetries = 3 }) {
  if (filename) {
    const existing = await client.callTool('browse_media', { search: filename, type: 'video', limit: 10 });
    const exact = (existing?.media || []).find(m => m.filename === filename);
    if (exact?.id) {
      return { mediaId: exact.id, url: exact.url, reused: true };
    }
  }
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const uploaded = await client.callTool('upload_media', {
        source: 'url',
        url: videoUrl,
        filename,
        folder,
        alt_text: altText
      });
      if (!uploaded?.media_id) {
        throw new Error(`upload_media did not return media_id: ${JSON.stringify(uploaded)}`);
      }
      return { mediaId: uploaded.media_id, url: uploaded.url, reused: false };
    } catch (err) {
      const msg = String(err?.message || '');
      if (attempt < maxRetries && msg.includes('upload_server_busy')) {
        const m = msg.match(/"retry_after_seconds"\s*:\s*(\d+)/);
        const waitSec = Math.min(Math.max(m ? Number(m[1]) + 2 : 62, 10), 90);
        console.warn(`[Schedule & Chill] Upload server busy (attempt ${attempt}/${maxRetries}). Waiting ${waitSec}s before retry...`);
        await new Promise(r => setTimeout(r, waitSec * 1000));
        continue;
      }
      throw err;
    }
  }
}

export async function scheduleViaScheduleNChill(client, {
  accountIds,
  whenIso,
  content,
  mediaId,
  youtubeAccountId,
  youtubeMeta,
  tiktokAccountId,
  tiktokPrivacyLevel = 'PUBLIC_TO_EVERYONE'
}) {
  const platformOptions = [];
  if (youtubeAccountId && accountIds.includes(youtubeAccountId)) {
    platformOptions.push({
      account_id: youtubeAccountId,
      options: {
        title: String(youtubeMeta?.title || 'Short Video').slice(0, 100),
        description: String(youtubeMeta?.description || content || '').slice(0, 5000),
        tags: Array.isArray(youtubeMeta?.tags) ? youtubeMeta.tags : [],
        privacy: 'public',
        category: String(youtubeMeta?.categoryId || '22'),
        made_for_kids: 'no',
        altered_content: 'no'
      }
    });
  }
  if (tiktokAccountId && accountIds.includes(tiktokAccountId)) {
    platformOptions.push({
      account_id: tiktokAccountId,
      options: {
        privacy_level: tiktokPrivacyLevel,
        allow_comment: true,
        allow_duet: false,
        allow_stitch: false,
        commercial_content: false
      }
    });
  }

  return client.callTool('schedule_post', {
    content,
    account_ids: accountIds,
    when: whenIso,
    media_ids: [mediaId],
    platform_options: platformOptions
  });
}
