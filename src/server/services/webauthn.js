const net = require('net');

const {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse
} = require('@simplewebauthn/server');
const { isoBase64URL } = require('@simplewebauthn/server/helpers');

const USER_VERIFICATION = 'preferred';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const PASSWORD_LOGIN_MAX_AGE_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 20;

function resolveWebAuthnContext(req, config) {
  const configuredOrigin = String(config.webauthnOrigin || '').trim();
  let origin = '';
  if (configuredOrigin) {
    let url;
    try {
      url = new URL(configuredOrigin);
    } catch {
      return { error: 'WEBAUTHN_ORIGIN 不是合法网址' };
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (url.pathname && url.pathname !== '/') || url.search || url.hash) {
      return { error: 'WEBAUTHN_ORIGIN 只能包含协议、主机和端口' };
    }
    origin = url.origin;
  } else {
    origin = `${req.protocol}://${req.get('host')}`;
  }

  let rpId = String(config.webauthnRpId || '').trim();
  if (!rpId) {
    try {
      rpId = new URL(origin).hostname;
    } catch {
      return { error: '通行密钥站点地址无效' };
    }
  }

  if (!rpId || rpId.includes('://') || rpId.includes('/') || rpId.includes(':') || net.isIP(rpId)) {
    return { error: '通行密钥需要通过 localhost 或域名访问，不能使用 IP 地址' };
  }

  let originHost = '';
  try {
    originHost = new URL(origin).hostname;
  } catch {
    return { error: '通行密钥站点地址无效' };
  }
  if (net.isIP(originHost)) {
    return { error: '通行密钥需要通过 localhost 或域名访问，不能使用 IP 地址' };
  }
  if (originHost !== rpId && !originHost.endsWith(`.${rpId}`)) {
    return { error: '通行密钥域名和当前访问地址不一致' };
  }

  return {
    origin,
    rpId,
    rpName: config.webauthnRpName || '个人导航'
  };
}

function hasRecentPasswordLogin(session, now = Date.now()) {
  const at = Number(session?.passwordLoginAt);
  return Number.isFinite(at) && now >= at && now - at <= PASSWORD_LOGIN_MAX_AGE_MS;
}

function readCeremony(session, type, now = Date.now()) {
  const ceremony = session?.passkeyCeremony;
  if (!ceremony || ceremony.type !== type) return null;
  if (typeof ceremony.challenge !== 'string' || !ceremony.challenge) return null;
  if (!Number.isFinite(ceremony.expiresAt) || ceremony.expiresAt <= now) return null;
  return ceremony;
}

function writeCeremony(session, ceremony) {
  session.passkeyCeremony = {
    ...ceremony,
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
    userVerification: USER_VERIFICATION
  };
}

function clearCeremony(session) {
  if (session) session.passkeyCeremony = null;
}

function userHandleBytes(passkeyUserId) {
  if (!isoBase64URL.isBase64URL(passkeyUserId)) {
    throw new Error('通行密钥用户标识无效');
  }
  return isoBase64URL.toBuffer(passkeyUserId);
}

function createWebAuthnService(options = {}) {
  const lib = options.lib || {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse
  };

  return {
    async createRegistrationOptions({ rpId, rpName, userName, userHandle, excludeCredentials, platformOnly }) {
      const selection = {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: USER_VERIFICATION
      };
      if (platformOnly) selection.authenticatorAttachment = 'platform';

      const generated = await lib.generateRegistrationOptions({
        rpName,
        rpID: rpId,
        userName,
        userDisplayName: userName,
        userID: userHandleBytes(userHandle),
        attestationType: 'none',
        excludeCredentials,
        authenticatorSelection: selection
      });

      generated.authenticatorSelection = {
        ...generated.authenticatorSelection,
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: USER_VERIFICATION
      };
      if (platformOnly) generated.authenticatorSelection.authenticatorAttachment = 'platform';
      else delete generated.authenticatorSelection.authenticatorAttachment;
      return generated;
    },

    async verifyRegistration({ response, expectedChallenge, expectedOrigin, expectedRPID, requireUserPresence }) {
      return lib.verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin,
        expectedRPID,
        requireUserPresence,
        requireUserVerification: false
      });
    },

    async createAuthenticationOptions({ rpId }) {
      const generated = await lib.generateAuthenticationOptions({
        rpID: rpId,
        allowCredentials: [],
        userVerification: USER_VERIFICATION
      });
      generated.allowCredentials = [];
      generated.userVerification = USER_VERIFICATION;
      generated.rpId = rpId;
      return generated;
    },

    async verifyAuthentication({ response, expectedChallenge, expectedOrigin, expectedRPID, credential }) {
      return lib.verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin,
        expectedRPID,
        credential,
        requireUserVerification: false
      });
    },

    encodePublicKey(bytes) {
      return isoBase64URL.fromBuffer(bytes);
    },

    decodePublicKey(value) {
      return isoBase64URL.toBuffer(value);
    }
  };
}

module.exports = {
  CHALLENGE_TTL_MS,
  MAX_PASSKEYS,
  PASSWORD_LOGIN_MAX_AGE_MS,
  USER_VERIFICATION,
  clearCeremony,
  createWebAuthnService,
  hasRecentPasswordLogin,
  readCeremony,
  resolveWebAuthnContext,
  userHandleBytes,
  writeCeremony
};
