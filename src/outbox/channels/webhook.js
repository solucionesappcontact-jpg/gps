const crypto = require('crypto');
const { assertPublicUrl } = require('../../modules/webhooks/safeUrl');

// Webhook: envía la alerta como JSON (POST) a la dirección que configuró el
// usuario. Firma: X-Velozatech-Signature = sha256=<HMAC-SHA256 del cuerpo con
// el secreto de esa alerta>, para que el receptor compruebe que viene de aquí.
const isEnabled = () => true;

// recipient = URL · payload: { secret, event, body }
async function send(url, payload) {
    await assertPublicUrl(url);
    const body = JSON.stringify(payload.body || {});
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto.createHmac('sha256', String(payload.secret || '')).update(body).digest('hex');
    const response = await fetch(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Velozatech-Webhook/1.0',
            'X-Velozatech-Event': String(payload.event || 'alert'),
            'X-Velozatech-Timestamp': timestamp,
            'X-Velozatech-Signature': `sha256=${signature}`,
        },
        body,
        signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
        const error = new Error(`El webhook respondió ${response.status}`);
        error.permanent = response.status >= 300 && response.status < 500 && ![408, 429].includes(response.status);
        throw error;
    }
    return true;
}

module.exports = { isEnabled, send };
