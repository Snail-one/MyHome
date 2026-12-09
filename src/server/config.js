const crypto = require('crypto');
const path = require('path');

require('dotenv').config({ quiet: true });

const DEFAULT_SEARCH_ENGINES = [
  {
    engineKey: 'google',
    name: 'Google',
    urlTemplate: 'https://www.google.com/search?q={query}'
  },
  {
    engineKey: 'youtube',
    name: 'YouTube',
    urlTemplate: 'https://www.youtube.com/results?search_query={query}'
  },
  {
    engineKey: 'github',
    name: 'GitHub',
    urlTemplate: 'https://github.com/search?q={query}'
  },
  {
    engineKey: 'bilibili',
    name: '哔哩哔哩',
    urlTemplate: 'https://search.bilibili.com/all?keyword={query}'
  }
];

const DEFAULT_EMAIL_LINK = {
  linkKey: 'google-mail',
  title: 'Google',
  url: 'https://mail.google.com/'
};

const REQUIRED_SEARCH_ENGINE_KEYS = new Set(['google']);
const REQUIRED_LINK_KEYS = new Set([DEFAULT_EMAIL_LINK.linkKey]);
const USER_ID = 1;
const SCHEMA_VERSION = '2026-06-26.1';
const DEFAULT_ICON_FETCH_NO_PROXY = [
  'localhost',
  '127.0.0.1',
  '::1',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '.local'
].join(',');

function parseIntegerEnv(value, fallback, minimum) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < minimum) return fallback;
  return parsed;
}

function parseBooleanEnv(value, fallback) {
  if (value === undefined || value === '') return fallback;

  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;

  return fallback;
}

// Boolean true would trust every X-Forwarded-For entry. A hop count trusts
// only the addresses appended by the proxy, so a client-supplied prefix is ignored.
function parseTrustProxy(value) {
  if (value === undefined || value === '') return false;

  const text = String(value).trim();
  const normalized = text.toLowerCase();
  if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  if (['true', 'yes', 'on'].includes(normalized)) return 1;
  if (/^[1-9]\d*$/.test(text)) return Number.parseInt(text, 10);
  return text;
}

function firstNonEmptyEnv(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const normalized = String(value).trim();
    if (normalized) return normalized;
  }

  return '';
}

function resolveFromRoot(rootDir, value) {
  if (!value) return value;
  return path.isAbsolute(value) ? value : path.resolve(rootDir, value);
}

function generateSessionSecret() {
  return crypto.randomBytes(48).toString('hex');
}

function loadConfig(env = process.env, options = {}) {
  const { rootDir = path.resolve(__dirname, '../..') } = options;
  const dataDir = resolveFromRoot(rootDir, env.DATA_DIR || './data');
  const uploadsDirOverridden = env.UPLOADS_DIR !== undefined && String(env.UPLOADS_DIR).trim() !== '';
  const uploadsDir = resolveFromRoot(rootDir, uploadsDirOverridden ? env.UPLOADS_DIR : path.join(dataDir, 'uploads'));
  const legacyUploadsDir = resolveFromRoot(rootDir, './uploads');
  const publicDir = resolveFromRoot(rootDir, env.PUBLIC_DIR || './public');
  const databasePath = resolveFromRoot(rootDir, env.DATABASE_PATH || './data/my-home.sqlite');
  const nodeEnv = env.NODE_ENV || 'development';
  const iconFetchProxy = firstNonEmptyEnv(env.ICON_FETCH_PROXY);
  const iconFetchHttpProxy = firstNonEmptyEnv(
    env.ICON_FETCH_HTTP_PROXY,
    iconFetchProxy,
    env.http_proxy,
    env.HTTP_PROXY,
    env.all_proxy,
    env.ALL_PROXY
  );
  const iconFetchHttpsProxy = firstNonEmptyEnv(
    env.ICON_FETCH_HTTPS_PROXY,
    iconFetchProxy,
    env.https_proxy,
    env.HTTPS_PROXY,
    env.all_proxy,
    env.ALL_PROXY,
    iconFetchHttpProxy
  );
  const iconFetchNoProxy = env.ICON_FETCH_NO_PROXY !== undefined
    ? String(env.ICON_FETCH_NO_PROXY).trim()
    : firstNonEmptyEnv(env.no_proxy, env.NO_PROXY, DEFAULT_ICON_FETCH_NO_PROXY);

  const config = {
    rootDir,
    publicDir,
    dataDir,
    uploadsDir,
    legacyUploadsDir,
    uploadsDirOverridden,
    backgroundsDir: path.join(uploadsDir, 'backgrounds'),
    iconCacheDir: path.join(dataDir, 'icon-cache-v2'),
    databasePath,
    host: env.HOST || '127.0.0.1',
    port: parseIntegerEnv(env.PORT, 3000, 1),
    nodeEnv,
    sessionSecret: firstNonEmptyEnv(env.SESSION_SECRET),
    sessionCookieName: 'my_home_sid',
    sessionCookieSecure: parseBooleanEnv(env.SESSION_COOKIE_SECURE, nodeEnv === 'production'),
    sessionMaxAgeMs: 1000 * 60 * 60 * 24 * 30,
    sessionCleanupIntervalMs: 60 * 60 * 1000,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    loginMaxFailedAttempts: parseIntegerEnv(env.LOGIN_MAX_FAILED_ATTEMPTS, 5, 1),
    loginWindowMs: parseIntegerEnv(env.LOGIN_WINDOW_MS, 15 * 60 * 1000, 1000),
    loginLockoutMs: parseIntegerEnv(env.LOGIN_LOCKOUT_MS, 15 * 60 * 1000, 1000),
    bcryptRounds: parseIntegerEnv(env.BCRYPT_ROUNDS, 12, 4),
    maxBackgroundSize: 10 * 1024 * 1024,
    maxIconSize: 1024 * 1024,
    iconFetchTimeoutMs: parseIntegerEnv(env.ICON_FETCH_TIMEOUT_MS, 5000, 100),
    iconFetchLogEnabled: parseBooleanEnv(env.ICON_FETCH_LOG, false),
    iconHtmlSampleSize: 128 * 1024,
    iconMaxRedirects: parseIntegerEnv(env.ICON_MAX_REDIRECTS, 3, 0),
    iconMaxCandidates: parseIntegerEnv(env.ICON_MAX_CANDIDATES, 12, 1),
    iconFetchConcurrency: parseIntegerEnv(env.ICON_FETCH_CONCURRENCY, 8, 1),
    iconPrefetchOnRead: parseBooleanEnv(env.ICON_PREFETCH_ON_READ, true),
    iconSseHeartbeatMs: parseIntegerEnv(env.ICON_SSE_HEARTBEAT_MS, 15000, 1000),
    iconSseMaxConnections: parseIntegerEnv(env.ICON_SSE_MAX_CONNECTIONS, 32, 1),
    iconSseMaxConnectionsPerSession: parseIntegerEnv(env.ICON_SSE_MAX_CONNECTIONS_PER_SESSION, 4, 1),
    iconFetchAllowNetworks: String(env.ICON_FETCH_ALLOW_NETWORKS || '').trim(),
    iconFetchProxy: {
      httpProxy: iconFetchHttpProxy,
      httpsProxy: iconFetchHttpsProxy,
      noProxy: iconFetchNoProxy
    },
    webauthnRpId: firstNonEmptyEnv(env.WEBAUTHN_RP_ID),
    webauthnRpName: firstNonEmptyEnv(env.WEBAUTHN_RP_NAME) || '个人导航',
    webauthnOrigin: firstNonEmptyEnv(env.WEBAUTHN_ORIGIN),
    userId: USER_ID,
    schemaVersion: SCHEMA_VERSION,
    defaultSearchEngines: DEFAULT_SEARCH_ENGINES,
    defaultEmailLink: DEFAULT_EMAIL_LINK,
    requiredSearchEngineKeys: REQUIRED_SEARCH_ENGINE_KEYS,
    requiredLinkKeys: REQUIRED_LINK_KEYS
  };

  return config;
}

module.exports = {
  DEFAULT_ICON_FETCH_NO_PROXY,
  DEFAULT_EMAIL_LINK,
  DEFAULT_SEARCH_ENGINES,
  REQUIRED_LINK_KEYS,
  REQUIRED_SEARCH_ENGINE_KEYS,
  SCHEMA_VERSION,
  USER_ID,
  firstNonEmptyEnv,
  generateSessionSecret,
  loadConfig,
  parseBooleanEnv,
  parseIntegerEnv
};
