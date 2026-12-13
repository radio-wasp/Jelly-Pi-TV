const CLIENT_NAME = 'JellyPi TV';
const CLIENT_VERSION = '1.0.0';

function normalizeUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function buildAuthHeader(deviceId, token) {
  let header = `MediaBrowser Client="${CLIENT_NAME}", Device="Raspberry Pi HDMI", DeviceId="${deviceId}", Version="${CLIENT_VERSION}"`;
  if (token) {
    header += `, Token="${token}"`;
  }
  return header;
}

async function jfFetch(serverUrl, endpoint, { method = 'GET', token, deviceId, body, timeoutMs = 15000 } = {}) {
  const url = `${normalizeUrl(serverUrl)}${endpoint.startsWith('/') ? endpoint : '/' + endpoint}`;
  const headers = {
    Accept: 'application/json',
    Authorization: buildAuthHeader(deviceId || 'jellypi-server', token),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Jellyfin HTTP ${res.status} (${endpoint}): ${text.slice(0, 200)}`);
    }
    if (res.status === 204) return null;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      return await res.json();
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function detectLiveTv(serverUrl, token, deviceId) {
  try {
    const info = await jfFetch(serverUrl, '/LiveTv/Info', { token, deviceId, timeoutMs: 8000 });
    return Boolean(info && info.IsEnabled);
  } catch {
    return false;
  }
}

async function authenticateServer({ url, name, username, password, apiKey, userId, hasLiveTv }, deviceId) {
  const cleanUrl = normalizeUrl(url);
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
    throw new Error('Server URL must start with http:// or https://');
  }

  let resolvedToken = apiKey ? String(apiKey).trim() : '';
  let resolvedUserId = userId ? String(userId).trim() : '';
  let resolvedUsername = username ? String(username).trim() : '';
  let serverName = name ? String(name).trim() : '';
  let authType = 'apikey';

  if (username && password !== undefined && !resolvedToken) {
    authType = 'password';
    const authRes = await jfFetch(cleanUrl, '/Users/AuthenticateByName', {
      method: 'POST',
      deviceId,
      body: { Username: resolvedUsername, Pw: String(password) },
    });
    resolvedToken = authRes.AccessToken;
    resolvedUserId = authRes.User?.Id || '';
    resolvedUsername = authRes.User?.Name || resolvedUsername;
  } else if (resolvedToken) {
    // Validate API key and resolve a userId if not given
    const users = await jfFetch(cleanUrl, '/Users', { token: resolvedToken, deviceId });
    if (!Array.isArray(users) || users.length === 0) {
      throw new Error('API key valid, but no Jellyfin users were returned');
    }
    const matched = resolvedUserId
      ? users.find((u) => u.Id === resolvedUserId)
      : users.find((u) => u.Policy?.IsAdministrator) || users[0];
    if (!matched) {
      throw new Error(`User ID "${resolvedUserId}" not found on server`);
    }
    resolvedUserId = matched.Id;
    resolvedUsername = matched.Name || resolvedUsername;
  } else {
    throw new Error('Provide either Username + Password or an API Key');
  }

  if (!serverName) {
    try {
      const pubInfo = await jfFetch(cleanUrl, '/System/Info/Public', { deviceId, timeoutMs: 6000 });
      serverName = pubInfo?.ServerName || cleanUrl;
    } catch {
      serverName = cleanUrl;
    }
  }

  const detectedLiveTv = typeof hasLiveTv === 'boolean'
    ? hasLiveTv
    : await detectLiveTv(cleanUrl, resolvedToken, deviceId);

  return {
    name: serverName,
    url: cleanUrl,
    accessToken: resolvedToken,
    userId: resolvedUserId,
    username: resolvedUsername,
    hasLiveTv: detectedLiveTv,
    authType,
  };
}

function mapImageUrl(serverId, itemId, imageType = 'Primary', maxWidth = 400) {
  return `/api/image/${encodeURIComponent(serverId)}/${encodeURIComponent(itemId)}/${encodeURIComponent(imageType)}?maxWidth=${maxWidth}`;
}

function normalizeItem(server, item) {
  const hasPrimary = Boolean(item.ImageTags?.Primary);
  const hasBackdrop = Boolean(item.BackdropImageTags?.length);
  const seriesId = item.SeriesId || null;
  const thumbId = item.Type === 'Episode' && !hasPrimary && seriesId ? seriesId : item.Id;

  return {
    id: item.Id,
    serverId: server.id,
    serverName: server.name,
    name: item.Name,
    type: item.Type,
    overview: item.Overview || '',
    year: item.ProductionYear || null,
    rating: item.CommunityRating ? Number(item.CommunityRating.toFixed(1)) : null,
    officialRating: item.OfficialRating || null,
    runTimeTicks: item.RunTimeTicks || 0,
    durationSec: item.RunTimeTicks ? Math.round(item.RunTimeTicks / 10000000) : 0,
    playbackPositionTicks: item.UserData?.PlaybackPositionTicks || 0,
    positionSec: item.UserData?.PlaybackPositionTicks
      ? Math.round(item.UserData.PlaybackPositionTicks / 10000000)
      : 0,
    playedPercentage: item.UserData?.PlayedPercentage || 0,
    played: Boolean(item.UserData?.Played),
    seriesName: item.SeriesName || null,
    seriesId,
    seasonName: item.SeasonName || null,
    parentIndexNumber: item.ParentIndexNumber ?? null,
    indexNumber: item.IndexNumber ?? null,
    imageUrl: hasPrimary || seriesId ? mapImageUrl(server.id, thumbId, 'Primary', 420) : null,
    backdropUrl: hasBackdrop ? mapImageUrl(server.id, item.Id, 'Backdrop', 1280) : null,
  };
}

async function getLiveTvChannels(servers, deviceId) {
  const liveServers = servers.filter((s) => s.enabled !== false && s.hasLiveTv);
  const results = await Promise.allSettled(
    liveServers.map(async (server) => {
      const qs = new URLSearchParams({
        UserId: server.userId,
        EnableImages: 'true',
        AddCurrentProgram: 'true',
        SortBy: 'SortName',
        SortOrder: 'Ascending',
      });
      const data = await jfFetch(server.url, `/LiveTv/Channels?${qs.toString()}`, {
        token: server.accessToken,
        deviceId,
      });
      const items = Array.isArray(data?.Items) ? data.Items : [];
      return items.map((ch) => ({
        id: ch.Id,
        serverId: server.id,
        serverName: server.name,
        name: ch.Name,
        number: ch.ChannelNumber || ch.Number || '',
        channelType: ch.ChannelType || 'TV',
        imageUrl: ch.ImageTags?.Primary ? mapImageUrl(server.id, ch.Id, 'Primary', 240) : null,
        currentProgram: ch.CurrentProgram
          ? {
              id: ch.CurrentProgram.Id,
              name: ch.CurrentProgram.Name,
              episodeTitle: ch.CurrentProgram.EpisodeTitle || '',
              overview: ch.CurrentProgram.Overview || '',
              startDate: ch.CurrentProgram.StartDate,
              endDate: ch.CurrentProgram.EndDate,
            }
          : null,
      }));
    })
  );

  const channels = [];
  const errors = [];
  results.forEach((r, idx) => {
    if (r.status === 'fulfilled') {
      channels.push(...r.value);
    } else {
      errors.push({ server: liveServers[idx].name, error: r.reason?.message || 'Failed to load channels' });
    }
  });

  // Sort numerically by channel number when present, otherwise by name
  channels.sort((a, b) => {
    const na = parseFloat(a.number);
    const nb = parseFloat(b.number);
    if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb;
    return a.name.localeCompare(b.name);
  });

  return { channels, errors };
}

async function getLiveTvGuide(servers, deviceId, hours = 6) {
  const { channels, errors } = await getLiveTvChannels(servers, deviceId);
  if (channels.length === 0) return { channels: [], programsByChannel: {}, errors };

  const now = new Date();
  const minEndDate = now.toISOString();
  const maxStartDate = new Date(now.getTime() + hours * 3600 * 1000).toISOString();

  // Group channel IDs by server
  const byServer = new Map();
  for (const ch of channels) {
    if (!byServer.has(ch.serverId)) byServer.set(ch.serverId, []);
    byServer.get(ch.serverId).push(ch.id);
  }

  const programsByChannel = {};
  await Promise.allSettled(
    Array.from(byServer.entries()).map(async ([serverId, channelIds]) => {
      const server = servers.find((s) => s.id === serverId);
      if (!server) return;
      // Fetch in chunks of 80 channels to keep query strings reasonable
      for (let i = 0; i < channelIds.length; i += 80) {
        const chunk = channelIds.slice(i, i + 80);
        const body = {
          ChannelIds: chunk,
          UserId: server.userId,
          MinEndDate: minEndDate,
          MaxStartDate: maxStartDate,
          EnableImages: false,
          SortBy: ['StartDate'],
        };
        const res = await jfFetch(server.url, '/LiveTv/Programs', {
          method: 'POST',
          token: server.accessToken,
          deviceId,
          body,
        });
        for (const p of res?.Items || []) {
          const key = `${serverId}:${p.ChannelId}`;
          if (!programsByChannel[key]) programsByChannel[key] = [];
          programsByChannel[key].push({
            id: p.Id,
            name: p.Name,
            episodeTitle: p.EpisodeTitle || '',
            overview: p.Overview || '',
            startDate: p.StartDate,
            endDate: p.EndDate,
          });
        }
      }
    })
  );

  return { channels, programsByChannel, errors };
}

async function getContinueWatching(servers, deviceId, limit = 24) {
  const enabled = servers.filter((s) => s.enabled !== false);
  const results = await Promise.allSettled(
    enabled.map(async (server) => {
      const qs = new URLSearchParams({
        Limit: String(limit),
        Recursive: 'true',
        Fields: 'Overview,PrimaryImageAspectRatio',
        ImageTypeLimit: '1',
        EnableImageTypes: 'Primary,Backdrop,Thumb',
        MediaTypes: 'Video',
      });
      const data = await jfFetch(server.url, `/Users/${server.userId}/Items/Resume?${qs.toString()}`, {
        token: server.accessToken,
        deviceId,
      });
      return (data?.Items || []).map((item) => normalizeItem(server, item));
    })
  );

  const items = [];
  results.forEach((r) => {
    if (r.status === 'fulfilled') items.push(...r.value);
  });
  return items.slice(0, limit);
}

async function getItems(servers, deviceId, opts = {}) {
  const {
    type = 'Movie',
    serverId = 'all',
    search = '',
    limit = 60,
    startIndex = 0,
    sortBy = 'DateCreated',
    sortOrder = 'Descending',
  } = opts;

  const targetServers = servers.filter(
    (s) => s.enabled !== false && (serverId === 'all' || s.id === serverId)
  );

  const results = await Promise.allSettled(
    targetServers.map(async (server) => {
      const qs = new URLSearchParams({
        Recursive: 'true',
        IncludeItemTypes: type,
        Fields: 'Overview,PrimaryImageAspectRatio,DateCreated',
        ImageTypeLimit: '1',
        EnableImageTypes: 'Primary,Backdrop',
        Limit: String(limit),
        StartIndex: String(startIndex),
        SortBy: search ? 'SortName' : sortBy,
        SortOrder: search ? 'Ascending' : sortOrder,
      });
      if (search) qs.set('SearchTerm', search);

      const data = await jfFetch(server.url, `/Users/${server.userId}/Items?${qs.toString()}`, {
        token: server.accessToken,
        deviceId,
      });
      return (data?.Items || []).map((item) => normalizeItem(server, item));
    })
  );

  const items = [];
  const errors = [];
  results.forEach((r, idx) => {
    if (r.status === 'fulfilled') {
      items.push(...r.value);
    } else {
      errors.push({ server: targetServers[idx].name, error: r.reason?.message || 'Query failed' });
    }
  });

  if (search) {
    items.sort((a, b) => a.name.localeCompare(b.name));
  }

  return { items, errors };
}

async function getItemDetails(server, itemId, deviceId) {
  const item = await jfFetch(server.url, `/Users/${server.userId}/Items/${encodeURIComponent(itemId)}`, {
    token: server.accessToken,
    deviceId,
  });
  return normalizeItem(server, item);
}

async function getSeasons(server, seriesId, deviceId) {
  const qs = new URLSearchParams({
    UserId: server.userId,
    Fields: 'Overview',
  });
  const data = await jfFetch(server.url, `/Shows/${encodeURIComponent(seriesId)}/Seasons?${qs.toString()}`, {
    token: server.accessToken,
    deviceId,
  });
  return (data?.Items || []).map((item) => normalizeItem(server, item));
}

async function getEpisodes(server, seriesId, seasonId, deviceId) {
  const qs = new URLSearchParams({
    UserId: server.userId,
    Fields: 'Overview',
  });
  if (seasonId) qs.set('SeasonId', seasonId);
  const data = await jfFetch(server.url, `/Shows/${encodeURIComponent(seriesId)}/Episodes?${qs.toString()}`, {
    token: server.accessToken,
    deviceId,
  });
  return (data?.Items || []).map((item) => normalizeItem(server, item));
}

function mpvDeviceProfile() {
  return {
    Name: 'JellyPi mpv',
    MaxStreamingBitrate: 120000000,
    MaxStaticBitrate: 120000000,
    DirectPlayProfiles: [
      {
        Container: 'mkv,mp4,m4v,mov,ts,mpegts,m2ts,webm,avi,m3u8',
        Type: 'Video',
        VideoCodec: 'h264,hevc,h265,mpeg2video,mpeg4,vp8,vp9,av1',
        AudioCodec: 'aac,ac3,eac3,dts,mp3,flac,opus,vorbis,pcm,truehd',
      },
    ],
    TranscodingProfiles: [
      {
        Container: 'ts',
        Type: 'Video',
        VideoCodec: 'h264',
        AudioCodec: 'aac,ac3,mp3',
        Protocol: 'hls',
        Context: 'Streaming',
        SegmentLength: 4,
      },
    ],
    SubtitleProfiles: [
      { Format: 'srt', Method: 'Embed' },
      { Format: 'ass', Method: 'Embed' },
      { Format: 'ssa', Method: 'Embed' },
      { Format: 'vtt', Method: 'Embed' },
      { Format: 'pgssub', Method: 'Embed' },
      { Format: 'dvdsub', Method: 'Embed' },
      { Format: 'srt', Method: 'External' },
      { Format: 'vtt', Method: 'External' },
    ],
  };
}

async function resolvePlayback(server, itemId, deviceId, { isLiveTv = false, startPositionTicks = 0 } = {}) {
  const playbackInfo = await jfFetch(
    server.url,
    `/Items/${encodeURIComponent(itemId)}/PlaybackInfo?UserId=${encodeURIComponent(server.userId)}`,
    {
      method: 'POST',
      token: server.accessToken,
      deviceId,
      body: {
        UserId: server.userId,
        StartTimeTicks: startPositionTicks || 0,
        IsPlayback: true,
        AutoOpenLiveStream: true,
        EnableDirectPlay: true,
        EnableDirectStream: true,
        EnableTranscoding: true,
        AllowVideoStreamCopy: true,
        AllowAudioStreamCopy: true,
        DeviceProfile: mpvDeviceProfile(),
      },
    }
  );

  const source = playbackInfo?.MediaSources?.[0];
  if (!source) {
    throw new Error('Jellyfin returned no playable media sources for this item');
  }

  const playSessionId = playbackInfo.PlaySessionId || '';
  const mediaSourceId = source.Id || itemId;
  const liveStreamId = source.LiveStreamId || null;

  let streamUrl = '';
  const baseUrl = normalizeUrl(server.url);

  if (isLiveTv) {
    if (source.TranscodingUrl) {
      streamUrl = source.TranscodingUrl.startsWith('http')
        ? source.TranscodingUrl
        : `${baseUrl}${source.TranscodingUrl}`;
    } else if (source.DirectStreamUrl) {
      streamUrl = source.DirectStreamUrl.startsWith('http')
        ? source.DirectStreamUrl
        : `${baseUrl}${source.DirectStreamUrl}`;
    } else if (source.Path && /^https?:\/\//i.test(source.Path)) {
      streamUrl = source.Path;
    } else {
      const qs = new URLSearchParams({
        MediaSourceId: mediaSourceId,
        PlaySessionId: playSessionId,
        api_key: server.accessToken,
      });
      if (liveStreamId) qs.set('LiveStreamId', liveStreamId);
      streamUrl = `${baseUrl}/Videos/${encodeURIComponent(itemId)}/master.m3u8?${qs.toString()}`;
    }
  } else {
    if (source.SupportsDirectStream || source.SupportsDirectPlay) {
      const qs = new URLSearchParams({
        Static: 'true',
        MediaSourceId: mediaSourceId,
        PlaySessionId: playSessionId,
        api_key: server.accessToken,
      });
      streamUrl = `${baseUrl}/Videos/${encodeURIComponent(itemId)}/stream?${qs.toString()}`;
    } else if (source.TranscodingUrl) {
      streamUrl = source.TranscodingUrl.startsWith('http')
        ? source.TranscodingUrl
        : `${baseUrl}${source.TranscodingUrl}`;
    } else {
      const qs = new URLSearchParams({
        MediaSourceId: mediaSourceId,
        PlaySessionId: playSessionId,
        api_key: server.accessToken,
      });
      streamUrl = `${baseUrl}/Videos/${encodeURIComponent(itemId)}/master.m3u8?${qs.toString()}`;
    }
  }

  // Ensure Jellyfin URLs include api_key if they point to the Jellyfin server
  if (streamUrl.startsWith(baseUrl) && !streamUrl.includes('api_key=')) {
    streamUrl += (streamUrl.includes('?') ? '&' : '?') + `api_key=${encodeURIComponent(server.accessToken)}`;
  }

  // External subtitles (if any)
  const externalSubtitles = (source.MediaStreams || [])
    .filter((s) => s.Type === 'Subtitle' && s.IsExternal && s.DeliveryUrl)
    .map((s) => ({
      index: s.Index,
      title: s.DisplayTitle || s.Language || `Subtitle ${s.Index}`,
      url: s.DeliveryUrl.startsWith('http') ? s.DeliveryUrl : `${baseUrl}${s.DeliveryUrl}`,
    }));

  return {
    streamUrl,
    playSessionId,
    mediaSourceId,
    liveStreamId,
    externalSubtitles,
    runTimeTicks: source.RunTimeTicks || 0,
  };
}

async function reportPlaybackStart(server, session, deviceId) {
  if (!server || !session?.itemId) return;
  try {
    await jfFetch(server.url, '/Sessions/Playing', {
      method: 'POST',
      token: server.accessToken,
      deviceId,
      body: {
        ItemId: session.itemId,
        MediaSourceId: session.mediaSourceId,
        PlaySessionId: session.playSessionId,
        LiveStreamId: session.liveStreamId || undefined,
        PositionTicks: Math.round((session.position || 0) * 10000000),
        IsPaused: false,
        CanSeek: !session.isLiveTv,
        PlayMethod: 'DirectStream',
      },
    });
  } catch (err) {
    console.warn('reportPlaybackStart warning:', err.message);
  }
}

async function reportPlaybackProgress(server, session, state, deviceId) {
  if (!server || !session?.itemId) return;
  try {
    await jfFetch(server.url, '/Sessions/Playing/Progress', {
      method: 'POST',
      token: server.accessToken,
      deviceId,
      body: {
        ItemId: session.itemId,
        MediaSourceId: session.mediaSourceId,
        PlaySessionId: session.playSessionId,
        LiveStreamId: session.liveStreamId || undefined,
        PositionTicks: Math.round((state.position || 0) * 10000000),
        IsPaused: Boolean(state.paused),
        IsMuted: Boolean(state.muted),
        VolumeLevel: Math.round(state.volume ?? 100),
        CanSeek: !session.isLiveTv,
        PlayMethod: 'DirectStream',
      },
    });
  } catch {
    // Non-fatal
  }
}

async function reportPlaybackStopped(server, session, positionSec, deviceId) {
  if (!server || !session?.itemId) return;
  try {
    await jfFetch(server.url, '/Sessions/Playing/Stopped', {
      method: 'POST',
      token: server.accessToken,
      deviceId,
      body: {
        ItemId: session.itemId,
        MediaSourceId: session.mediaSourceId,
        PlaySessionId: session.playSessionId,
        LiveStreamId: session.liveStreamId || undefined,
        PositionTicks: Math.round((positionSec || 0) * 10000000),
      },
    });
    if (session.liveStreamId) {
      await jfFetch(
        server.url,
        `/LiveStreams/Close?LiveStreamId=${encodeURIComponent(session.liveStreamId)}`,
        {
          method: 'POST',
          token: server.accessToken,
          deviceId,
        }
      );
    }
  } catch (err) {
    console.warn('reportPlaybackStopped warning:', err.message);
  }
}

module.exports = {
  normalizeUrl,
  buildAuthHeader,
  jfFetch,
  authenticateServer,
  detectLiveTv,
  getLiveTvChannels,
  getLiveTvGuide,
  getContinueWatching,
  getItems,
  getItemDetails,
  getSeasons,
  getEpisodes,
  resolvePlayback,
  reportPlaybackStart,
  reportPlaybackProgress,
  reportPlaybackStopped,
};
