const tvState = {
  focusZone: 'rail', // 'rail' | 'grid'
  railIndex: 0,
  gridIndex: 0,
  section: 'livetv',
  items: [],
  cols: 3,
  drillSeries: null, // { serverId, seriesId, title }
};

const SECTIONS = ['livetv', 'continue', 'movies', 'shows'];
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function escapeHtml(str) {
  return String(str || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function updateClock() {
  const now = new Date();
  $('#tvClock').textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
setInterval(updateClock, 15000);
updateClock();

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// ---- WebSocket for Pi status + CEC/Phone D-Pad nav ----
function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'register', role: 'tv' }));
  });
  ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'state') {
        renderPiStatus(msg.players || []);
      } else if (msg.type === 'nav') {
        handleNav(msg.action);
      }
    } catch {}
  });
  ws.addEventListener('close', () => setTimeout(connectWs, 2500));
}

function renderPiStatus(players) {
  const dot = $('#tvPiDot');
  const label = $('#tvPiName');
  const bar = $('#tvNowPlaying');

  if (!players.length) {
    dot.className = 'dot offline';
    label.textContent = 'Pi Agent Offline';
    bar.classList.add('hidden');
    return;
  }

  const pi = players[0];
  dot.className = 'dot online';
  label.textContent = pi.name;

  const st = pi.state;
  if (st && st.media && st.status !== 'idle') {
    bar.classList.remove('hidden');
    $('#tvNpStatus').textContent = st.media.isLiveTv ? 'LIVE' : (st.paused ? 'PAUSED' : 'PLAYING');
    $('#tvNpTitle').textContent = st.media.channelNumber
      ? `${st.media.channelNumber} · ${st.media.title}`
      : st.media.title;
    $('#tvNpSub').textContent = st.media.subtitle || st.media.serverName || '';
  } else {
    bar.classList.add('hidden');
  }
}

// ---- Load Section Content ----
async function loadSection(section) {
  tvState.section = section;
  tvState.drillSeries = null;
  tvState.gridIndex = 0;

  $$('.rail-btn').forEach((b, i) => b.classList.toggle('active', SECTIONS[i] === section));

  const stage = $('#tvStage');
  stage.innerHTML = '<div class="tv-empty">Loading...</div>';

  try {
    if (section === 'livetv') {
      $('#tvSectionTitle').textContent = 'Live TV / IPTV';
      $('#tvSectionSub').textContent = 'Press OK to tune channel on HDMI';
      tvState.cols = 3;
      const data = await api('/api/livetv/channels');
      tvState.items = data.channels || [];
      renderChannels();
    } else if (section === 'continue') {
      $('#tvSectionTitle').textContent = 'Continue Watching';
      $('#tvSectionSub').textContent = 'Pick up where you left off across all Jellyfin servers';
      tvState.cols = 5;
      const data = await api('/api/continue-watching');
      tvState.items = data.items || [];
      renderPosters();
    } else if (section === 'movies') {
      $('#tvSectionTitle').textContent = 'Movies';
      $('#tvSectionSub').textContent = 'Recently added across all Jellyfin servers';
      tvState.cols = 5;
      const data = await api('/api/items?type=Movie&limit=60');
      tvState.items = data.items || [];
      renderPosters();
    } else if (section === 'shows') {
      $('#tvSectionTitle').textContent = 'TV Shows';
      $('#tvSectionSub').textContent = 'Press OK on a show to browse episodes';
      tvState.cols = 5;
      const data = await api('/api/items?type=Series&limit=60');
      tvState.items = data.items || [];
      renderPosters();
    }
  } catch (err) {
    tvState.items = [];
    stage.innerHTML = `<div class="tv-empty">${escapeHtml(err.message)}</div>`;
  }
  applyFocus();
}

function renderChannels() {
  const stage = $('#tvStage');
  if (!tvState.items.length) {
    stage.innerHTML = '<div class="tv-empty">No Live TV channels available. Add your Jellyfin IPTV server from the Remote Web UI.</div>';
    return;
  }
  stage.innerHTML = `<div class="tv-channel-grid">${tvState.items.map((ch, idx) => `
    <div class="tv-channel-card" data-idx="${idx}">
      ${ch.imageUrl
        ? `<img class="tv-ch-logo" src="${escapeHtml(ch.imageUrl)}" alt="" />`
        : `<div class="tv-ch-logo placeholder">${escapeHtml(ch.number || 'TV')}</div>`}
      <div class="tv-ch-meta">
        <div class="tv-ch-name">${ch.number ? escapeHtml(ch.number) + ' · ' : ''}${escapeHtml(ch.name)}</div>
        <div class="tv-ch-prog">${escapeHtml(ch.currentProgram?.name || 'Live Broadcast')}</div>
        <div class="tv-ch-srv">${escapeHtml(ch.serverName)}</div>
      </div>
    </div>
  `).join('')}</div>`;
}

function renderPosters() {
  const stage = $('#tvStage');
  if (!tvState.items.length) {
    stage.innerHTML = '<div class="tv-empty">Nothing to show yet. Add Jellyfin servers from the Remote Web UI.</div>';
    return;
  }
  stage.innerHTML = `<div class="tv-poster-grid">${tvState.items.map((item, idx) => {
    const sub = item.seriesName
      ? `${item.seriesName} · S${item.parentIndexNumber ?? '?'}E${item.indexNumber ?? '?'}`
      : (item.year || item.serverName);
    return `
      <div class="tv-poster-card" data-idx="${idx}">
        <div class="tv-poster-img">
          ${item.imageUrl
            ? `<img src="${escapeHtml(item.imageUrl)}" alt="" />`
            : `<div class="tv-poster-fallback">${escapeHtml(item.name)}</div>`}
          <span class="tv-srv-pill">${escapeHtml(item.serverName)}</span>
        </div>
        <div class="tv-poster-body">
          <div class="tv-poster-title">${escapeHtml(item.name)}</div>
          <div class="tv-poster-sub">${escapeHtml(sub)}</div>
        </div>
      </div>
    `;
  }).join('')}</div>`;
}

async function openSeriesEpisodes(item) {
  tvState.drillSeries = { serverId: item.serverId, seriesId: item.id, title: item.name };
  tvState.cols = 1;
  tvState.gridIndex = 0;
  $('#tvSectionTitle').textContent = item.name;
  $('#tvSectionSub').textContent = `${item.serverName} · Press Back to return to TV Shows`;
  $('#tvStage').innerHTML = '<div class="tv-empty">Loading episodes...</div>';

  try {
    const { episodes } = await api(`/api/shows/${encodeURIComponent(item.serverId)}/${encodeURIComponent(item.id)}/episodes`);
    tvState.items = episodes || [];
    if (!tvState.items.length) {
      $('#tvStage').innerHTML = '<div class="tv-empty">No episodes found.</div>';
      return;
    }
    $('#tvStage').innerHTML = `<div class="tv-ep-list">${tvState.items.map((ep, idx) => `
      <div class="tv-ep-row" data-idx="${idx}">
        <div>
          <strong>S${ep.parentIndexNumber ?? '?'}E${ep.indexNumber ?? '?'} · ${escapeHtml(ep.name)}</strong>
          <div class="tv-ch-srv">${escapeHtml((ep.overview || '').slice(0, 120))}</div>
        </div>
        <div class="tv-ch-srv">${ep.durationSec ? Math.round(ep.durationSec / 60) + ' min' : ''}</div>
      </div>
    `).join('')}</div>`;
    applyFocus();
  } catch (err) {
    $('#tvStage').innerHTML = `<div class="tv-empty">${escapeHtml(err.message)}</div>`;
  }
}

async function activateGridItem(idx) {
  const item = tvState.items[idx];
  if (!item) return;

  if (tvState.section === 'livetv') {
    await api('/api/play', {
      method: 'POST',
      body: JSON.stringify({
        serverId: item.serverId,
        itemId: item.id,
        sourceType: item.sourceType,
        isLiveTv: true,
        title: item.name,
        subtitle: item.currentProgram?.name || item.group || item.serverName,
        imageUrl: item.imageUrl,
        channelNumber: item.number,
      }),
    }).catch(() => {});
    return;
  }

  if (item.type === 'Series') {
    openSeriesEpisodes(item);
    return;
  }

  await api('/api/play', {
    method: 'POST',
    body: JSON.stringify({
      serverId: item.serverId,
      itemId: item.id,
      isLiveTv: false,
      startPosition: item.positionSec || 0,
      title: item.seriesName ? `${item.seriesName} — ${item.name}` : item.name,
      subtitle: item.seasonName || item.serverName,
      imageUrl: item.imageUrl,
    }),
  }).catch(() => {});
}

// ---- Spatial / D-Pad Focus Management ----
function applyFocus() {
  $$('.rail-btn').forEach((b, i) => {
    b.classList.toggle('focused', tvState.focusZone === 'rail' && i === tvState.railIndex);
  });

  const cards = $$('#tvStage [data-idx]');
  cards.forEach((c, i) => {
    const isFocused = tvState.focusZone === 'grid' && i === tvState.gridIndex;
    c.classList.toggle('focused', isFocused);
    if (isFocused) {
      c.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  });
}

function handleNav(action) {
  if (action === 'home') {
    tvState.focusZone = 'rail';
    tvState.railIndex = 0;
    loadSection('livetv');
    return;
  }

  if (action === 'back') {
    if (tvState.drillSeries) {
      loadSection('shows');
    } else {
      tvState.focusZone = 'rail';
      applyFocus();
    }
    return;
  }

  if (tvState.focusZone === 'rail') {
    if (action === 'up') {
      tvState.railIndex = Math.max(0, tvState.railIndex - 1);
      loadSection(SECTIONS[tvState.railIndex]);
    } else if (action === 'down') {
      tvState.railIndex = Math.min(SECTIONS.length - 1, tvState.railIndex + 1);
      loadSection(SECTIONS[tvState.railIndex]);
    } else if (action === 'right' || action === 'enter') {
      if (tvState.items.length > 0) {
        tvState.focusZone = 'grid';
        tvState.gridIndex = 0;
        applyFocus();
      }
    }
    return;
  }

  // Grid navigation
  const count = tvState.items.length;
  if (!count) {
    tvState.focusZone = 'rail';
    applyFocus();
    return;
  }

  const cols = tvState.cols;
  if (action === 'right') {
    tvState.gridIndex = Math.min(count - 1, tvState.gridIndex + 1);
  } else if (action === 'left') {
    if (tvState.gridIndex % cols === 0) {
      tvState.focusZone = 'rail';
    } else {
      tvState.gridIndex = Math.max(0, tvState.gridIndex - 1);
    }
  } else if (action === 'down') {
    tvState.gridIndex = Math.min(count - 1, tvState.gridIndex + cols);
  } else if (action === 'up') {
    tvState.gridIndex = Math.max(0, tvState.gridIndex - cols);
  } else if (action === 'enter') {
    activateGridItem(tvState.gridIndex);
    return;
  }
  applyFocus();
}

// Keyboard support
window.addEventListener('keydown', (e) => {
  const map = {
    ArrowUp: 'up',
    ArrowDown: 'down',
    ArrowLeft: 'left',
    ArrowRight: 'right',
    Enter: 'enter',
    Escape: 'back',
    Backspace: 'back',
    Home: 'home',
  };
  const act = map[e.key];
  if (act) {
    e.preventDefault();
    handleNav(act);
  }
});

// Mouse / touch fallback
$('#tvRail').addEventListener('click', (e) => {
  const btn = e.target.closest('.rail-btn');
  if (!btn) return;
  const idx = SECTIONS.indexOf(btn.dataset.section);
  if (idx !== -1) {
    tvState.focusZone = 'rail';
    tvState.railIndex = idx;
    loadSection(SECTIONS[idx]);
  }
});

$('#tvStage').addEventListener('click', (e) => {
  const card = e.target.closest('[data-idx]');
  if (!card) return;
  tvState.focusZone = 'grid';
  tvState.gridIndex = Number(card.dataset.idx);
  applyFocus();
  activateGridItem(tvState.gridIndex);
});

connectWs();
loadSection('livetv');
