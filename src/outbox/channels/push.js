const crypto = require('crypto');
const channelConfig = require('../../integrations/channelConfig');

// Push con la MISMA cuenta de servicio de Firebase que usa Traccar
// (Servidor → Canales). Se envía al token del celular del usuario
// (atributo notificationTokens, el mismo que guarda la app).
const isEnabled = () => channelConfig.push().enabled;

const b64url = (value) => Buffer.from(value).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

let tokenCache = { key: null, token: null, expires: 0 };

async function accessToken(account) {
    if (tokenCache.key === account.client_email && tokenCache.token && Date.now() < tokenCache.expires) return tokenCache.token;
    const now = Math.floor(Date.now() / 1000);
    const tokenUri = account.token_uri || 'https://oauth2.googleapis.com/token';
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({
        iss: account.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: tokenUri,
        iat: now,
        exp: now + 3600,
    }));
    const signature = crypto.createSign('RSA-SHA256').update(`${header}.${claims}`).sign(account.private_key);
    const assertion = `${header}.${claims}.${b64url(signature)}`;
    const response = await fetch(tokenUri, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
        signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) throw new Error(`Firebase no dio acceso: ${data.error_description || data.error || response.status}`);
    tokenCache = { key: account.client_email, token: data.access_token, expires: Date.now() + (Number(data.expires_in || 3600) - 120) * 1000 };
    return data.access_token;
}

// payload: { title, body, data? }
async function send(deviceToken, payload) {
    const { account } = channelConfig.push();
    const token = await accessToken(account);
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
            message: {
                token: deviceToken,
                notification: { title: payload.title || '', body: payload.body || '' },
                data: Object.fromEntries(Object.entries(payload.data || {}).map(([k, v]) => [k, String(v)])),
                android: { priority: 'high', notification: { sound: 'default' } },
                apns: { payload: { aps: { sound: 'default' } } },
            },
        }),
        signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        const status = data?.error?.status || response.status;
        const error = new Error(`Firebase respondió ${status}: ${data?.error?.message || ''}`.trim());
        // token del celular viejo o inválido: no sirve reintentar
        error.permanent = ['NOT_FOUND', 'UNREGISTERED', 'INVALID_ARGUMENT'].includes(status) || response.status === 404;
        throw error;
    }
    return true;
}

module.exports = { isEnabled, send };
