const express = require('express');

const { lookupPasskeyProvider } = require('../services/aaguid');
const { sendLoginLockedResponse } = require('../services/loginLimiter');
const { establishSession } = require('./auth');
const {
  MAX_PASSKEYS,
  clearCeremony,
  hasRecentPasswordLogin,
  readCeremony,
  resolveWebAuthnContext,
  writeCeremony
} = require('../services/webauthn');

const PASSKEY_NAME_MAX_LENGTH = 80;

function isBase64Url(value, maxLength) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && value.length % 4 !== 1
    && /^[A-Za-z0-9_-]+$/.test(value);
}

function passkeyProfile(req, deps) {
  const context = resolveWebAuthnContext(req, deps.config);
  if (context.error) return { context };
  return {
    context,
    rpId: context.rpId,
    userId: deps.stores.users.ensurePasskeyUserId()
  };
}

function publicPasskeyBody(req, deps, extra = {}) {
  const profile = passkeyProfile(req, deps);
  if (profile.context.error) {
    return extra;
  }
  return {
    ...extra,
    rpId: profile.rpId,
    userId: profile.userId,
    credentials: deps.stores.passkeys.list()
  };
}

function validatePasskeyName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) return { error: '请填写通行密钥名称' };
  if (name.length > PASSKEY_NAME_MAX_LENGTH) {
    return { error: `通行密钥名称不能超过 ${PASSKEY_NAME_MAX_LENGTH} 个字符` };
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) return { error: '通行密钥名称包含无效字符' };
  return { value: name };
}

function requireWebAuthnContext(req, res, deps) {
  const context = resolveWebAuthnContext(req, deps.config);
  if (context.error) {
    res.status(400).json({ error: context.error });
    return null;
  }
  return context;
}

function rejectLockedLogin(req, res, deps) {
  const limiter = deps.limiter;
  if (!limiter) return false;
  const attemptKey = limiter.getKey(req);
  const activeAttemptState = limiter.getActiveState(attemptKey);
  if (activeAttemptState?.lockedUntil > Date.now()) {
    sendLoginLockedResponse(res, limiter, activeAttemptState);
    return true;
  }
  return false;
}

function recordLoginFailure(req, res, deps) {
  const limiter = deps.limiter;
  if (!limiter) {
    res.status(401).json({ error: '通行密钥校验失败' });
    return;
  }
  const failedState = limiter.recordFailure(limiter.getKey(req));
  if (failedState.lockedUntil > Date.now()) {
    sendLoginLockedResponse(res, limiter, failedState);
    return;
  }
  res.status(401).json({ error: '通行密钥校验失败' });
}

function createPasskeyRouter(deps) {
  const { auth, stores, webauthn } = deps;
  const router = express.Router();

  router.get('/passkeys', auth.requireAuth, (req, res) => {
    const context = requireWebAuthnContext(req, res, deps);
    if (!context) return;
    res.json({
      rpId: context.rpId,
      userId: stores.users.ensurePasskeyUserId(),
      credentials: stores.passkeys.list()
    });
  });

  router.put('/passkeys/:id', auth.requireAuth, (req, res) => {
    const id = req.params.id;
    if (!isBase64Url(id, 512)) {
      res.status(400).json({ error: '通行密钥不存在' });
      return;
    }
    const nameResult = validatePasskeyName(req.body?.name);
    if (nameResult.error) {
      res.status(400).json({ error: nameResult.error });
      return;
    }
    const credential = stores.passkeys.rename(id, nameResult.value);
    if (!credential) {
      res.status(404).json({ error: '通行密钥不存在' });
      return;
    }
    res.json(publicPasskeyBody(req, deps, { credential }));
  });

  router.delete('/passkeys/:id', auth.requireAuth, (req, res) => {
    const id = req.params.id;
    if (!isBase64Url(id, 512) || !stores.passkeys.delete(id)) {
      res.status(404).json({ error: '通行密钥不存在' });
      return;
    }
    res.json(publicPasskeyBody(req, deps, { ok: true }));
  });

  router.post('/passkey/register/options', auth.requireAuth, async (req, res) => {
    const context = requireWebAuthnContext(req, res, deps);
    if (!context) return;

    const conditional = req.body?.conditional === true;
    if (conditional && !hasRecentPasswordLogin(req.session)) {
      res.status(403).json({ error: '请先使用密码登录后再创建通行密钥' });
      return;
    }
    if (stores.passkeys.count() >= MAX_PASSKEYS) {
      res.status(400).json({ error: `最多保存 ${MAX_PASSKEYS} 个通行密钥` });
      return;
    }

    const user = stores.users.findAdmin();
    if (!user) {
      res.status(404).json({ error: '管理员账号不存在' });
      return;
    }

    const userHandle = stores.users.ensurePasskeyUserId();
    const platformOnly = conditional || req.body?.promotion === true;
    try {
      const options = await webauthn.createRegistrationOptions({
        rpId: context.rpId,
        rpName: context.rpName,
        userName: user.username,
        userHandle,
        excludeCredentials: stores.passkeys.list().map((credential) => ({
          id: credential.id,
          transports: credential.transports
        })),
        platformOnly
      });
      writeCeremony(req.session, {
        type: 'registration',
        challenge: options.challenge,
        conditional
      });
      res.json(options);
    } catch (error) {
      const message = error.message === '通行密钥用户标识无效' ? error.message : '无法创建通行密钥';
      res.status(400).json({ error: message });
    }
  });

  router.post('/passkey/register/verify', auth.requireAuth, async (req, res) => {
    const context = requireWebAuthnContext(req, res, deps);
    if (!context) return;

    const ceremony = readCeremony(req.session, 'registration');
    clearCeremony(req.session);
    if (!ceremony) {
      res.status(400).json({ error: '通行密钥注册已过期，请重试' });
      return;
    }
    if (!isBase64Url(req.body?.id, 512)) {
      res.status(400).json({ error: '通行密钥校验失败' });
      return;
    }
    if (stores.passkeys.findById(req.body.id)) {
      res.status(409).json({ error: '这台设备已经登记过通行密钥' });
      return;
    }
    if (stores.passkeys.count() >= MAX_PASSKEYS) {
      res.status(400).json({ error: `最多保存 ${MAX_PASSKEYS} 个通行密钥` });
      return;
    }

    let verification;
    try {
      verification = await webauthn.verifyRegistration({
        response: req.body,
        expectedChallenge: ceremony.challenge,
        expectedOrigin: context.origin,
        expectedRPID: context.rpId,
        requireUserPresence: !ceremony.conditional
      });
    } catch {
      res.status(401).json({ error: '通行密钥校验失败' });
      return;
    }

    if (!verification?.verified || !verification.registrationInfo?.credential) {
      res.status(401).json({ error: '通行密钥校验失败' });
      return;
    }

    const registered = verification.registrationInfo;
    const credentialId = registered.credential.id;
    if (!isBase64Url(credentialId, 512) || stores.passkeys.findById(credentialId)) {
      res.status(409).json({ error: '这台设备已经登记过通行密钥' });
      return;
    }

    const provider = lookupPasskeyProvider(registered.aaguid, req.get('user-agent'));
    try {
      stores.passkeys.insert({
        id: credentialId,
        publicKey: webauthn.encodePublicKey(registered.credential.publicKey),
        counter: Number(registered.credential.counter) || 0,
        credentialDeviceType: registered.credentialDeviceType || 'singleDevice',
        credentialBackedUp: Boolean(registered.credentialBackedUp),
        transports: registered.credential.transports || req.body?.response?.transports || [],
        aaguid: provider.aaguid,
        name: provider.name,
        providerIcon: provider.providerIcon || null,
        createdAt: Date.now()
      });
    } catch (error) {
      if (String(error.code || '').startsWith('SQLITE_CONSTRAINT')) {
        res.status(409).json({ error: '这台设备已经登记过通行密钥' });
        return;
      }
      throw error;
    }

    const saved = stores.passkeys.findById(credentialId);
    res.status(201).json(publicPasskeyBody(req, deps, {
      credential: saved ? {
        id: saved.id,
        name: saved.name,
        aaguid: saved.aaguid,
        providerIcon: saved.provider_icon || null,
        registeredAt: Number(saved.created_at),
        lastUsedAt: null,
        credentialDeviceType: saved.credential_device_type,
        credentialBackedUp: Boolean(saved.credential_backed_up),
        transports: saved.transports
      } : null
    }));
  });

  router.post('/passkey/login/options', async (req, res) => {
    if (rejectLockedLogin(req, res, deps)) return;
    if (!stores.users.findAdmin()) {
      res.status(409).json({ error: '请先创建管理员账号', setupRequired: true });
      return;
    }
    const context = requireWebAuthnContext(req, res, deps);
    if (!context) return;

    try {
      const options = await webauthn.createAuthenticationOptions({ rpId: context.rpId });
      writeCeremony(req.session, {
        type: 'authentication',
        challenge: options.challenge
      });
      res.json(options);
    } catch {
      res.status(400).json({ error: '无法开始通行密钥登录' });
    }
  });

  router.post('/passkey/login/verify', async (req, res) => {
    if (rejectLockedLogin(req, res, deps)) return;
    const admin = stores.users.findAdmin();
    if (!admin) {
      res.status(409).json({ error: '请先创建管理员账号', setupRequired: true });
      return;
    }
    const context = requireWebAuthnContext(req, res, deps);
    if (!context) return;

    const ceremony = readCeremony(req.session, 'authentication');
    clearCeremony(req.session);
    if (!ceremony) {
      res.status(400).json({ error: '通行密钥登录已过期，请重试' });
      return;
    }

    const credentialId = req.body?.id;
    if (!isBase64Url(credentialId, 512)) {
      recordLoginFailure(req, res, deps);
      return;
    }

    const stored = stores.passkeys.findById(credentialId);
    if (!stored) {
      if (deps.limiter) deps.limiter.recordFailure(deps.limiter.getKey(req));
      res.status(404).json({ error: '通行密钥不存在' });
      return;
    }

    const userHandle = req.body?.response?.userHandle;
    if (userHandle && userHandle !== stores.users.ensurePasskeyUserId()) {
      recordLoginFailure(req, res, deps);
      return;
    }

    let verification;
    try {
      verification = await webauthn.verifyAuthentication({
        response: req.body,
        expectedChallenge: ceremony.challenge,
        expectedOrigin: context.origin,
        expectedRPID: context.rpId,
        credential: {
          id: stored.id,
          publicKey: webauthn.decodePublicKey(stored.public_key),
          counter: stored.counter,
          transports: stored.transports
        }
      });
    } catch {
      recordLoginFailure(req, res, deps);
      return;
    }

    if (!verification?.verified) {
      recordLoginFailure(req, res, deps);
      return;
    }

    const info = verification.authenticationInfo || {};
    stores.passkeys.recordUse(stored.id, {
      counter: Number(info.newCounter) || 0,
      credentialDeviceType: info.credentialDeviceType || stored.credential_device_type,
      credentialBackedUp: Boolean(info.credentialBackedUp)
    });
    if (deps.limiter) deps.limiter.clear(deps.limiter.getKey(req));
    establishSession(req, res, deps, admin, 200, stores.users.getSessionVersion());
  });

  return router;
}

module.exports = {
  createPasskeyRouter,
  isBase64Url,
  passkeyProfile,
  validatePasskeyName
};
