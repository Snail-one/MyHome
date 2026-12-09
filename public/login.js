import {
    PasskeyError,
    abortConditionalPasskey,
    authenticateWithPasskey,
    canOfferPasskeyLogin,
    startConditionalPasskeyLogin
} from './js/passkeys.js';

const PASSKEY_CONDITIONAL_CREATE_KEY = 'my-home-passkey-conditional-create';

const loginForm = document.getElementById('login-form');
const loginError = document.getElementById('login-error');
const authTitle = document.getElementById('auth-title');
const authSubtitle = document.getElementById('auth-subtitle');
const authSubmit = document.getElementById('auth-submit');
const passwordInput = document.getElementById('login-password');
const confirmGroup = document.getElementById('register-confirm-group');
const confirmInput = document.getElementById('register-password-confirm');
const passkeyButton = document.getElementById('passkey-login');
const passkeyDivider = document.getElementById('passkey-divider');
let setupMode = false;
let csrfToken = '';
let csrfTokenPromise = null;
let passkeyCompleted = false;

const reason = new URLSearchParams(window.location.search).get('reason');
if (reason && loginError) {
    loginError.textContent = reason;
}

function setPasskeyUiVisible(visible) {
    if (passkeyButton) passkeyButton.hidden = !visible;
    if (passkeyDivider) passkeyDivider.hidden = !visible;
}

async function getCsrfToken() {
    if (csrfToken) return csrfToken;
    if (!csrfTokenPromise) {
        csrfTokenPromise = fetch('/api/csrf', {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
        })
            .then(async response => {
                const contentType = response.headers.get('content-type') || '';
                const data = contentType.includes('application/json') ? await response.json() : null;
                if (!response.ok || !data?.csrfToken) {
                    throw new Error(data?.error || '无法获取安全令牌');
                }
                csrfToken = data.csrfToken;
                return csrfToken;
            })
            .finally(() => {
                csrfTokenPromise = null;
            });
    }
    return csrfTokenPromise;
}

async function apiRequest(path, body) {
    const token = await getCsrfToken();
    let response;
    try {
        response = await fetch(path, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                'Content-Type': 'application/json',
                'X-CSRF-Token': token
            },
            body: JSON.stringify(body)
        });
    } catch {
        throw new Error('无法连接到服务器，请确认 Node 服务已启动');
    }

    const contentType = response.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await response.json() : null;
    if (!response.ok) {
        throw new Error(data?.error || '登录失败，请重试');
    }

    return data;
}

async function loadSetupState() {
    let response;
    try {
        response = await fetch('/api/me', {
            credentials: 'same-origin'
        });
    } catch {
        return;
    }

    const contentType = response.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await response.json() : null;
    if (!response.ok || !data?.setupRequired) return;

    setupMode = true;
    if (authTitle) authTitle.textContent = '创建管理员账号';
    if (authSubtitle) authSubtitle.textContent = '首次部署，请先设置管理员账号';
    if (authSubmit) authSubmit.textContent = '创建并进入';
    if (passwordInput) passwordInput.autocomplete = 'new-password';
    if (confirmGroup) confirmGroup.hidden = false;
    if (confirmInput) confirmInput.required = true;
}

function beginConditionalPasskeyLogin() {
    if (setupMode || passkeyCompleted || !canOfferPasskeyLogin()) return;
    startConditionalPasskeyLogin({
        onSuccess() {
            passkeyCompleted = true;
            window.location.replace('/');
        },
        onError(error) {
            if (loginError && error?.message) loginError.textContent = error.message;
        }
    });
}

loginForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (passkeyCompleted) return;

    const submitBtn = loginForm.querySelector('button[type="submit"]');
    const username = document.getElementById('login-username').value.trim();
    const password = document.getElementById('login-password').value;
    const passwordConfirm = confirmInput?.value || '';

    if (loginError) loginError.textContent = '';
    if (setupMode && password !== passwordConfirm) {
        if (loginError) loginError.textContent = '两次输入的密码不一致';
        return;
    }

    abortConditionalPasskey();
    if (submitBtn) submitBtn.disabled = true;
    if (passkeyButton) passkeyButton.disabled = true;

    try {
        await apiRequest(setupMode ? '/api/setup/register' : '/api/login', { username, password });
        try {
            sessionStorage.setItem(PASSKEY_CONDITIONAL_CREATE_KEY, '1');
        } catch {
            // Private browsing can reject storage; password login still continues.
        }
        window.location.replace('/');
    } catch (error) {
        if (loginError) loginError.textContent = error.message;
        beginConditionalPasskeyLogin();
    } finally {
        if (submitBtn) submitBtn.disabled = false;
        if (passkeyButton) passkeyButton.disabled = false;
    }
});

passkeyButton?.addEventListener('click', async () => {
    if (passkeyCompleted || setupMode) return;
    if (loginError) loginError.textContent = '';
    passkeyButton.disabled = true;
    try {
        await authenticateWithPasskey();
        passkeyCompleted = true;
        window.location.replace('/');
    } catch (error) {
        if (error instanceof PasskeyError && error.code === 'cancel') {
            beginConditionalPasskeyLogin();
            return;
        }
        if (loginError) loginError.textContent = error.message || '通行密钥登录失败';
        beginConditionalPasskeyLogin();
    } finally {
        if (!passkeyCompleted) passkeyButton.disabled = false;
    }
});

await loadSetupState();
setPasskeyUiVisible(!setupMode && canOfferPasskeyLogin());
beginConditionalPasskeyLogin();
