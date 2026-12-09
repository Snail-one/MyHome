const names = require('../data/aaguid-names.json');

const ZERO_AAGUID = '00000000-0000-0000-0000-000000000000';

function fallbackPasskeyName(userAgent) {
  const ua = String(userAgent || '');
  if (/iPhone/.test(ua)) return 'iPhone 通行密钥';
  if (/iPad/.test(ua)) return 'iPad 通行密钥';
  if (/Android/.test(ua)) return 'Android 通行密钥';
  if (/Windows/.test(ua)) return 'Windows 通行密钥';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Mac 通行密钥';
  return '未知通行密钥提供方';
}

function lookupPasskeyProvider(aaguid, userAgent = '') {
  const id = String(aaguid || '').toLowerCase();
  if (!id || id === ZERO_AAGUID) {
    return {
      aaguid: ZERO_AAGUID,
      name: fallbackPasskeyName(userAgent),
      providerIcon: undefined
    };
  }

  return {
    aaguid: id,
    name: names[id] || '未知通行密钥提供方',
    providerIcon: undefined
  };
}

module.exports = {
  ZERO_AAGUID,
  fallbackPasskeyName,
  lookupPasskeyProvider
};
