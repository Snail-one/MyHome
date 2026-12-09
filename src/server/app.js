const path = require('path');

const crypto = require('crypto');
const express = require('express');
const session = require('express-session');

const { createAuthMiddleware } = require('./middleware/auth');
const { errorHandler, notFoundApi } = require('./middleware/errors');
const { createAuthRouter } = require('./routes/auth');
const { createPasskeyRouter } = require('./routes/passkeys');
const { createBackgroundsRouter } = require('./routes/backgrounds');
const { createIconsRouter } = require('./routes/icons');
const { createLinksRouter } = require('./routes/links');
const { createSearchEnginesRouter } = require('./routes/searchEngines');
const { createSettingsRouter } = require('./routes/settings');
const { createAssetManifest } = require('./services/assetManifest');
const { createCompressionMiddleware } = require('./services/compression');
const { createHtmlRenderer } = require('./services/htmlRenderer');
const { createIconEventHub } = require('./services/iconEventHub');
const { createIconService } = require('./services/iconService');
const { createLoginLimiter } = require('./services/loginLimiter');
const { SQLiteSessionStore } = require('./services/sessionStore');
const { createWebAuthnService } = require('./services/webauthn');

const FORWARDED_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto'
];

function createForwardedHeaderSanitizer(trustProxy) {
  return function sanitizeForwardedHeaders(req, res, next) {
    if (!trustProxy) {
      FORWARDED_HEADERS.forEach((header) => {
        delete req.headers[header];
      });
      next();
      return;
    }

    if (typeof trustProxy === 'number') {
      const forwardedFor = req.headers['x-forwarded-for'];
      if (typeof forwardedFor === 'string') {
        const hops = forwardedFor.split(',').map((part) => part.trim()).filter(Boolean).slice(-trustProxy);
        if (hops.length) req.headers['x-forwarded-for'] = hops.join(', ');
        else delete req.headers['x-forwarded-for'];
      }
    }

    next();
  };
}

function createSecurityHeadersMiddleware() {
  const contentSecurityPolicy = [
    "default-src 'self'",
    "img-src 'self' http: https: data: blob:",
    // Runtime background previews and the initial background style still use inline style attributes.
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join('; ');

  return (req, res, next) => {
    res.set('Content-Security-Policy', contentSecurityPolicy);
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'same-origin');
    next();
  };
}

function isUnsafeMethod(method) {
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
}

function getRequestOrigin(req) {
  return `${req.protocol}://${req.get('host')}`;
}

function shortenHeaderValue(value) {
  const text = String(value || '').trim();
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function describeOriginMismatch(req, headerName, headerValue) {
  if (!headerValue) return '';
  const expected = getRequestOrigin(req);
  let actual = '';
  try {
    actual = new URL(headerValue).origin;
  } catch {
    return `请求来源无效：${headerName} 不是合法网址（${shortenHeaderValue(headerValue)}），当前站点是 ${expected}`;
  }
  if (actual === expected) return '';
  return `请求来源无效：${headerName} 是 ${actual}，当前站点是 ${expected}`;
}

function createCsrfToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function csrfProtection(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }

  const originError = describeOriginMismatch(req, 'Origin', req.get('origin'));
  if (originError) return res.status(403).json({ error: originError });
  const refererError = describeOriginMismatch(req, 'Referer', req.get('referer'));
  if (refererError) return res.status(403).json({ error: refererError });

  const sessionToken = req.session?.csrfToken;
  const requestToken = req.get('x-csrf-token');
  if (!sessionToken || !requestToken || requestToken !== sessionToken) {
    return res.status(403).json({ error: 'CSRF token 无效' });
  }

  next();
}

function sendHashedAsset(req, res, assetManifest, relativePath) {
  if (!assetManifest.has(relativePath)) {
    res.status(404).end();
    return;
  }

  const hash = assetManifest.hashOf(relativePath);
  const immutable = req.query.v === hash;
  res.set('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
  res.set('ETag', `"${hash}"`);
  if (relativePath.endsWith('.css')) res.type('text/css');
  else if (relativePath.endsWith('.js')) res.type('text/javascript');
  else if (relativePath.endsWith('.svg')) res.type('image/svg+xml');
  res.send(assetManifest.bodyOf(relativePath));
}

function mountPublicAssets(app, config, assetManifest) {
  app.get('/js/:file', (req, res, next) => {
    if (!/^[\w.-]+\.js$/.test(req.params.file)) {
      next();
      return;
    }
    sendHashedAsset(req, res, assetManifest, `js/${req.params.file}`);
  });

  app.get('/style.css', (req, res) => {
    sendHashedAsset(req, res, assetManifest, 'style.css');
  });

  app.get('/login.js', (req, res) => {
    sendHashedAsset(req, res, assetManifest, 'login.js');
  });

  app.get('/favicon.svg', (req, res) => {
    sendHashedAsset(req, res, assetManifest, 'favicon.svg');
  });

  app.use('/uploads', express.static(config.uploadsDir, {
    dotfiles: 'deny',
    fallthrough: false,
    maxAge: '7d'
  }));

  const publicIconFilePattern = /^(links|search-engines)-\d+\.(ico|png|svg|jpg|jpeg|webp|gif)$/i;
  app.use('/icon-cache', (req, res, next) => {
    const fileName = path.basename(req.path);
    if (!publicIconFilePattern.test(fileName)) {
      res.status(404).end();
      return;
    }
    next();
  }, express.static(config.iconCacheDir, {
    dotfiles: 'deny',
    fallthrough: false,
    index: false,
    maxAge: '7d'
  }));
}

function createApp(deps) {
  const { config, db, stores } = deps;
  const app = express();
  const sessionStore = deps.sessionStore || new SQLiteSessionStore(db, {
    maxAgeMs: config.sessionMaxAgeMs,
    cleanupIntervalMs: config.sessionCleanupIntervalMs
  });
  const auth = createAuthMiddleware(config, stores);
  const limiter = deps.loginLimiter || createLoginLimiter({
    maxFailedAttempts: config.loginMaxFailedAttempts,
    windowMs: config.loginWindowMs,
    lockoutMs: config.loginLockoutMs
  });
  const accountLimiter = deps.accountLimiter || createLoginLimiter({
    maxFailedAttempts: config.loginMaxFailedAttempts,
    windowMs: config.loginWindowMs,
    lockoutMs: config.loginLockoutMs
  });
  const iconEventHub = deps.iconEventHub || createIconEventHub({
    sessionStore,
    heartbeatMs: config.iconSseHeartbeatMs,
    maxConnections: config.iconSseMaxConnections,
    maxConnectionsPerSession: config.iconSseMaxConnectionsPerSession
  });
  const iconService = deps.iconService || createIconService(config, {
    stores,
    broadcastIcon: (payload) => iconEventHub.broadcast(payload, config.userId)
  });
  if (typeof iconService.hydrateFromDisk === 'function') {
    iconService.hydrateFromDisk();
  }
  const assetManifest = deps.assetManifest || createAssetManifest(config.publicDir, {
    production: config.nodeEnv === 'production'
  });
  const htmlRenderer = deps.htmlRenderer || createHtmlRenderer(config, {
    settings: stores.settings,
    links: stores.links,
    searchEngines: stores.searchEngines,
    users: stores.users,
    assetManifest,
    iconService,
    prefetchIcons: config.iconPrefetchOnRead !== false,
    requiredLinkKeys: config.requiredLinkKeys
  });

  app.locals.sessionStore = sessionStore;
  app.locals.iconEventHub = iconEventHub;
  app.locals.assetManifest = assetManifest;
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.use(createForwardedHeaderSanitizer(config.trustProxy));

  app.use(createSecurityHeadersMiddleware());
  app.use(createCompressionMiddleware());
  mountPublicAssets(app, config, assetManifest);

  app.use(session({
    store: sessionStore,
    name: config.sessionCookieName,
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.sessionCookieSecure,
      maxAge: config.sessionMaxAgeMs
    }
  }));

  app.get('/', async (req, res, next) => {
    if (!auth.isAuthenticated(req)) {
      res.redirect(302, '/login');
      return;
    }

    try {
      res.set('Cache-Control', 'private, no-store');
      res.type('html').send(await htmlRenderer.renderIndex());
    } catch (error) {
      next(error);
    }
  });

  app.get('/login', async (req, res, next) => {
    if (auth.isAuthenticated(req)) {
      res.redirect(302, '/');
      return;
    }

    try {
      res.set('Cache-Control', 'private, no-store');
      res.type('html').send(await htmlRenderer.renderLogin());
    } catch (error) {
      next(error);
    }
  });

  const webauthn = deps.webauthn || createWebAuthnService();
  const apiDeps = {
    accountLimiter,
    auth,
    config,
    iconService,
    iconEventHub,
    limiter,
    sessionStore,
    stores,
    webauthn
  };

  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  app.get('/api/csrf', (req, res) => {
    if (!req.session.csrfToken) {
      req.session.csrfToken = createCsrfToken();
    }
    res.set('Cache-Control', 'no-store');
    res.json({ csrfToken: req.session.csrfToken });
  });

  app.use('/api', csrfProtection);
  app.use('/api', express.json({ limit: '64kb' }));

  app.use('/api', createAuthRouter(apiDeps));
  app.use('/api', createPasskeyRouter(apiDeps));
  app.use('/api', createSettingsRouter(apiDeps));
  app.use('/api', createSearchEnginesRouter(apiDeps));
  app.use('/api', createLinksRouter(apiDeps));
  app.use('/api', createIconsRouter(apiDeps));
  app.use('/api', createBackgroundsRouter(apiDeps));
  app.use('/api', notFoundApi);
  app.use(errorHandler);

  return app;
}

module.exports = {
  createApp,
  createCsrfToken,
  createSecurityHeadersMiddleware,
  csrfProtection,
  isUnsafeMethod,
  createForwardedHeaderSanitizer,
  mountPublicAssets,
  sendHashedAsset
};
