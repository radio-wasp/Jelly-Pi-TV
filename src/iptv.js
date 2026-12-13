const crypto = require('crypto');

const USER_AGENT = 'VLC/3.0.20 LibVLC/3.0.20';
const PLAYLIST_TTL_MS = 10 * 60 * 1000; // 10 min
const EPG_TTL_MS = 30 * 60 * 1000; // 30 min

const channelCache = new Map(); // sourceId -> { ts, channels }
const epgCache = new Map(); // epgUrl -> { ts, programsByTvgId }

function clearCache(sourceId) {
  if (sourceId) {
    channelCache.delete(sourceId);
  } else {
    channelCache.clear();
    epgCache.clear();
  }
}

function normalizeUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

async function fetchText(url, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: '*/*' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, timeoutMs = 20000) {
  const text = await fetchText(url, timeoutMs);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON response from Xtream server');
  }
}

function hashId(str) {
  return crypto.createHash('sha1').update(String(str)).digest('hex').slice(0, 12);
}

// ---- M3U / M3U8 Parser ----
function parseM3u(content, source) {
  const lines = content.split(/\r?\n/);
  const channels = [];
  let current = null;
  let seq = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF:')) {
      const attrs = {};
      const attrRegex = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
      let m;
      while ((m = attrRegex.exec(line)) !== null) {
        attrs[m[1].toLowerCase()] = m[2].trim();
      }
      const commaIdx = line.lastIndexOf(',');
      const displayName = commaIdx !== -1 ? line.slice(commaIdx + 1).trim() : '';

      current = {
        name: displayName || attrs['tvg-name'] || `Channel ${seq}`,
        tvgId: attrs['tvg-id'] || '',
        number: attrs['tvg-chno'] || attrs['channel-number'] || '',
        group: attrs['group-title'] || 'General',
        logo: attrs['tvg-logo'] || null,
      };
    } else if (!line.startsWith('#') && current) {
      const streamUrl = line;
      channels.push({
        id: `m3u-${hashId(source.id + ':' + streamUrl)}`,
        sourceType: 'm3u',
        serverId: source.id,
        serverName: source.name,
        name: current.name,
        number: current.number || String(seq),
        group: current.group,
        tvgId: current.tvgId,
        channelType: 'TV',
        imageUrl: current.logo || null,
        streamUrl,
        currentProgram: null,
      });
      seq++;
      current = null;
    }
  }

  return channels;
}

// ---- XMLTV EPG Parser (lightweight, extracts current + next 6h programs) ----
function parseXmltvDate(raw) {
  // Format: YYYYMMDDHHMMSS +0000
  const m = String(raw || '').match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\s*([+-]\d{4})?/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ? m[7].slice(0, 3) + ':' + m[7].slice(3) : 'Z'}`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'");
}

async function getXmltvPrograms(epgUrl, hours = 6) {
  if (!epgUrl) return {};
  const cached = epgCache.get(epgUrl);
  if (cached && Date.now() - cached.ts < EPG_TTL_MS) {
    return cached.programsByTvgId;
  }

  const xml = await fetchText(epgUrl, 30000);
  const now = Date.now();
  const windowEnd = now + hours * 3600 * 1000;
  const programsByTvgId = {};

  const progRegex = /<programme\s+([^>]+)>([\s\S]*?)<\/programme>/gi;
  let match;
  while ((match = progRegex.exec(xml)) !== null) {
    const attrStr = match[1];
    const inner = match[2];

    const startM = attrStr.match(/start="([^"]+)"/i);
    const stopM = attrStr.match(/stop="([^"]+)"/i);
    const chanM = attrStr.match(/channel="([^"]+)"/i);
    if (!startM || !stopM || !chanM) continue;

    const startDate = parseXmltvDate(startM[1]);
    const endDate = parseXmltvDate(stopM[1]);
    if (!startDate || !endDate) continue;
    if (endDate.getTime() < now || startDate.getTime() > windowEnd) continue;

    const titleM = inner.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const descM = inner.match(/<desc[^>]*>([\s\S]*?)<\/desc>/i);
    const tvgId = decodeXmlEntities(chanM[1]);

    if (!programsByTvgId[tvgId]) programsByTvgId[tvgId] = [];
    programsByTvgId[tvgId].push({
      id: `${tvgId}:${startDate.getTime()}`,
      name: titleM ? decodeXmlEntities(titleM[1].trim()) : 'Program',
      overview: descM ? decodeXmlEntities(descM[1].trim()) : '',
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
    });
  }

  for (const list of Object.values(programsByTvgId)) {
    list.sort((a, b) => a.startDate.localeCompare(b.startDate));
  }

  epgCache.set(epgUrl, { ts: Date.now(), programsByTvgId });
  return programsByTvgId;
}

// ---- Xtream Codes API ----
async function fetchXtreamChannels(source) {
  const base = normalizeUrl(source.serverUrl);
  const u = encodeURIComponent(source.username);
  const p = encodeURIComponent(source.password);
  const ext = source.streamFormat === 'm3u8' ? 'm3u8' : 'ts';

  const [catRes, streamRes] = await Promise.all([
    fetchJson(`${base}/player_api.php?username=${u}&password=${p}&action=get_live_categories`).catch(() => []),
    fetchJson(`${base}/player_api.php?username=${u}&password=${p}&action=get_live_streams`),
  ]);

  const catMap = new Map();
  if (Array.isArray(catRes)) {
    for (const c of catRes) {
      catMap.set(String(c.category_id), c.category_name || 'General');
    }
  }

  if (!Array.isArray(streamRes)) {
    throw new Error('Xtream server did not return a live streams list');
  }

  return streamRes.map((s, idx) => {
    const streamId = String(s.stream_id);
    const streamUrl = `${base}/live/${u}/${p}/${streamId}.${ext}`;
    return {
      id: `xt-${source.id}-${streamId}`,
      sourceType: 'xtream',
      serverId: source.id,
      serverName: source.name,
      name: s.name || `Channel ${idx + 1}`,
      number: s.num ? String(s.num) : String(idx + 1),
      group: catMap.get(String(s.category_id)) || 'Live TV',
      tvgId: s.epg_channel_id || '',
      channelType: 'TV',
      imageUrl: s.stream_icon || null,
      streamUrl,
      currentProgram: null,
    };
  });
}

// ---- Test Source Before Saving ----
async function testIptvSource(input) {
  const type = input.type;
  if (type === 'm3u') {
    const m3uUrl = String(input.m3uUrl || '').trim();
    if (!/^https?:\/\//i.test(m3uUrl)) {
      throw new Error('M3U URL must start with http:// or https://');
    }
    const text = await fetchText(m3uUrl, 20000);
    if (!text.includes('#EXTINF')) {
      throw new Error('URL did not contain a valid #EXTINF M3U playlist');
    }
    const parsed = parseM3u(text, { id: 'test', name: input.name || 'M3U Playlist' });
    return {
      ok: true,
      type: 'm3u',
      name: String(input.name || '').trim() || 'M3U Playlist',
      channelCount: parsed.length,
    };
  }

  if (type === 'xtream') {
    const serverUrl = normalizeUrl(input.serverUrl);
    const username = String(input.username || '').trim();
    const password = String(input.password || '').trim();
    if (!/^https?:\/\//i.test(serverUrl) || !username || !password) {
      throw new Error('Xtream Server URL, Username, and Password are required');
    }
    const auth = await fetchJson(
      `${serverUrl}/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`
    );
    if (!auth?.user_info || String(auth.user_info.auth) !== '1') {
      throw new Error('Xtream Codes authentication failed (check username/password)');
    }
    const streams = await fetchJson(
      `${serverUrl}/player_api.php?username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}&action=get_live_streams`
    ).catch(() => []);

    return {
      ok: true,
      type: 'xtream',
      name: String(input.name || '').trim() || auth.server_info?.url || serverUrl,
      status: auth.user_info.status || 'Active',
      channelCount: Array.isArray(streams) ? streams.length : 0,
    };
  }

  throw new Error('Unsupported IPTV source type (expected "m3u" or "xtream")');
}

// ---- Load Channels + Optional EPG from All Enabled IPTV Sources ----
async function getSourceChannels(source, forceRefresh = false) {
  const cached = channelCache.get(source.id);
  if (!forceRefresh && cached && Date.now() - cached.ts < PLAYLIST_TTL_MS) {
    return cached.channels;
  }

  let channels = [];
  if (source.type === 'm3u') {
    const text = await fetchText(source.m3uUrl);
    channels = parseM3u(text, source);
  } else if (source.type === 'xtream') {
    channels = await fetchXtreamChannels(source);
  }

  channelCache.set(source.id, { ts: Date.now(), channels });
  return channels;
}

async function getAllIptvChannels(sources, { includeEpg = false, hours = 4, forceRefresh = false } = {}) {
  const enabled = (sources || []).filter((s) => s.enabled !== false);
  const channels = [];
  const programsByChannel = {};
  const errors = [];

  const results = await Promise.allSettled(
    enabled.map(async (source) => {
      const list = await getSourceChannels(source, forceRefresh);
      let epgMap = {};
      if (includeEpg) {
        const epgUrl = source.epgUrl
          ? source.epgUrl
          : (source.type === 'xtream'
              ? `${normalizeUrl(source.serverUrl)}/xmltv.php?username=${encodeURIComponent(source.username)}&password=${encodeURIComponent(source.password)}`
              : '');
        if (epgUrl) {
          try {
            epgMap = await getXmltvPrograms(epgUrl, hours);
          } catch (err) {
            console.warn(`[IPTV] EPG warning for ${source.name}:`, err.message);
          }
        }
      }
      return { source, list, epgMap };
    })
  );

  const nowMs = Date.now();
  results.forEach((r, idx) => {
    if (r.status !== 'fulfilled') {
      errors.push({ server: enabled[idx].name, error: r.reason?.message || 'Failed to load IPTV source' });
      return;
    }
    const { source, list, epgMap } = r.value;
    for (const ch of list) {
      const progs = ch.tvgId ? (epgMap[ch.tvgId] || []) : [];
      const nowProg = progs.find(
        (p) => new Date(p.startDate).getTime() <= nowMs && new Date(p.endDate).getTime() > nowMs
      ) || progs[0] || null;

      const copy = { ...ch, currentProgram: nowProg };
      // Don't leak raw credentials in streamUrl to browser UI; server resolves by channel id
      const { streamUrl, ...publicChannel } = copy;
      channels.push(publicChannel);
      if (progs.length > 0) {
        programsByChannel[`${source.id}:${ch.id}`] = progs;
      }
    }
  });

  return { channels, programsByChannel, errors };
}

async function resolveIptvStreamUrl(sources, sourceId, channelId) {
  const source = (sources || []).find((s) => s.id === sourceId);
  if (!source) throw new Error('IPTV source not found');
  const list = await getSourceChannels(source, false);
  const ch = list.find((c) => c.id === channelId);
  if (!ch || !ch.streamUrl) throw new Error('IPTV channel not found');
  return {
    streamUrl: ch.streamUrl,
    channel: ch,
  };
}

module.exports = {
  clearCache,
  testIptvSource,
  getAllIptvChannels,
  resolveIptvStreamUrl,
};
