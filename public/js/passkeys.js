import './webauthn-polyfills.js';

export class PasskeyError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = 'PasskeyError';
        this.code = options.code || 'error';
        if (options.cause) this.cause = options.cause;
    }
}

let csrfToken = '';
let conditionalAbortController = new AbortController();
let explicitAbortController = new AbortController();
let ceremonyGeneration = 0;

export function resetPasskeySession() {
    csrfToken = '';
}

export function isValidBase64Url(value) {
    return typeof value === 'string'
        && value.length > 0
        && value.length % 4 !== 1
        && /^[A-Za-z0-9_-]+$/.test(value);
}

export function canOfferPasskeyLogin() {
    return Boolean(window.PublicKeyCredential && navigator.credentials?.get);
}

export async function canRegisterPasskey() {
    if (!window.PublicKeyCredential || !navigator.credentials?.create || !PublicKeyCredential.getClientCapabilities) {
        return false;
    }
    try {
        const capabilities = await PublicKeyCredential.getClientCapabilities();
        const platform = capabilities.passkeyPlatformAuthenticator
            || (capabilities.passkeyPlatformAuthenticator == null && capabilities.userVerifyingPlatformAuthenticator);
        return Boolean(platform && capabilities.conditionalGet);
    } catch {
        return false;
    }
}

export function abortConditionalPasskey() {
    ceremonyGeneration += 1;
    conditionalAbortController.abort();
    conditionalAbortController = new AbortController();
}

async function getCsrfToken() {
    if (csrfToken) return csrfToken;
    let response;
    try {
        response = await fetch('/api/csrf', {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        });
    } catch (error) {
        throw new PasskeyError('无法连接到服务器，请确认 Node 服务已启动', { cause: error });
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.csrfToken) {
        throw new PasskeyError(data?.error || '无法获取安全令牌');
    }
    csrfToken = data.csrfToken;
    return csrfToken;
}

async function requestJson(path, options = {}, attempt = 0) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = {
        Accept: 'application/json',
        ...(options.headers || {})
    };
    if (method !== 'GET' && method !== 'HEAD') {
        headers['X-CSRF-Token'] = await getCsrfToken();
        if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    }

    let response;
    try {
        response = await fetch(path, {
            method,
            credentials: 'same-origin',
            headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
            signal: options.signal
        });
    } catch (error) {
        throw new PasskeyError('无法连接到服务器，请确认 Node 服务已启动', { cause: error });
    }

    const data = await response.json().catch(() => null);
    if (response.status === 403 && attempt < 1 && /CSRF|安全令牌|请求来源/.test(data?.error || '')) {
        csrfToken = '';
        return requestJson(path, options, attempt + 1);
    }
    return { response, data };
}

async function signalUnknownCredential(rpId, credentialId) {
    if (!window.PublicKeyCredential?.signalUnknownCredential) return;
    if (!rpId || !isValidBase64Url(credentialId)) return;
    try {
        await PublicKeyCredential.signalUnknownCredential({
            rpId,
            credentialId
        });
    } catch (error) {
        console.warn('signalUnknownCredential sync warning:', error);
    }
}

export async function syncAcceptedCredentials(rpId, userId, credentials) {
    if (!window.PublicKeyCredential?.signalAllAcceptedCredentials) return;
    const credentialIds = (credentials || []).map((credential) => credential.id);
    if (!rpId || !isValidBase64Url(userId) || !credentialIds.every(isValidBase64Url)) {
        console.warn('SignalAllAcceptedCredentials skipped: server rpId and valid unpadded Base64URL userId and credential IDs are required.');
        return;
    }
    try {
        await PublicKeyCredential.signalAllAcceptedCredentials({
            rpId,
            userId,
            allAcceptedCredentialIds: credentialIds
        });
    } catch (error) {
        console.warn('SignalAllAcceptedCredentials sync warning:', error);
    }
}

export async function signalCurrentUserDetails({ rpId, userId, name, displayName }) {
    if (!window.PublicKeyCredential?.signalCurrentUserDetails) return;
    if (!rpId || !isValidBase64Url(userId)) {
        console.warn('SignalCurrentUserDetails skipped: server rpId and valid unpadded Base64URL userId are required.');
        return;
    }
    try {
        await PublicKeyCredential.signalCurrentUserDetails({
            rpId,
            userId,
            name,
            displayName
        });
    } catch (error) {
        console.warn('SignalCurrentUserDetails sync warning:', error);
    }
}

function securityMessage() {
    return '当前访问地址不能使用通行密钥。请用 localhost 或域名打开这个站点。';
}

async function verifyAssertion(encoded, publicKey) {
    const { response, data } = await requestJson('/api/passkey/login/verify', {
        method: 'POST',
        body: encoded
    });
    if (!response.ok && response.status === 404) {
        await signalUnknownCredential(publicKey.rpId, encoded.id);
        throw new PasskeyError(data?.error || '通行密钥不存在');
    }
    if (!response.ok) throw new PasskeyError(data?.error || '通行密钥登录失败');
    return data;
}

export async function startConditionalPasskeyLogin({ onSuccess, onError } = {}) {
    if (!canOfferPasskeyLogin() || !PublicKeyCredential.getClientCapabilities) return;
    let capabilities;
    try {
        capabilities = await PublicKeyCredential.getClientCapabilities();
    } catch {
        return;
    }
    if (capabilities.conditionalGet !== true) return;

    const generation = ceremonyGeneration;
    const signal = conditionalAbortController.signal;
    let optionsJSON;
    try {
        const { response, data } = await requestJson('/api/passkey/login/options', {
            method: 'POST',
            body: {}
        });
        if (!response.ok) return;
        optionsJSON = data;
    } catch {
        return;
    }
    if (generation !== ceremonyGeneration || signal.aborted) return;

    let publicKey;
    try {
        publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(optionsJSON);
    } catch {
        return;
    }

    try {
        const credential = await navigator.credentials.get({
            publicKey,
            signal,
            mediation: 'conditional'
        });
        if (generation !== ceremonyGeneration || !credential) return;
        const encoded = credential.toJSON();
        try {
            const data = await verifyAssertion(encoded, publicKey);
            onSuccess?.(data);
        } catch (error) {
            onError?.(error instanceof PasskeyError ? error : new PasskeyError('通行密钥登录失败', { cause: error }));
        }
    } catch (error) {
        if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') return;
        console.error('Unexpected conditional get error:', error);
    }
}

export async function authenticateWithPasskey() {
    abortConditionalPasskey();
    explicitAbortController.abort();
    explicitAbortController = new AbortController();
    const signal = explicitAbortController.signal;

    const { response, data } = await requestJson('/api/passkey/login/options', {
        method: 'POST',
        body: {}
    });
    if (!response.ok) throw new PasskeyError(data?.error || '无法开始通行密钥登录');
    const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(data);

    let credential;
    try {
        credential = await navigator.credentials.get({ publicKey, signal });
    } catch (error) {
        if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') {
            throw new PasskeyError('', { code: 'cancel', cause: error });
        }
        if (error?.name === 'SecurityError') {
            throw new PasskeyError(securityMessage(), { code: 'security', cause: error });
        }
        throw new PasskeyError('通行密钥登录失败', { cause: error });
    }

    return verifyAssertion(credential.toJSON(), publicKey);
}

async function verifyRegistration(credential, publicKey) {
    const encoded = credential.toJSON();
    let signaled = false;
    try {
        const { response, data } = await requestJson('/api/passkey/register/verify', {
            method: 'POST',
            body: encoded
        });
        if (!response.ok) {
            signaled = true;
            await signalUnknownCredential(publicKey.rp.id, encoded.id);
            throw new PasskeyError(data?.error || '通行密钥没有保存成功');
        }
        return data;
    } catch (error) {
        if (!signaled) await signalUnknownCredential(publicKey.rp.id, encoded.id);
        if (error instanceof PasskeyError) throw error;
        throw new PasskeyError('无法连接到服务器，请确认 Node 服务已启动', { cause: error });
    }
}

export async function createPasskeyAfterPasswordLogin() {
    if (!window.PublicKeyCredential?.getClientCapabilities) return;
    let capabilities;
    try {
        capabilities = await PublicKeyCredential.getClientCapabilities();
    } catch {
        return;
    }
    if (capabilities.conditionalCreate !== true) return;

    abortConditionalPasskey();
    const generation = ceremonyGeneration;
    const signal = conditionalAbortController.signal;
    resetPasskeySession();

    let optionsJSON;
    try {
        const { response, data } = await requestJson('/api/passkey/register/options', {
            method: 'POST',
            body: { conditional: true },
            signal
        });
        if (generation !== ceremonyGeneration || signal.aborted || !response.ok) return;
        optionsJSON = data;
    } catch {
        return;
    }

    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(optionsJSON);
    let credential;
    try {
        credential = await navigator.credentials.create({
            publicKey,
            mediation: 'conditional',
            signal
        });
    } catch (error) {
        if (['InvalidStateError', 'NotAllowedError', 'AbortError'].includes(error?.name)) return;
        console.error('Unexpected conditional create error:', error);
        return;
    }
    if (generation !== ceremonyGeneration || signal.aborted || !credential) return;

    try {
        await verifyRegistration(credential, publicKey);
    } catch (error) {
        if (!(error instanceof PasskeyError)) {
            console.error('Unexpected conditional create error:', error);
        }
    }
}

export async function registerPasskey() {
    abortConditionalPasskey();
    if (!(await canRegisterPasskey())) {
        throw new PasskeyError('当前浏览器不能创建通行密钥');
    }
    const { response, data } = await requestJson('/api/passkey/register/options', {
        method: 'POST',
        body: {}
    });
    if (!response.ok) throw new PasskeyError(data?.error || '无法创建通行密钥');
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(data);

    let credential;
    try {
        credential = await navigator.credentials.create({ publicKey });
    } catch (error) {
        if (error?.name === 'InvalidStateError') {
            throw new PasskeyError('这台设备已经有这个账号的通行密钥');
        }
        if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') {
            throw new PasskeyError('', { code: 'cancel', cause: error });
        }
        if (error?.name === 'SecurityError') {
            throw new PasskeyError(securityMessage(), { code: 'security', cause: error });
        }
        throw new PasskeyError('创建通行密钥失败', { cause: error });
    }

    return verifyRegistration(credential, publicKey);
}

export async function listPasskeys() {
    const { response, data } = await requestJson('/api/passkeys');
    if (!response.ok) throw new PasskeyError(data?.error || '无法读取通行密钥');
    return data;
}

export async function renamePasskey(id, name) {
    const { response, data } = await requestJson(`/api/passkeys/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: { name }
    });
    if (!response.ok) throw new PasskeyError(data?.error || '重命名失败');
    return data;
}

export async function deletePasskey(id) {
    const { response, data } = await requestJson(`/api/passkeys/${encodeURIComponent(id)}`, {
        method: 'DELETE'
    });
    if (!response.ok) throw new PasskeyError(data?.error || '删除失败');
    return data;
}
