const state = {
  servers: [],
  iptvSources: [],
  players: [],
  selectedPiId: '',
  serverFilter: 'all',
  channelGroup: 'all',
  channels: [],
  programsByChannel: {},
  activeTab: 'livetv',
  seeking: false,
  authMode: 'password',
  iptvType: 'xtream',
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---- WebSocket live sync ----
function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'register', role: 'remote' }));
  });
  ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'state') {
        state.players = msg.players || [];
        renderPiStatus();
        renderPlayerBar();
        syncVideoModal();
      }
    } catch {}
  });
  ws.addEventListener('close', () => setTimeout(connectWs, 2500));
}

function getActivePi() {
  if (!state.players.length) return null;
  return state.players.find((p) => p.id === state.selectedPiId) || state.players[0];
}

function renderPiStatus() {
  const sel = $('#piSelect');
  const dot = $('#piDot');
  const list = $('#piDevicesList');

  if (!state.players.length) {
    dot.className = 'dot offline';
    sel.innerHTML = '<option value="">No Pi Connected</option>';
    list.innerHTML = '<span class="muted">No Raspberry Pi connected yet. Run the installer above on your Pi.</span>';
    return;
  }

  dot.className = 'dot online';
  if (!state.selectedPiId || !state.players.some((p) => p.id === state.selectedPiId)) {
    state.selectedPiId = state.players[0].id;
  }

  sel.innerHTML = state.players
    .map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === state.selectedPiId ? 'selected' : ''}>${escapeHtml(p.name)}</option>`)
    .join('');

  list.innerHTML = state.players
    .map((p) => `<div class="server-item"><div><strong>${escapeHtml(p.name)}</strong><div class="muted">${escapeHtml(p.id)} · ${escapeHtml(p.state?.status || 'idle')}</div></div><span class="badge badge-live">Online</span></div>`)
    .join('');
}

function renderPlayerBar() {
  const pi = getActivePi();
  const st = pi?.state;
  const media = st?.media;

  if (!pi || !media || st.status === 'idle') {
    $('#npTitle').textContent = pi ? `Ready on ${pi.name}` : 'No Raspberry Pi connected';
    $('#npSub').textContent = 'Select a Live TV channel, movie, or show to play on HDMI';
    $('#npThumb').classList.add('hidden');
    $('#btnPlayPause').textContent = 'Play';
    $('#timePos').textContent = '0:00';
    $('#timeDur').textContent = '0:00';
    $('#seekSlider').value = 0;
    $('#audioTrackSelect').classList.add('hidden');
    $('#subTrackSelect').classList.add('hidden');
    return;
  }

  $('#npTitle').textContent = media.channelNumber ? `${media.channelNumber} · ${media.title}` : media.title;
  $('#npSub').textContent = `${media.isLiveTv ? 'LIVE · ' : ''}${media.subtitle || media.serverName || ''}`;
  if (media.imageUrl) {
    $('#npThumb').src = media.imageUrl;
    $('#npThumb').classList.remove('hidden');
  } else {
    $('#npThumb').classList.add('hidden');
  }

  $('#btnPlayPause').textContent = st.paused ? 'Resume' : 'Pause';
  $('#btnMute').textContent = st.muted ? 'Muted' : `Vol ${st.volume ?? 100}%`;
  $('#volumeSlider').value = st.volume ?? 100;

  if (media.isLiveTv) {
    $('#timePos').textContent = 'LIVE';
    $('#timeDur').textContent = '';
    $('#seekSlider').disabled = true;
    $('#seekSlider').value = 100;
  } else {
    $('#seekSlider').disabled = false;
    const dur = st.duration || media.durationSec || 0;
    const pos = st.position || 0;
    $('#timePos').textContent = fmtTime(pos);
    $('#timeDur').textContent = fmtTime(dur);
    if (!state.seeking && dur > 0) {
      $('#seekSlider').max = Math.floor(dur);
      $('#seekSlider').value = Math.floor(pos);
    }
  }

  // Audio tracks
  const audioSel = $('#audioTrackSelect');
  if (st.audioTracks?.length > 1) {
    audioSel.classList.remove('hidden');
    audioSel.innerHTML = st.audioTracks
      .map((t) => `<option value="${t.id}" ${t.id === st.activeAudio ? 'selected' : ''}>Audio: ${escapeHtml(t.label)}</option>`)
      .join('');
  } else {
    audioSel.classList.add('hidden');
  }

  // Subtitles
  const subSel = $('#subTrackSelect');
  if (st.subtitleTracks?.length > 0) {
    subSel.classList.remove('hidden');
    subSel.innerHTML = `<option value="no">Sub: Off</option>` + st.subtitleTracks
      .map((t) => `<option value="${t.id}" ${t.id === st.activeSubtitle ? 'selected' : ''}>Sub: ${escapeHtml(t.label)}</option>`)
      .join('');
  } else {
    subSel.classList.add('hidden');
  }
}

// ---- Playback commands ----
async function playOnPi(payload) {
  try {
    await api('/api/play', {
      method: 'POST',
      body: JSON.stringify({ ...payload, piId: state.selectedPiId || undefined }),
    });
    toast(`Playing "${payload.title || 'media'}" on Raspberry Pi`);
  } catch (err) {
    toast(err.message);
  }
}

async function sendControl(command, extra = {}) {
  try {
    await api('/api/control', {
      method: 'POST',
      body: JSON.stringify({ command, piId: state.selectedPiId || undefined, ...extra }),
    });
  } catch (err) {
    toast(err.message);
  }
}

// ---- Servers & IPTV Sources ----
async function loadServers() {
  const [srvData, iptvData] = await Promise.all([
    api('/api/servers'),
    api('/api/iptv-sources'),
  ]);
  state.servers = srvData.servers || [];
  state.iptvSources = iptvData.sources || [];

  // Populate top-bar source filter (Jellyfin servers + IPTV sources)
  const filter = $('#serverFilter');
  const totalCount = state.servers.length + state.iptvSources.length;
  filter.innerHTML = `<option value="all">All Sources (${totalCount})</option>` +
    state.servers.map((s) => `<option value="${escapeHtml(s.id)}" ${s.id === state.serverFilter ? 'selected' : ''}>JF: ${escapeHtml(s.name)}</option>`).join('') +
    state.iptvSources.map((s) => `<option value="${escapeHtml(s.id)}" ${s.id === state.serverFilter ? 'selected' : ''}>IPTV: ${escapeHtml(s.name)}</option>`).join('');

  // Render Jellyfin server list in Setup tab
  const list = $('#serverList');
  if (!state.servers.length) {
    list.innerHTML = '<div class="empty">No Jellyfin servers configured yet. Add your first server below.</div>';
  } else {
    list.innerHTML = state.servers.map((s) => `
      <div class="server-item">
        <div>
          <strong>${escapeHtml(s.name)}</strong>
          ${s.hasLiveTv ? '<span class="badge badge-live">Live TV / IPTV</span>' : ''}
          <div class="muted">${escapeHtml(s.url)} · ${escapeHtml(s.username || 'API Key')}</div>
        </div>
        <div class="panel-controls">
          <button class="btn btn-secondary btn-sm" data-refresh-live="${escapeHtml(s.id)}">Check Live TV</button>
          <button class="btn btn-danger btn-sm" data-del-server="${escapeHtml(s.id)}">Remove</button>
        </div>
      </div>
    `).join('');
  }

  // Render direct IPTV sources list in Setup tab
  const iptvList = $('#iptvSourceList');
  if (!state.iptvSources.length) {
    iptvList.innerHTML = '<div class="empty">No Xtream Codes or M3U playlists added yet.</div>';
  } else {
    iptvList.innerHTML = state.iptvSources.map((s) => `
      <div class="server-item">
        <div>
          <strong>${escapeHtml(s.name)}</strong>
          <span class="badge badge-live">${escapeHtml(s.type.toUpperCase())}</span>
          <div class="muted">${escapeHtml(s.type === 'xtream' ? `${s.serverUrl} (${s.username} · .${s.streamFormat})` : s.m3uUrl)}</div>
        </div>
        <div class="panel-controls">
          <button class="btn btn-danger btn-sm" data-del-iptv="${escapeHtml(s.id)}">Remove</button>
        </div>
      </div>
    `).join('');
  }
}

async function loadSetupInfo() {
  const info = await api('/api/setup-info');
  $('#piInstallCmd').textContent = info.installCommand;
}

// ---- Live TV / IPTV ----
async function loadLiveTv(forceRefresh = false) {
  const grid = $('#channelList');
  if (!state.servers.length && !state.iptvSources.length) {
    grid.innerHTML = '<div class="empty">Add a Jellyfin server or an Xtream / M3U source in the <strong>Servers &amp; Pi</strong> tab to load Live TV / IPTV channels.</div>';
    return;
  }
  grid.innerHTML = '<div class="empty">Loading Live TV guide...</div>';
  try {
    const data = await api(`/api/livetv/guide?hours=4${forceRefresh ? '&refresh=1' : ''}`);
    state.channels = data.channels || [];
    state.programsByChannel = data.programsByChannel || {};
    populateChannelGroups();
    renderChannels();
  } catch (err) {
    grid.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

function populateChannelGroups() {
  const sel = $('#channelGroupFilter');
  const groups = Array.from(new Set(state.channels.map((c) => c.group || 'General'))).sort();
  if (state.channelGroup !== 'all' && !groups.includes(state.channelGroup)) {
    state.channelGroup = 'all';
  }
  sel.innerHTML = `<option value="all">All Categories (${state.channels.length})</option>` +
    groups.map((g) => `<option value="${escapeHtml(g)}" ${g === state.channelGroup ? 'selected' : ''}>${escapeHtml(g)}</option>`).join('');
}

function renderChannels() {
  const grid = $('#channelList');
  const q = ($('#channelSearch').value || '').trim().toLowerCase();
  const filtered = state.channels.filter((ch) => {
    if (state.serverFilter !== 'all' && ch.serverId !== state.serverFilter) return false;
    if (state.channelGroup !== 'all' && (ch.group || 'General') !== state.channelGroup) return false;
    if (!q) return true;
    return (
      ch.name.toLowerCase().includes(q) ||
      String(ch.number).toLowerCase().includes(q) ||
      (ch.group || '').toLowerCase().includes(q) ||
      (ch.currentProgram?.name || '').toLowerCase().includes(q)
    );
  });

  if (!filtered.length) {
    grid.innerHTML = '<div class="empty">No Live TV channels match the current filter.</div>';
    return;
  }

  // Cap DOM render to 400 at once for huge Xtream lists; prompt user to filter
  const slice = filtered.slice(0, 400);
  const moreNote = filtered.length > 400
    ? `<div class="empty">Showing first 400 of ${filtered.length} channels — use Category or Search to narrow down.</div>`
    : '';

  grid.innerHTML = slice.map((ch) => {
    const progs = state.programsByChannel[`${ch.serverId}:${ch.id}`] || [];
    const nowProg = ch.currentProgram || progs[0];
    const nextProg = progs.length > 1 ? progs[1] : null;
    const logo = ch.imageUrl
      ? `<img class="channel-logo" src="${escapeHtml(ch.imageUrl)}" loading="lazy" alt="" />`
      : `<div class="channel-logo placeholder">${escapeHtml(ch.number || 'TV')}</div>`;

    return `
      <div class="channel-card" data-play-ch="${escapeHtml(ch.id)}" data-srv="${escapeHtml(ch.serverId)}">
        ${logo}
        <div class="channel-meta">
          <div class="channel-top">
            ${ch.number ? `<span class="ch-num">${escapeHtml(ch.number)}</span>` : ''}
            <span class="ch-name">${escapeHtml(ch.name)}</span>
          </div>
          <div class="ch-prog">${escapeHtml(nowProg?.name || ch.group || 'Live Broadcast')}</div>
          <div class="ch-next">${nextProg ? 'Next: ' + escapeHtml(nextProg.name) : escapeHtml(ch.serverName)}</div>
        </div>
      </div>
    `;
  }).join('') + moreNote;
}

// ---- Media Grids (Continue, Movies, Shows, Search) ----
function renderMediaGrid(containerEl, items, emptyMsg) {
  if (!items.length) {
    containerEl.innerHTML = `<div class="empty">${emptyMsg}</div>`;
    return;
  }
  containerEl.innerHTML = items.map((item) => {
    const sub = item.seriesName
      ? `${item.seriesName} · S${item.parentIndexNumber ?? '?'}E${item.indexNumber ?? '?'}`
      : [item.year, item.rating ? `★ ${item.rating}` : null].filter(Boolean).join(' · ');
    const pct = Math.min(100, Math.round(item.playedPercentage || 0));
    return `
      <div class="media-card" data-item-id="${escapeHtml(item.id)}" data-srv="${escapeHtml(item.serverId)}" data-type="${escapeHtml(item.type)}" data-pos="${item.positionSec || 0}" data-title="${escapeHtml(item.seriesName ? item.seriesName + ' — ' + item.name : item.name)}" data-sub="${escapeHtml(sub || item.serverName)}" data-img="${escapeHtml(item.imageUrl || '')}">
        <div class="poster-wrap">
          ${item.imageUrl ? `<img src="${escapeHtml(item.imageUrl)}" loading="lazy" alt="" />` : `<div class="poster-fallback">${escapeHtml(item.name)}</div>`}
          <span class="server-badge">${escapeHtml(item.serverName)}</span>
          ${pct > 0 ? `<div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>` : ''}
        </div>
        <div class="media-body">
          <div class="media-title">${escapeHtml(item.name)}</div>
          <div class="media-sub">${escapeHtml(sub || item.type)}</div>
        </div>
      </div>
    `;
  }).join('');
}

async function loadContinue() {
  const el = $('#continueGrid');
  el.innerHTML = '<div class="empty">Loading...</div>';
  try {
    const data = await api('/api/continue-watching');
    renderMediaGrid(el, data.items || [], 'Nothing in Continue Watching right now.');
  } catch (err) {
    el.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

async function loadMovies() {
  const el = $('#moviesGrid');
  el.innerHTML = '<div class="empty">Loading movies...</div>';
  const [sortBy, sortOrder] = $('#movieSort').value.split(':');
  try {
    const data = await api(`/api/items?type=Movie&serverId=${encodeURIComponent(state.serverFilter)}&sortBy=${sortBy}&sortOrder=${sortOrder}`);
    renderMediaGrid(el, data.items || [], 'No movies found.');
  } catch (err) {
    el.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

async function loadShows() {
  const el = $('#showsGrid');
  el.innerHTML = '<div class="empty">Loading TV shows...</div>';
  const [sortBy, sortOrder] = $('#showSort').value.split(':');
  try {
    const data = await api(`/api/items?type=Series&serverId=${encodeURIComponent(state.serverFilter)}&sortBy=${sortBy}&sortOrder=${sortOrder}`);
    renderMediaGrid(el, data.items || [], 'No TV shows found.');
  } catch (err) {
    el.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

async function openShowModal(serverId, seriesId, title) {
  $('#showModalTitle').textContent = title;
  $('#showModalServer').textContent = '';
  $('#seasonTabs').innerHTML = '';
  $('#episodeList').innerHTML = '<div class="empty">Loading seasons...</div>';
  $('#showModal').classList.remove('hidden');

  try {
    const { seasons } = await api(`/api/shows/${encodeURIComponent(serverId)}/${encodeURIComponent(seriesId)}/seasons`);
    if (!seasons.length) {
      $('#episodeList').innerHTML = '<div class="empty">No seasons found.</div>';
      return;
    }
    $('#showModalServer').textContent = seasons[0].serverName;
    $('#seasonTabs').innerHTML = seasons
      .map((s, i) => `<button class="chip ${i === 0 ? 'active' : ''}" data-season-id="${escapeHtml(s.id)}">${escapeHtml(s.name)}</button>`)
      .join('');

    const loadSeasonEps = async (seasonId) => {
      $('#episodeList').innerHTML = '<div class="empty">Loading episodes...</div>';
      const { episodes } = await api(`/api/shows/${encodeURIComponent(serverId)}/${encodeURIComponent(seriesId)}/episodes?seasonId=${encodeURIComponent(seasonId)}`);
      $('#episodeList').innerHTML = episodes.map((ep) => `
        <div class="episode-row" data-ep-id="${escapeHtml(ep.id)}" data-srv="${escapeHtml(serverId)}" data-pos="${ep.positionSec || 0}" data-title="${escapeHtml(title + ' — ' + ep.name)}" data-sub="S${ep.parentIndexNumber ?? '?'}E${ep.indexNumber ?? '?'}" data-img="${escapeHtml(ep.imageUrl || '')}">
          <div>
            <strong>E${ep.indexNumber ?? '?'}. ${escapeHtml(ep.name)}</strong>
            <div class="muted">${ep.positionSec > 10 ? `Resume at ${fmtTime(ep.positionSec)}` : fmtTime(ep.durationSec)}</div>
          </div>
          <button class="btn btn-primary btn-sm">Play on Pi</button>
        </div>
      `).join('');
    };

    $('#seasonTabs').onclick = (e) => {
      const btn = e.target.closest('[data-season-id]');
      if (!btn) return;
      $$('#seasonTabs .chip').forEach((c) => c.classList.remove('active'));
      btn.classList.add('active');
      loadSeasonEps(btn.dataset.seasonId);
    };

    loadSeasonEps(seasons[0].id);
  } catch (err) {
    $('#episodeList').innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
}

function switchTab(tabName) {
  state.activeTab = tabName;
  $$('#mainTabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tabName));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tabName}`));

  if (tabName === 'livetv') loadLiveTv();
  if (tabName === 'continue') loadContinue();
  if (tabName === 'movies') loadMovies();
  if (tabName === 'shows') loadShows();
  if (tabName === 'setup') { loadServers(); loadSetupInfo(); }
}

// ---- Event Wiring ----
$('#mainTabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (btn) switchTab(btn.dataset.tab);
});

$('#piSelect').addEventListener('change', (e) => {
  state.selectedPiId = e.target.value;
  renderPlayerBar();
});

$('#serverFilter').addEventListener('change', (e) => {
  state.serverFilter = e.target.value;
  if (state.activeTab === 'livetv') renderChannels();
  if (state.activeTab === 'movies') loadMovies();
  if (state.activeTab === 'shows') loadShows();
});

$('#channelGroupFilter').addEventListener('change', (e) => {
  state.channelGroup = e.target.value;
  renderChannels();
});
$('#channelSearch').addEventListener('input', renderChannels);
$('#refreshChannelsBtn').addEventListener('click', () => loadLiveTv(true));
$('#refreshContinueBtn').addEventListener('click', loadContinue);
$('#movieSort').addEventListener('change', loadMovies);
$('#showSort').addEventListener('change', loadShows);

$('#channelList').addEventListener('click', (e) => {
  const card = e.target.closest('[data-play-ch]');
  if (!card) return;
  const ch = state.channels.find((c) => c.id === card.dataset.playCh && c.serverId === card.dataset.srv);
  if (!ch) return;
  playOnPi({
    serverId: ch.serverId,
    itemId: ch.id,
    sourceType: ch.sourceType,
    isLiveTv: true,
    title: ch.name,
    subtitle: ch.currentProgram?.name || ch.group || ch.serverName,
    imageUrl: ch.imageUrl,
    channelNumber: ch.number,
  });
});

document.addEventListener('click', (e) => {
  const card = e.target.closest('.media-card');
  if (card) {
    if (card.dataset.type === 'Series') {
      openShowModal(card.dataset.srv, card.dataset.itemId, card.dataset.title);
    } else {
      playOnPi({
        serverId: card.dataset.srv,
        itemId: card.dataset.itemId,
        isLiveTv: false,
        startPosition: Number(card.dataset.pos || 0),
        title: card.dataset.title,
        subtitle: card.dataset.sub,
        imageUrl: card.dataset.img,
      });
    }
    return;
  }

  const ep = e.target.closest('.episode-row');
  if (ep) {
    $('#showModal').classList.add('hidden');
    playOnPi({
      serverId: ep.dataset.srv,
      itemId: ep.dataset.epId,
      isLiveTv: false,
      startPosition: Number(ep.dataset.pos || 0),
      title: ep.dataset.title,
      subtitle: ep.dataset.sub,
      imageUrl: ep.dataset.img,
    });
    return;
  }

  const closeTarget = e.target.closest('[data-close]');
  if (closeTarget) {
    $('#' + closeTarget.dataset.close).classList.add('hidden');
    return;
  }

  const navBtn = e.target.closest('[data-nav]');
  if (navBtn) {
    sendControl('nav', { action: navBtn.dataset.nav });
    return;
  }

  const cecBtn = e.target.closest('[data-cec]');
  if (cecBtn) {
    sendControl('cec_power', { mode: cecBtn.dataset.cec });
    toast(`Sent HDMI-CEC TV ${cecBtn.dataset.cec}`);
    return;
  }

  const presetBtn = e.target.closest('[data-video-preset]');
  if (presetBtn) {
    applyVideoPreset(presetBtn.dataset.videoPreset);
    return;
  }

  const delSrv = e.target.closest('[data-del-server]');
  if (delSrv) {
    api(`/api/servers/${encodeURIComponent(delSrv.dataset.delServer)}`, { method: 'DELETE' })
      .then(() => { toast('Server removed'); loadServers(); })
      .catch((err) => toast(err.message));
    return;
  }

  const delIptv = e.target.closest('[data-del-iptv]');
  if (delIptv) {
    api(`/api/iptv-sources/${encodeURIComponent(delIptv.dataset.delIptv)}`, { method: 'DELETE' })
      .then(() => { toast('IPTV source removed'); loadServers(); })
      .catch((err) => toast(err.message));
    return;
  }

  const refLive = e.target.closest('[data-refresh-live]');
  if (refLive) {
    api(`/api/servers/${encodeURIComponent(refLive.dataset.refreshLive)}/refresh-livetv`, { method: 'POST' })
      .then((res) => {
        toast(res.server.hasLiveTv ? 'Live TV detected!' : 'No Live TV tuner on this server');
        loadServers();
      })
      .catch((err) => toast(err.message));
  }
});

// Search
$('#searchForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('#globalSearchInput').value.trim();
  if (!q) return;
  const el = $('#searchResults');
  el.innerHTML = '<div class="empty">Searching all Jellyfin servers...</div>';
  try {
    const data = await api(`/api/items?type=Movie,Series,Episode&serverId=${encodeURIComponent(state.serverFilter)}&search=${encodeURIComponent(q)}`);
    renderMediaGrid(el, data.items || [], `No results for "${escapeHtml(q)}".`);
  } catch (err) {
    el.innerHTML = `<div class="empty">${escapeHtml(err.message)}</div>`;
  }
});

// Add server auth toggle & submit
$$('.auth-toggle .chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.authMode = btn.dataset.auth;
    $$('.auth-toggle .chip').forEach((c) => c.classList.toggle('active', c === btn));
    $('#authPasswordFields').classList.toggle('hidden', state.authMode !== 'password');
    $('#authApiKeyFields').classList.toggle('hidden', state.authMode !== 'apikey');
  });
});

function collectServerPayload() {
  const payload = {
    url: $('#srvUrl').value.trim(),
    name: $('#srvName').value.trim(),
  };
  if (state.authMode === 'password') {
    payload.username = $('#srvUser').value.trim();
    payload.password = $('#srvPass').value;
  } else {
    payload.apiKey = $('#srvApiKey').value.trim();
    payload.userId = $('#srvUserId').value.trim();
  }
  return payload;
}

$('#testServerBtn').addEventListener('click', async () => {
  const msg = $('#serverFormMsg');
  msg.className = 'form-msg';
  msg.textContent = 'Testing connection...';
  try {
    const res = await api('/api/servers/test', {
      method: 'POST',
      body: JSON.stringify(collectServerPayload()),
    });
    msg.className = 'form-msg ok';
    msg.textContent = `Connected to "${res.name}" as ${res.username}${res.hasLiveTv ? ' (Live TV / IPTV detected!)' : ''}`;
  } catch (err) {
    msg.className = 'form-msg err';
    msg.textContent = err.message;
  }
});

$('#addServerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#serverFormMsg');
  msg.className = 'form-msg';
  msg.textContent = 'Saving server...';
  try {
    const res = await api('/api/servers', {
      method: 'POST',
      body: JSON.stringify(collectServerPayload()),
    });
    msg.className = 'form-msg ok';
    msg.textContent = `Added "${res.server.name}"!`;
    $('#addServerForm').reset();
    await loadServers();
  } catch (err) {
    msg.className = 'form-msg err';
    msg.textContent = err.message;
  }
});

$('#copyInstallBtn').addEventListener('click', () => {
  navigator.clipboard?.writeText($('#piInstallCmd').textContent);
  toast('Copied Pi install command!');
});

// Transport controls
$('#btnPlayPause').addEventListener('click', () => sendControl('toggle_pause'));
$('#btnStop').addEventListener('click', () => sendControl('stop'));
$('#btnRew').addEventListener('click', () => sendControl('seek_relative', { delta: -15 }));
$('#btnFwd').addEventListener('click', () => sendControl('seek_relative', { delta: 15 }));
$('#btnChUp').addEventListener('click', () => sendControl('channel_up'));
$('#btnChDown').addEventListener('click', () => sendControl('channel_down'));
$('#btnMute').addEventListener('click', () => sendControl('toggle_mute'));
$('#openDpadBtn').addEventListener('click', () => $('#dpadModal').classList.remove('hidden'));

// ---- Video Aspect, Zoom, Stretch & Squeeze Controls ----
function syncVideoModal() {
  const pi = getActivePi();
  const v = pi?.state?.video;
  if (!v) return;

  $('#vcAspect').value = v.aspect ?? '-1';
  $('#valAspect').textContent = v.aspect === '-1' ? 'Auto' : v.aspect;

  const bw = Boolean(v.bw);
  $('#vcColor').classList.toggle('active', !bw);
  $('#vcBw').classList.toggle('active', bw);
  $('#valBw').textContent = bw ? 'Black & White' : 'Color';

  const keep = v.keepaspect !== false;
  $('#vcKeepYes').classList.toggle('active', keep);
  $('#vcKeepNo').classList.toggle('active', !keep);
  $('#valKeepAspect').textContent = keep ? 'Preserve Aspect' : 'Stretch to Edges';

  const zoom = Number(v.zoom || 0);
  $('#vcZoom').value = zoom;
  $('#valZoom').textContent = (zoom >= 0 ? '+' : '') + zoom.toFixed(2);

  const panscan = Number(v.panscan || 0);
  $('#vcPanscan').value = panscan;
  $('#valPanscan').textContent = `${Math.round(panscan * 100)}%`;

  const sx = Number(v.scaleX ?? 1);
  $('#vcScaleX').value = sx;
  $('#valScaleX').textContent = `${sx.toFixed(2)}×`;

  const sy = Number(v.scaleY ?? 1);
  $('#vcScaleY').value = sy;
  $('#valScaleY').textContent = `${sy.toFixed(2)}×`;

  const delay = Number(v.audioDelay ?? 0);
  $('#vcAudioDelay').value = delay;
  const delayMs = Math.round(delay * 1000);
  $('#valAudioDelay').textContent = `${delayMs > 0 ? '+' : ''}${delayMs} ms`;
}

function sendVideoUpdate(params) {
  sendControl('set_video', params);
}

function applyVideoPreset(preset) {
  if (preset === 'reset') {
    sendVideoUpdate({ reset: true });
    toast('Video reset to Auto');
  } else if (preset === 'crop') {
    sendVideoUpdate({ aspect: '-1', keepaspect: true, panscan: 1.0, zoom: 0, scaleX: 1, scaleY: 1 });
    toast('Video: Crop to Fill (Pan-Scan)');
  } else if (preset === 'stretch') {
    sendVideoUpdate({ aspect: '-1', keepaspect: false, panscan: 0, zoom: 0, scaleX: 1, scaleY: 1 });
    toast('Video: Stretch to Fit');
  } else if (preset === '4:3') {
    sendVideoUpdate({ aspect: '4:3', keepaspect: true, panscan: 0, zoom: 0, scaleX: 1, scaleY: 1 });
    toast('Video: Forced 4:3');
  } else if (preset === '16:9') {
    sendVideoUpdate({ aspect: '16:9', keepaspect: true, panscan: 0, zoom: 0, scaleX: 1, scaleY: 1 });
    toast('Video: Forced 16:9');
  }
}

function openVideoModal() {
  syncVideoModal();
  $('#videoModal').classList.remove('hidden');
}

$('#openVideoBtnTop').addEventListener('click', openVideoModal);
$('#openVideoBtnBar').addEventListener('click', openVideoModal);

$('#vcAspect').addEventListener('change', (e) => {
  $('#valAspect').textContent = e.target.value === '-1' ? 'Auto' : e.target.value;
  sendVideoUpdate({ aspect: e.target.value });
});

$('#vcColor').addEventListener('click', () => sendVideoUpdate({ bw: false }));
$('#vcBw').addEventListener('click', () => sendVideoUpdate({ bw: true }));

$('#vcKeepYes').addEventListener('click', () => sendVideoUpdate({ keepaspect: true }));
$('#vcKeepNo').addEventListener('click', () => sendVideoUpdate({ keepaspect: false }));

$('#vcZoom').addEventListener('input', (e) => {
  const z = Number(e.target.value);
  $('#valZoom').textContent = (z >= 0 ? '+' : '') + z.toFixed(2);
  sendVideoUpdate({ zoom: z });
});
$('#vcZoomOut').addEventListener('click', () => {
  const next = Math.max(-0.5, Number($('#vcZoom').value) - 0.1);
  $('#vcZoom').value = next.toFixed(2);
  $('#valZoom').textContent = (next >= 0 ? '+' : '') + next.toFixed(2);
  sendVideoUpdate({ zoom: Number(next.toFixed(2)) });
});
$('#vcZoomIn').addEventListener('click', () => {
  const next = Math.min(1.0, Number($('#vcZoom').value) + 0.1);
  $('#vcZoom').value = next.toFixed(2);
  $('#valZoom').textContent = (next >= 0 ? '+' : '') + next.toFixed(2);
  sendVideoUpdate({ zoom: Number(next.toFixed(2)) });
});

$('#vcPanscan').addEventListener('input', (e) => {
  const p = Number(e.target.value);
  $('#valPanscan').textContent = `${Math.round(p * 100)}%`;
  sendVideoUpdate({ panscan: p });
});

$('#vcScaleX').addEventListener('input', (e) => {
  const sx = Number(e.target.value);
  $('#valScaleX').textContent = `${sx.toFixed(2)}×`;
  sendVideoUpdate({ scaleX: sx });
});

$('#vcScaleY').addEventListener('input', (e) => {
  const sy = Number(e.target.value);
  $('#valScaleY').textContent = `${sy.toFixed(2)}×`;
  sendVideoUpdate({ scaleY: sy });
});

function setAudioDelay(sec) {
  const clamped = Math.max(-1.5, Math.min(1.5, Number(sec)));
  const rounded = Number(clamped.toFixed(2));
  $('#vcAudioDelay').value = rounded;
  const ms = Math.round(rounded * 1000);
  $('#valAudioDelay').textContent = `${ms > 0 ? '+' : ''}${ms} ms`;
  sendVideoUpdate({ audioDelay: rounded });
}

$('#vcAudioDelay').addEventListener('input', (e) => setAudioDelay(e.target.value));
$('#vcDelayMinus').addEventListener('click', () => setAudioDelay(Number($('#vcAudioDelay').value) - 0.05));
$('#vcDelayPlus').addEventListener('click', () => setAudioDelay(Number($('#vcAudioDelay').value) + 0.05));
$('#vcDelayZero').addEventListener('click', () => setAudioDelay(0));

$('#seekSlider').addEventListener('input', () => { state.seeking = true; });
$('#seekSlider').addEventListener('change', (e) => {
  state.seeking = false;
  sendControl('seek', { position: Number(e.target.value) });
});

$('#volumeSlider').addEventListener('change', (e) => {
  sendControl('set_volume', { volume: Number(e.target.value) });
});

$('#audioTrackSelect').addEventListener('change', (e) => {
  sendControl('set_audio_track', { trackId: Number(e.target.value) });
});

$('#subTrackSelect').addEventListener('change', (e) => {
  const val = e.target.value;
  sendControl('set_subtitle_track', { trackId: val === 'no' ? 'no' : Number(val) });
});

// Direct IPTV Source (Xtream / M3U) form
$$('#iptvTypeToggle .chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.iptvType = btn.dataset.iptvType;
    $$('#iptvTypeToggle .chip').forEach((c) => c.classList.toggle('active', c === btn));
    $('#iptvXtreamFields').classList.toggle('hidden', state.iptvType !== 'xtream');
    $('#iptvM3uFields').classList.toggle('hidden', state.iptvType !== 'm3u');
  });
});

function collectIptvPayload() {
  const payload = {
    type: state.iptvType,
    name: $('#iptvName').value.trim(),
  };
  if (state.iptvType === 'xtream') {
    payload.serverUrl = $('#xtreamUrl').value.trim();
    payload.username = $('#xtreamUser').value.trim();
    payload.password = $('#xtreamPass').value.trim();
    payload.streamFormat = $('#xtreamFormat').value;
  } else {
    payload.m3uUrl = $('#m3uUrl').value.trim();
    payload.epgUrl = $('#m3uEpgUrl').value.trim();
  }
  return payload;
}

$('#testIptvBtn').addEventListener('click', async () => {
  const msg = $('#iptvFormMsg');
  msg.className = 'form-msg';
  msg.textContent = 'Testing IPTV source...';
  try {
    const res = await api('/api/iptv-sources/test', {
      method: 'POST',
      body: JSON.stringify(collectIptvPayload()),
    });
    msg.className = 'form-msg ok';
    msg.textContent = `Success! Found ${res.channelCount} live channels${res.status ? ` (Account: ${res.status})` : ''}.`;
  } catch (err) {
    msg.className = 'form-msg err';
    msg.textContent = err.message;
  }
});

$('#addIptvForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#iptvFormMsg');
  msg.className = 'form-msg';
  msg.textContent = 'Saving IPTV source...';
  try {
    const res = await api('/api/iptv-sources', {
      method: 'POST',
      body: JSON.stringify(collectIptvPayload()),
    });
    msg.className = 'form-msg ok';
    msg.textContent = `Added "${res.source.name}" (${res.channelCount} channels)!`;
    $('#addIptvForm').reset();
    await loadServers();
  } catch (err) {
    msg.className = 'form-msg err';
    msg.textContent = err.message;
  }
});

// Init
(async function init() {
  connectWs();
  await loadServers();
  await loadSetupInfo();
  if (!state.servers.length && !state.iptvSources.length) {
    switchTab('setup');
  } else {
    switchTab('livetv');
  }
})();
