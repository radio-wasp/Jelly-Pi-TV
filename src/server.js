const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { loadConfig, saveConfig, sanitizeServer, sanitizeIptvSource } = require('./config');
const jellyfin = require('./jellyfin');
const iptv = require('./iptv');
const PiHub = require('./piHub');

const PORT = Number(process.env.PORT || 8090);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PI_CLIENT_DIR = path.join(__dirname, '..', 'pi-client');

let config = loadConfig();
let cachedChannels = [];

const app = express();
app.use(express.json({ limit: '2mb' }));

// Static assets
app.use(express.static(PUBLIC_DIR));

app.get('/tv', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'tv.html'));
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    servers: config.servers.length,
    connectedPis: hub.getPlayersSummary().length,
  });
});

// ---- Pi Setup Script & Agent Download ----
function resolvePublicBaseUrl(req) {
  if (process.env.PUBLIC_URL) {
    return process.env.PUBLIC_URL.replace(/\/+$/, '');
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

app.get('/api/setup-info', (req, res) => {
  const baseUrl = resolvePublicBaseUrl(req);
  res.json({
    serverUrl: baseUrl,
    installCommand: `curl -sSL ${baseUrl}/pi-setup.sh | bash`,
    tvUrl: `${baseUrl}/tv`,
  });
});

app.get('/pi-setup.sh', (req, res) => {
  const baseUrl = resolvePublicBaseUrl(req);
  const templatePath = path.join(PI_CLIENT_DIR, 'pi-setup.sh');
  const script = fs.readFileSync(templatePath, 'utf8').replaceAll('__JELLYPI_SERVER_URL__', baseUrl);
  res.type('text/x-shellscript').send(script);
});

app.get('/pi-agent.py', (req, res) => {
  res.type('text/x-python').sendFile(path.join(PI_CLIENT_DIR, 'pi-agent.py'));
});

// ---- Multi-Server Jellyfin Management ----
app.get('/api/servers', (req, res) => {
  res.json({
    servers: config.servers.map(sanitizeServer),
    settings: config.settings,
  });
});

app.post('/api/servers/test', async (req, res) => {
  try {
    const info = await jellyfin.authenticateServer(req.body || {}, config.deviceId);
    res.json({
      ok: true,
      name: info.name,
      url: info.url,
      username: info.username,
      userId: info.userId,
      hasLiveTv: info.hasLiveTv,
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/servers', async (req, res) => {
  try {
    const info = await jellyfin.authenticateServer(req.body || {}, config.deviceId);
    const entry = {
      id: 'srv-' + crypto.randomBytes(6).toString('hex'),
      ...info,
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    config.servers.push(entry);
    saveConfig(config);
    res.status(201).json({ server: sanitizeServer(entry) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/servers/:id', async (req, res) => {
  const idx = config.servers.findIndex((s) => s.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Server not found' });

  const srv = config.servers[idx];
  if (typeof req.body.name === 'string' && req.body.name.trim()) srv.name = req.body.name.trim();
  if (typeof req.body.enabled === 'boolean') srv.enabled = req.body.enabled;
  if (typeof req.body.hasLiveTv === 'boolean') srv.hasLiveTv = req.body.hasLiveTv;

  saveConfig(config);
  res.json({ server: sanitizeServer(srv) });
});

app.post('/api/servers/:id/refresh-livetv', async (req, res) => {
  const srv = config.servers.find((s) => s.id === req.params.id);
  if (!srv) return res.status(404).json({ error: 'Server not found' });
  srv.hasLiveTv = await jellyfin.detectLiveTv(srv.url, srv.accessToken, config.deviceId);
  saveConfig(config);
  res.json({ server: sanitizeServer(srv) });
});

app.delete('/api/servers/:id', (req, res) => {
  const before = config.servers.length;
  config.servers = config.servers.filter((s) => s.id !== req.params.id);
  if (config.servers.length === before) {
    return res.status(404).json({ error: 'Server not found' });
  }
  saveConfig(config);
  res.json({ ok: true });
});

// ---- Direct IPTV Sources (Xtream Codes & M3U Playlists) ----
app.get('/api/iptv-sources', (req, res) => {
  res.json({
    sources: (config.iptvSources || []).map(sanitizeIptvSource),
  });
});

app.post('/api/iptv-sources/test', async (req, res) => {
  try {
    const info = await iptv.testIptvSource(req.body || {});
    res.json(info);
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/iptv-sources', async (req, res) => {
  try {
    const body = req.body || {};
    const info = await iptv.testIptvSource(body);
    const entry = {
      id: 'iptv-' + crypto.randomBytes(6).toString('hex'),
      name: String(body.name || info.name || 'IPTV Source').trim(),
      type: body.type,
      enabled: true,
      m3uUrl: body.type === 'm3u' ? String(body.m3uUrl || '').trim() : '',
      epgUrl: String(body.epgUrl || '').trim(),
      serverUrl: body.type === 'xtream' ? String(body.serverUrl || '').trim().replace(/\/+$/, '') : '',
      username: body.type === 'xtream' ? String(body.username || '').trim() : '',
      password: body.type === 'xtream' ? String(body.password || '').trim() : '',
      streamFormat: body.streamFormat === 'm3u8' ? 'm3u8' : 'ts',
      createdAt: new Date().toISOString(),
    };
    config.iptvSources.push(entry);
    saveConfig(config);
    iptv.clearCache();
    res.status(201).json({ source: sanitizeIptvSource(entry), channelCount: info.channelCount });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/iptv-sources/:id', (req, res) => {
  const src = (config.iptvSources || []).find((s) => s.id === req.params.id);
  if (!src) return res.status(404).json({ error: 'IPTV source not found' });
  if (typeof req.body.name === 'string' && req.body.name.trim()) src.name = req.body.name.trim();
  if (typeof req.body.enabled === 'boolean') src.enabled = req.body.enabled;
  if (req.body.streamFormat === 'ts' || req.body.streamFormat === 'm3u8') src.streamFormat = req.body.streamFormat;
  saveConfig(config);
  iptv.clearCache(src.id);
  res.json({ source: sanitizeIptvSource(src) });
});

app.delete('/api/iptv-sources/:id', (req, res) => {
  const before = (config.iptvSources || []).length;
  config.iptvSources = (config.iptvSources || []).filter((s) => s.id !== req.params.id);
  if (config.iptvSources.length === before) {
    return res.status(404).json({ error: 'IPTV source not found' });
  }
  saveConfig(config);
  iptv.clearCache(req.params.id);
  res.json({ ok: true });
});

app.post('/api/iptv-sources/refresh', (req, res) => {
  iptv.clearCache();
  res.json({ ok: true });
});

// ---- Live TV / IPTV (Jellyfin Live TV + M3U + Xtream Codes) ----
async function loadMergedLiveTv({ includeEpg = false, hours = 4, forceRefresh = false } = {}) {
  const [jfRes, iptvRes] = await Promise.all([
    includeEpg
      ? jellyfin.getLiveTvGuide(config.servers, config.deviceId, hours)
      : jellyfin.getLiveTvChannels(config.servers, config.deviceId),
    iptv.getAllIptvChannels(config.iptvSources, { includeEpg, hours, forceRefresh }),
  ]);

  const jfChannels = (jfRes.channels || []).map((c) => ({
    ...c,
    sourceType: 'jellyfin',
    group: c.group || 'Jellyfin Live TV',
  }));
  const channels = [...jfChannels, ...(iptvRes.channels || [])];
  const programsByChannel = {
    ...(jfRes.programsByChannel || {}),
    ...(iptvRes.programsByChannel || {}),
  };
  const errors = [...(jfRes.errors || []), ...(iptvRes.errors || [])];
  cachedChannels = channels;
  return { channels, programsByChannel, errors };
}

app.get('/api/livetv/channels', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === '1';
    const data = await loadMergedLiveTv({ includeEpg: false, forceRefresh });
    res.json({ channels: data.channels, errors: data.errors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/livetv/guide', async (req, res) => {
  try {
    const hours = Math.min(24, Math.max(1, Number(req.query.hours || 6)));
    const forceRefresh = req.query.refresh === '1';
    const data = await loadMergedLiveTv({ includeEpg: true, hours, forceRefresh });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Multi-Server VOD Libraries & Search ----
app.get('/api/continue-watching', async (req, res) => {
  try {
    const items = await jellyfin.getContinueWatching(config.servers, config.deviceId);
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/items', async (req, res) => {
  try {
    const data = await jellyfin.getItems(config.servers, config.deviceId, {
      type: req.query.type || 'Movie',
      serverId: req.query.serverId || 'all',
      search: req.query.search || '',
      limit: Math.min(120, Math.max(1, Number(req.query.limit || 60))),
      startIndex: Math.max(0, Number(req.query.startIndex || 0)),
      sortBy: req.query.sortBy || 'DateCreated',
      sortOrder: req.query.sortOrder || 'Descending',
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/items/:serverId/:itemId', async (req, res) => {
  const srv = config.servers.find((s) => s.id === req.params.serverId);
  if (!srv) return res.status(404).json({ error: 'Server not found' });
  try {
    const item = await jellyfin.getItemDetails(srv, req.params.itemId, config.deviceId);
    res.json({ item });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/shows/:serverId/:seriesId/seasons', async (req, res) => {
  const srv = config.servers.find((s) => s.id === req.params.serverId);
  if (!srv) return res.status(404).json({ error: 'Server not found' });
  try {
    const seasons = await jellyfin.getSeasons(srv, req.params.seriesId, config.deviceId);
    res.json({ seasons });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/shows/:serverId/:seriesId/episodes', async (req, res) => {
  const srv = config.servers.find((s) => s.id === req.params.serverId);
  if (!srv) return res.status(404).json({ error: 'Server not found' });
  try {
    const episodes = await jellyfin.getEpisodes(
      srv,
      req.params.seriesId,
      req.query.seasonId || null,
      config.deviceId
    );
    res.json({ episodes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- Authenticated Image Proxy (hides Jellyfin tokens from browser) ----
app.get('/api/image/:serverId/:itemId/:type', async (req, res) => {
  const srv = config.servers.find((s) => s.id === req.params.serverId);
  if (!srv) return res.status(404).end();

  const maxWidth = Math.min(1920, Math.max(60, Number(req.query.maxWidth || 400)));
  const imageUrl = `${srv.url}/Items/${encodeURIComponent(req.params.itemId)}/Images/${encodeURIComponent(req.params.type)}?maxWidth=${maxWidth}&quality=85`;

  try {
    const upstream = await fetch(imageUrl, {
      headers: {
        Authorization: jellyfin.buildAuthHeader(config.deviceId, srv.accessToken),
      },
    });
    if (!upstream.ok) return res.status(upstream.status).end();
    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch {
    res.status(502).end();
  }
});

// ---- Raspberry Pi Playback & Control API ----
async function startPlayback({ serverId, itemId, sourceType, isLiveTv = false, startPosition = 0, piId, title, subtitle, imageUrl, channelNumber }) {
  // Direct M3U / Xtream Codes IPTV playback
  if (sourceType === 'm3u' || sourceType === 'xtream' || String(serverId || '').startsWith('iptv-')) {
    const { streamUrl, channel } = await iptv.resolveIptvStreamUrl(config.iptvSources, serverId, itemId);
    const itemMeta = {
      id: channel.id,
      serverId: channel.serverId,
      serverName: channel.serverName,
      sourceType: channel.sourceType,
      title: title || channel.name,
      subtitle: subtitle || channel.group || channel.serverName,
      imageUrl: imageUrl || channel.imageUrl || null,
      isLiveTv: true,
      channelNumber: channelNumber || channel.number || null,
      durationSec: 0,
    };

    const targetPiId = hub.playOnPi(
      piId,
      {
        url: streamUrl,
        startPosition: 0,
        isLiveTv: true,
        externalSubtitles: [],
        media: itemMeta,
      },
      null // Direct IPTV does not report to Jellyfin
    );

    return { ok: true, piId: targetPiId, media: itemMeta };
  }

  const srv = config.servers.find((s) => s.id === serverId);
  if (!srv) throw new Error('Jellyfin server not found');

  let itemMeta = {
    id: itemId,
    serverId: srv.id,
    serverName: srv.name,
    title: title || 'Loading...',
    subtitle: subtitle || '',
    imageUrl: imageUrl || null,
    isLiveTv: Boolean(isLiveTv),
    channelNumber: channelNumber || null,
    durationSec: 0,
  };

  if (!isLiveTv && !title) {
    try {
      const details = await jellyfin.getItemDetails(srv, itemId, config.deviceId);
      itemMeta.title = details.seriesName
        ? `${details.seriesName} — ${details.name}`
        : details.name;
      itemMeta.subtitle = details.seasonName || (details.year ? String(details.year) : srv.name);
      itemMeta.imageUrl = details.imageUrl;
      itemMeta.durationSec = details.durationSec;
    } catch {
      // Proceed even if metadata fetch fails
    }
  }

  const startTicks = Math.max(0, Math.round(Number(startPosition || 0) * 10000000));
  const resolved = await jellyfin.resolvePlayback(srv, itemId, config.deviceId, {
    isLiveTv: Boolean(isLiveTv),
    startPositionTicks: startTicks,
  });

  if (resolved.runTimeTicks && !itemMeta.durationSec) {
    itemMeta.durationSec = Math.round(resolved.runTimeTicks / 10000000);
  }

  const targetPiId = hub.playOnPi(
    piId,
    {
      url: resolved.streamUrl,
      startPosition: isLiveTv ? 0 : Number(startPosition || 0),
      isLiveTv: Boolean(isLiveTv),
      externalSubtitles: resolved.externalSubtitles,
      media: itemMeta,
    },
    {
      serverId: srv.id,
      itemId,
      mediaSourceId: resolved.mediaSourceId,
      playSessionId: resolved.playSessionId,
      liveStreamId: resolved.liveStreamId,
      isLiveTv: Boolean(isLiveTv),
      position: Number(startPosition || 0),
    }
  );

  return { ok: true, piId: targetPiId, media: itemMeta };
}

async function zapChannel(piId, delta) {
  if (cachedChannels.length === 0) {
    await loadMergedLiveTv({ includeEpg: false });
  }
  if (cachedChannels.length === 0) return;

  const pi = hub.getTargetPi(piId);
  const currentId = pi?.state?.media?.id;
  let idx = cachedChannels.findIndex((c) => c.id === currentId);
  if (idx === -1) {
    idx = delta > 0 ? 0 : cachedChannels.length - 1;
  } else {
    idx = (idx + delta + cachedChannels.length) % cachedChannels.length;
  }

  const next = cachedChannels[idx];
  await startPlayback({
    serverId: next.serverId,
    itemId: next.id,
    sourceType: next.sourceType,
    isLiveTv: true,
    piId,
    title: next.name,
    subtitle: next.currentProgram?.name || next.group || next.serverName,
    imageUrl: next.imageUrl,
    channelNumber: next.number,
  });
}

app.get('/api/players', (req, res) => {
  res.json({ players: hub.getPlayersSummary() });
});

app.post('/api/play', async (req, res) => {
  try {
    const result = await startPlayback(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/control', async (req, res) => {
  const { command, piId, ...args } = req.body || {};
  if (!command) return res.status(400).json({ error: 'Missing command' });

  try {
    if (command === 'channel_up') {
      await zapChannel(piId, 1);
      return res.json({ ok: true });
    }
    if (command === 'channel_down') {
      await zapChannel(piId, -1);
      return res.json({ ok: true });
    }
    if (command === 'nav') {
      hub.broadcastNav(args.action, piId);
      return res.json({ ok: true });
    }
    const targetPiId = hub.sendCommand(piId, command, args);
    res.json({ ok: true, piId: targetPiId });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

const server = http.createServer(app);
const hub = new PiHub({
  server,
  getConfig: () => config,
  onChannelZap: zapChannel,
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`JellyPi TV server listening on http://0.0.0.0:${PORT}`);
  console.log(`  Remote Web UI : http://0.0.0.0:${PORT}/`);
  console.log(`  10-Foot TV UI : http://0.0.0.0:${PORT}/tv`);
  console.log(`  Pi Installer  : http://0.0.0.0:${PORT}/pi-setup.sh`);
});
