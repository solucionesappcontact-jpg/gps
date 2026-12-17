const channelConfig = require('../../integrations/channelConfig');
const gateway = require('../../integrations/whatsappGateway');

// WhatsApp por HTTP, configurado como un «Gateway SMS» (método, codificación,
// autenticación, cabeceras y URL con %NUMBER% y %MESSAGE%). Es la misma
// configuración de Servidor → Canales (admin) o de Mi empresa (gerente).
// payload.tenant: gerente cuya API propia se usa (si la tiene activa).
const isEnabled = (payload) => channelConfig.whatsapp(payload?.tenant).enabled;

// payload: { text, tenant? }
async function send(phone, payload) {
    const { config } = channelConfig.whatsapp(payload?.tenant);
    const request = gateway.buildRequest(config, phone, payload.text || '');
    const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        const error = new Error(`WhatsApp respondió ${response.status}: ${text.slice(0, 200)}`);
        error.permanent = response.status >= 400 && response.status < 500 && response.status !== 429;
        throw error;
    }
    return true;
}

module.exports = { isEnabled, send };
