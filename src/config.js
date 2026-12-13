const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function defaultConfig() {
  return {
    deviceId: 'jellypi-' + crypto.randomBytes(8).toString('hex'),
    servers: [],
    iptvSources: [],
    settings: {
      defaultPiId: null,
      autoReportProgress: true,
    },
  };
}

function loadConfig() {
  ensureDataDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    const cfg = defaultConfig();
    saveConfig(cfg);
    return cfg;
  }
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...defaultConfig(),
      ...parsed,
      servers: Array.isArray(parsed.servers) ? parsed.servers : [],
      iptvSources: Array.isArray(parsed.iptvSources) ? parsed.iptvSources : [],
      settings: {
        ...defaultConfig().settings,
        ...(parsed.settings || {}),
      },
    };
  } catch (err) {
    console.error('Failed to parse config.json, starting fresh:', err.message);
    const cfg = defaultConfig();
    saveConfig(cfg);
    return cfg;
  }
}

function saveConfig(config) {
  ensureDataDir();
  const tmpPath = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), 'utf8');
  fs.renameSync(tmpPath, CONFIG_PATH);
}

function sanitizeServer(server) {
  return {
    id: server.id,
    name: server.name,
    url: server.url,
    userId: server.userId,
    username: server.username || '',
    hasLiveTv: Boolean(server.hasLiveTv),
    enabled: server.enabled !== false,
    authType: server.authType || 'token',
    createdAt: server.createdAt,
  };
}

function sanitizeIptvSource(src) {
  return {
    id: src.id,
    name: src.name,
    type: src.type, // 'm3u' | 'xtream'
    enabled: src.enabled !== false,
    m3uUrl: src.m3uUrl || '',
    epgUrl: src.epgUrl || '',
    serverUrl: src.serverUrl || '',
    username: src.username || '',
    streamFormat: src.streamFormat || 'ts',
    createdAt: src.createdAt,
  };
}

module.exports = {
  DATA_DIR,
  CONFIG_PATH,
  loadConfig,
  saveConfig,
  sanitizeServer,
  sanitizeIptvSource,
};
