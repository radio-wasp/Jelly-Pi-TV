const { WebSocketServer } = require('ws');
const jellyfin = require('./jellyfin');

class PiHub {
  constructor({ server, getConfig, onChannelZap }) {
    this.getConfig = getConfig;
    this.onChannelZap = onChannelZap;
    this.pis = new Map(); // piId -> { ws, id, name, connectedAt, state, session, lastProgressReport }
    this.uiClients = new Set(); // { ws, role, piId }

    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (ws) => this._handleConnection(ws));

    // Heartbeat ping every 25s to clean up dead sockets
    this._heartbeat = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
    }, 25000);
  }

  close() {
    clearInterval(this._heartbeat);
    this.wss.close();
  }

  _defaultState() {
    return {
      status: 'idle', // idle | loading | playing | paused | error
      position: 0,
      duration: 0,
      paused: false,
      volume: 100,
      muted: false,
      audioTracks: [],
      subtitleTracks: [],
      activeAudio: null,
      activeSubtitle: null,
      video: {
        aspect: '-1',
        keepaspect: true,
        panscan: 0,
        zoom: 0,
        scaleX: 1,
        scaleY: 1,
        bw: false,
        audioDelay: 0,
      },
      media: null,
      error: null,
    };
  }

  _handleConnection(ws) {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const clientMeta = { ws, role: 'unknown', id: null };

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'register') {
        clientMeta.role = msg.role || 'remote';
        if (clientMeta.role === 'pi') {
          const piId = msg.deviceId || 'pi-default';
          const piName = msg.name || 'Raspberry Pi';
          clientMeta.id = piId;

          const existing = this.pis.get(piId);
          const piEntry = {
            ws,
            id: piId,
            name: piName,
            connectedAt: new Date().toISOString(),
            state: existing?.state || this._defaultState(),
            session: existing?.session || null,
            lastProgressReport: 0,
          };
          this.pis.set(piId, piEntry);
          console.log(`[PiHub] Raspberry Pi connected: ${piName} (${piId})`);
          this.broadcastState();
        } else {
          this.uiClients.add(clientMeta);
          this._send(ws, { type: 'state', players: this.getPlayersSummary() });
        }
        return;
      }

      if (clientMeta.role === 'pi' && clientMeta.id) {
        this._handlePiMessage(clientMeta.id, msg);
      } else if (msg.type === 'nav') {
        this.broadcastNav(msg.action, msg.piId);
      }
    });

    ws.on('close', () => {
      if (clientMeta.role === 'pi' && clientMeta.id) {
        const entry = this.pis.get(clientMeta.id);
        if (entry && entry.ws === ws) {
          console.log(`[PiHub] Raspberry Pi disconnected: ${entry.name} (${entry.id})`);
          this._reportStopIfActive(entry);
          this.pis.delete(clientMeta.id);
          this.broadcastState();
        }
      } else {
        this.uiClients.delete(clientMeta);
      }
    });
  }

  _handlePiMessage(piId, msg) {
    const pi = this.pis.get(piId);
    if (!pi) return;

    if (msg.type === 'status') {
      const prevStatus = pi.state.status;
      const nextStatus = msg.status || pi.state.status;

      pi.state = {
        ...pi.state,
        status: nextStatus,
        position: typeof msg.position === 'number' ? msg.position : pi.state.position,
        duration: typeof msg.duration === 'number' ? msg.duration : pi.state.duration,
        paused: typeof msg.paused === 'boolean' ? msg.paused : pi.state.paused,
        volume: typeof msg.volume === 'number' ? msg.volume : pi.state.volume,
        muted: typeof msg.muted === 'boolean' ? msg.muted : pi.state.muted,
        audioTracks: Array.isArray(msg.audioTracks) ? msg.audioTracks : pi.state.audioTracks,
        subtitleTracks: Array.isArray(msg.subtitleTracks) ? msg.subtitleTracks : pi.state.subtitleTracks,
        activeAudio: msg.activeAudio !== undefined ? msg.activeAudio : pi.state.activeAudio,
        activeSubtitle: msg.activeSubtitle !== undefined ? msg.activeSubtitle : pi.state.activeSubtitle,
        video: msg.video && typeof msg.video === 'object' ? { ...pi.state.video, ...msg.video } : pi.state.video,
        error: msg.error !== undefined ? msg.error : (nextStatus === 'error' ? pi.state.error : null),
      };

      if (nextStatus === 'idle' && prevStatus !== 'idle') {
        this._reportStopIfActive(pi);
        pi.state.media = null;
        pi.state.position = 0;
        pi.state.duration = 0;
        pi.state.audioTracks = [];
        pi.state.subtitleTracks = [];
      } else if ((nextStatus === 'playing' || nextStatus === 'paused') && pi.session) {
        const now = Date.now();
        if (now - pi.lastProgressReport > 10000) {
          pi.lastProgressReport = now;
          this._reportProgress(pi);
        }
      }

      this.broadcastState();
    } else if (msg.type === 'cec_nav') {
      // HDMI-CEC remote press from Pi
      if (msg.action === 'channel_up' || msg.action === 'channel_down') {
        if (this.onChannelZap) {
          this.onChannelZap(piId, msg.action === 'channel_up' ? 1 : -1).catch((e) =>
            console.warn('[PiHub] Channel zap failed:', e.message)
          );
        }
      } else {
        this.broadcastNav(msg.action, piId);
      }
    }
  }

  _reportProgress(pi) {
    const cfg = this.getConfig();
    if (!cfg.settings?.autoReportProgress || !pi.session) return;
    const server = cfg.servers.find((s) => s.id === pi.session.serverId);
    if (!server) return;
    jellyfin.reportPlaybackProgress(server, pi.session, pi.state, cfg.deviceId);
  }

  _reportStopIfActive(pi) {
    if (!pi.session) return;
    const cfg = this.getConfig();
    const server = cfg.servers.find((s) => s.id === pi.session.serverId);
    const oldSession = pi.session;
    const pos = pi.state.position || 0;
    pi.session = null;
    if (server && cfg.settings?.autoReportProgress) {
      jellyfin.reportPlaybackStopped(server, oldSession, pos, cfg.deviceId);
    }
  }

  getTargetPi(piId) {
    if (piId && this.pis.has(piId)) return this.pis.get(piId);
    const cfg = this.getConfig();
    if (cfg.settings?.defaultPiId && this.pis.has(cfg.settings.defaultPiId)) {
      return this.pis.get(cfg.settings.defaultPiId);
    }
    const first = this.pis.values().next();
    return first.done ? null : first.value;
  }

  getPlayersSummary() {
    return Array.from(this.pis.values()).map((pi) => ({
      id: pi.id,
      name: pi.name,
      connectedAt: pi.connectedAt,
      state: pi.state,
    }));
  }

  playOnPi(piId, payload, sessionInfo) {
    const pi = this.getTargetPi(piId);
    if (!pi) {
      throw new Error('No Raspberry Pi player is currently connected');
    }

    // Close previous session cleanly before starting new playback
    this._reportStopIfActive(pi);

    pi.session = sessionInfo;
    pi.lastProgressReport = Date.now();
    pi.state = {
      ...pi.state,
      status: 'loading',
      position: payload.startPosition || 0,
      duration: payload.media?.durationSec || 0,
      paused: false,
      media: payload.media,
      error: null,
    };

    this._send(pi.ws, {
      type: 'command',
      command: 'play',
      url: payload.url,
      title: payload.media?.title || 'JellyPi TV',
      startPosition: payload.startPosition || 0,
      isLiveTv: Boolean(payload.isLiveTv),
      externalSubtitles: payload.externalSubtitles || [],
    });

    if (sessionInfo) {
      const cfg = this.getConfig();
      const server = cfg.servers.find((s) => s.id === sessionInfo.serverId);
      if (server && cfg.settings?.autoReportProgress) {
        jellyfin.reportPlaybackStart(server, sessionInfo, cfg.deviceId);
      }
    }

    this.broadcastState();
    return pi.id;
  }

  sendCommand(piId, command, args = {}) {
    const pi = this.getTargetPi(piId);
    if (!pi) {
      throw new Error('No Raspberry Pi player is currently connected');
    }
    if (command === 'stop') {
      this._reportStopIfActive(pi);
    }
    this._send(pi.ws, {
      type: 'command',
      command,
      ...args,
    });
    return pi.id;
  }

  broadcastState() {
    const payload = { type: 'state', players: this.getPlayersSummary() };
    for (const client of this.uiClients) {
      this._send(client.ws, payload);
    }
  }

  broadcastNav(action, piId) {
    const payload = { type: 'nav', action, piId: piId || null };
    for (const client of this.uiClients) {
      if (client.role === 'tv') {
        this._send(client.ws, payload);
      }
    }
  }

  _send(ws, obj) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
    }
  }
}

module.exports = PiHub;
