const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');

const bcrypt = require('bcryptjs');

const { createApp } = require('../../src/server/app');
const { SCHEMA_VERSION, loadConfig } = require('../../src/server/config');
const { createDatabase } = require('../../src/server/db');
const { initializeSchema } = require('../../src/server/db/schema');
const { seedDatabase } = require('../../src/server/db/seed');
const { lookupPasskeyProvider } = require('../../src/server/services/aaguid');
const { createWebAuthnService, resolveWebAuthnContext } = require('../../src/server/services/webauthn');

const repoRoot = path.resolve(__dirname, '../..');
const credentialId = Buffer.from('cred-1').toString('base64url');

function makeConfig(overrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-home-passkey-'));
  return {
    tmpDir,
    config: loadConfig({
      SESSION_SECRET: 'session-secret-for-tests',
      DATA_DIR: path.join(tmpDir, 'data'),
      UPLOADS_DIR: path.join(tmpDir, 'uploads'),
      PUBLIC_DIR: path.join(repoRoot, 'public'),
      DATABASE_PATH: path.join(tmpDir, 'app.sqlite'),
      ICON_PREFETCH_ON_READ: 'false',
      BCRYPT_ROUNDS: '4',
      LOGIN_MAX_FAILED_ATTEMPTS: '2',
      LOGIN_WINDOW_MS: '60000',
      LOGIN_LOCKOUT_MS: '60000',
      WEBAUTHN_RP_ID: 'localhost',
      WEBAUTHN_ORIGIN: 'http://localhost:3000',
      ...overrides
    }, { rootDir: repoRoot })
  };
}

function createFakeWebAuthn() {
  const calls = [];
  const lib = {
    async generateRegistrationOptions(options) {
      calls.push(['registration-options', options]);
      return {
        challenge: 'reg-challenge-value',
        rp: { id: options.rpID, name: options.rpName },
        user: {
          id: 'pending',
          name: options.userName,
          displayName: options.userDisplayName
        },
        excludeCredentials: options.excludeCredentials,
        authenticatorSelection: { ...options.authenticatorSelection },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }]
      };
    },
    async verifyRegistrationResponse(options) {
      calls.push(['verify-registration', {
        requireUserPresence: options.requireUserPresence,
        requireUserVerification: options.requireUserVerification
      }]);
      if (options.response?.fail) throw new Error('bad attestation');
      return {
        verified: true,
        registrationInfo: {
          aaguid: options.response.aaguid || '00000000-0000-0000-0000-000000000000',
          credentialDeviceType: 'multiDevice',
          credentialBackedUp: true,
          credential: {
            id: options.response.id,
            publicKey: new Uint8Array([1, 2, 3, 4]),
            counter: 0,
            transports: options.response.response?.transports || ['internal']
          }
        }
      };
    },
    async generateAuthenticationOptions(options) {
      calls.push(['authentication-options', options]);
      return {
        challenge: 'auth-challenge-value',
        rpId: options.rpID,
        allowCredentials: options.allowCredentials || [],
        userVerification: options.userVerification,
        timeout: 60000
      };
    },
    async verifyAuthenticationResponse(options) {
      calls.push(['verify-authentication', {
        requireUserVerification: options.requireUserVerification,
        credentialId: options.credential.id
      }]);
      if (options.response?.fail) throw new Error('bad assertion');
      return {
        verified: options.response?.verified !== false,
        authenticationInfo: {
          credentialID: options.credential.id,
          newCounter: options.credential.counter + 1,
          credentialDeviceType: 'multiDevice',
          credentialBackedUp: true
        }
      };
    }
  };

  return {
    calls,
    service: createWebAuthnService({ lib })
  };
}

async function startApp(overrides = {}, options = {}) {
  const { config, tmpDir } = makeConfig(overrides);
  const database = createDatabase(config, { skipSeed: true });
  if (options.seedAdmin !== false) {
    database.stores.users.insertAdmin('admin', bcrypt.hashSync('correct-password', config.bcryptRounds));
    seedDatabase(database.stores);
  }
  const fake = createFakeWebAuthn();
  const app = createApp({
    config,
    db: database.db,
    stores: database.stores,
    webauthn: options.webauthn || fake.service
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let cookie = '';
  let csrfToken = '';

  function updateCookie(response) {
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) {
      cookie = setCookie.split(';')[0];
      csrfToken = '';
    }
  }

  async function request(route, requestOptions = {}) {
    const { csrf = true, ...rest } = requestOptions;
    const headers = { ...(rest.headers || {}) };
    let body = rest.body;
    if (body && typeof body !== 'string' && !Buffer.isBuffer(body)) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const method = String(rest.method || 'GET').toUpperCase();
    if (csrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      if (!csrfToken) {
        const tokenHeaders = {};
        if (cookie) tokenHeaders.cookie = cookie;
        const tokenResponse = await fetch(`http://127.0.0.1:${server.address().port}/api/csrf`, {
          headers: tokenHeaders
        });
        updateCookie(tokenResponse);
        csrfToken = (await tokenResponse.json()).csrfToken;
      }
      headers['x-csrf-token'] = csrfToken;
    }
    if (cookie) headers.cookie = cookie;
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      ...rest,
      method,
      headers,
      body
    });
    updateCookie(response);
    const contentType = response.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await response.json() : null;
    return { response, data };
  }

  return {
    calls: fake.calls,
    config,
    database,
    request,
    async close() {
      app.locals.iconEventHub?.close?.();
      server.closeAllConnections?.();
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      app.locals.sessionStore.close();
      database.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
}

test('resolveWebAuthnContext rejects IP hosts and accepts a configured domain', () => {
  const ipRequest = {
    protocol: 'http',
    get: () => '127.0.0.1:3000'
  };
  assert.match(resolveWebAuthnContext(ipRequest, {
    webauthnRpId: '',
    webauthnOrigin: '',
    webauthnRpName: '个人导航'
  }).error, /IP/);

  const pinned = resolveWebAuthnContext(ipRequest, {
    webauthnRpId: 'home.example.com',
    webauthnOrigin: 'https://home.example.com',
    webauthnRpName: '个人导航'
  });
  assert.equal(pinned.rpId, 'home.example.com');
  assert.equal(pinned.origin, 'https://home.example.com');
});

test('registration and authentication options ask for a discoverable passkey', async () => {
  const service = createWebAuthnService();
  const userHandle = Buffer.from('my-home-user').toString('base64url');
  const registration = await service.createRegistrationOptions({
    rpId: 'localhost',
    rpName: '个人导航',
    userName: 'admin',
    userHandle,
    excludeCredentials: [],
    platformOnly: true
  });

  assert.equal(registration.rp.id, 'localhost');
  assert.equal(registration.user.id, userHandle);
  assert.equal(registration.user.name, 'admin');
  assert.equal(registration.authenticatorSelection.residentKey, 'required');
  assert.equal(registration.authenticatorSelection.requireResidentKey, true);
  assert.equal(registration.authenticatorSelection.userVerification, 'preferred');
  assert.equal(registration.authenticatorSelection.authenticatorAttachment, 'platform');

  const authentication = await service.createAuthenticationOptions({ rpId: 'localhost' });
  assert.deepEqual(authentication.allowCredentials, []);
  assert.equal(authentication.userVerification, 'preferred');
  assert.equal(authentication.rpId, 'localhost');
});

test('existing databases gain passkeys without dropping the admin user', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL,
      password_hash TEXT NOT NULL
    );
    INSERT INTO users (id, username, password_hash) VALUES (1, 'admin', 'hash');
  `);
  db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
  initializeSchema(db, SCHEMA_VERSION);

  const user = db.prepare('SELECT username, passkey_user_id FROM users WHERE id = 1').get();
  assert.equal(user.username, 'admin');
  assert.equal(user.passkey_user_id, null);
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'passkeys'").get().name,
    'passkeys'
  );
  db.close();
});

test('passkey login is unavailable until an administrator exists and on IP origins', async (t) => {
  const fresh = await startApp({}, { seedAdmin: false });
  t.after(fresh.close);
  const missing = await fresh.request('/api/passkey/login/options', { method: 'POST', body: {} });
  assert.equal(missing.response.status, 409);
  assert.equal(missing.data.setupRequired, true);

  const ipApp = await startApp({
    WEBAUTHN_RP_ID: '',
    WEBAUTHN_ORIGIN: ''
  });
  t.after(ipApp.close);
  const blocked = await ipApp.request('/api/passkey/login/options', { method: 'POST', body: {} });
  assert.equal(blocked.response.status, 400);
  assert.match(blocked.data.error, /IP/);
});

test('password login can register a passkey and a later passkey login opens a session', async (t) => {
  const app = await startApp({ LOGIN_MAX_FAILED_ATTEMPTS: '8' });
  t.after(app.close);
  const names = require('../../src/server/data/aaguid-names.json');
  const [aaguid, providerName] = Object.entries(names)[0];

  const loggedOut = await app.request('/api/passkey/register/options', { method: 'POST', body: {} });
  assert.equal(loggedOut.response.status, 401);

  const passwordLogin = await app.request('/api/login', {
    method: 'POST',
    body: { username: 'admin', password: 'correct-password' }
  });
  assert.equal(passwordLogin.response.status, 200);

  const conditional = await app.request('/api/passkey/register/options', {
    method: 'POST',
    body: { conditional: true }
  });
  assert.equal(conditional.response.status, 200);
  assert.equal(conditional.data.authenticatorSelection.authenticatorAttachment, 'platform');
  assert.equal(conditional.data.authenticatorSelection.residentKey, 'required');
  assert.equal(conditional.data.authenticatorSelection.userVerification, 'preferred');

  const saved = await app.request('/api/passkey/register/verify', {
    method: 'POST',
    headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)' },
    body: {
      id: credentialId,
      aaguid,
      response: { transports: ['internal', 'not-a-transport'] }
    }
  });
  assert.equal(saved.response.status, 201);
  assert.equal(saved.data.credential.name, providerName);
  assert.equal(saved.data.credential.publicKey, undefined);
  assert.deepEqual(saved.data.credential.transports, ['internal']);
  assert.equal(app.calls.some((call) => call[0] === 'verify-registration' && call[1].requireUserPresence === false && call[1].requireUserVerification === false), true);

  const listed = await app.request('/api/passkeys');
  assert.equal(listed.response.status, 200);
  assert.equal(listed.data.rpId, 'localhost');
  assert.equal(listed.data.credentials.length, 1);
  assert.equal(listed.data.credentials[0].name, providerName);
  assert.equal(Object.hasOwn(listed.data.credentials[0], 'publicKey'), false);

  const renamed = await app.request(`/api/passkeys/${encodeURIComponent(credentialId)}`, {
    method: 'PUT',
    body: { name: '办公室电脑' }
  });
  assert.equal(renamed.response.status, 200);
  assert.equal(renamed.data.credential.name, '办公室电脑');

  await app.request('/api/logout', { method: 'POST' });
  const options = await app.request('/api/passkey/login/options', { method: 'POST', body: {} });
  assert.equal(options.response.status, 200);
  assert.deepEqual(options.data.allowCredentials, []);
  assert.equal(options.data.userVerification, 'preferred');
  assert.equal(options.data.rpId, 'localhost');

  const mismatch = await app.request('/api/passkey/login/verify', {
    method: 'POST',
    body: { id: credentialId, response: { userHandle: 'aaaa' } }
  });
  assert.equal(mismatch.response.status, 401);

  const unknown = await app.request('/api/passkey/login/options', { method: 'POST', body: {} });
  assert.equal(unknown.response.status, 200);
  const missingCredential = await app.request('/api/passkey/login/verify', {
    method: 'POST',
    body: { id: Buffer.from('missing-passkey').toString('base64url') }
  });
  assert.equal(missingCredential.response.status, 404);

  const ready = await app.request('/api/passkey/login/options', { method: 'POST', body: {} });
  assert.equal(ready.response.status, 200);
  const authed = await app.request('/api/passkey/login/verify', {
    method: 'POST',
    body: { id: credentialId, response: { userHandle: listed.data.userId } }
  });
  assert.equal(authed.response.status, 200);
  assert.equal(authed.data.user.username, 'admin');
  assert.equal(app.calls.some((call) => call[0] === 'verify-authentication' && call[1].requireUserVerification === false), true);

  const replay = await app.request('/api/passkey/login/verify', {
    method: 'POST',
    body: { id: credentialId, response: { userHandle: listed.data.userId } }
  });
  assert.equal(replay.response.status, 400);

  const me = await app.request('/api/me');
  assert.equal(me.data.authenticated, true);
  const conditionalAfterPasskey = await app.request('/api/passkey/register/options', {
    method: 'POST',
    body: { conditional: true }
  });
  assert.equal(conditionalAfterPasskey.response.status, 403);

  const removed = await app.request(`/api/passkeys/${encodeURIComponent(credentialId)}`, { method: 'DELETE' });
  assert.equal(removed.response.status, 200);
  assert.deepEqual(removed.data.credentials, []);
});

test('zero AAGUID uses the device name instead of the provider registry', () => {
  const iphone = lookupPasskeyProvider('00000000-0000-0000-0000-000000000000', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)');
  assert.equal(iphone.name, 'iPhone 通行密钥');
  assert.equal(iphone.providerIcon, undefined);
  assert.equal(lookupPasskeyProvider('not-a-real-aaguid').name, '未知通行密钥提供方');
});
