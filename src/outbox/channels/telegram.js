const channelConfig = require('../../integrations/channelConfig');

// Bot: el configurado en Servidor → Canales (traccar.xml) o, si no hay, el de .env.
// payload.tenant: gerente cuyo bot propio se usa (si lo tiene activo).
const isEnabled = (payload) => channelConfig.telegram(payload?.tenant).enabled;

// payload: { text, button?: { text, url } }
async function send(chatId, payload) {
    const { token, apiUrl } = channelConfig.telegram(payload?.tenant);
    const body = {
        chat_id: chatId,
        text: payload.text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
    };

    if (payload.button?.text && payload.button?.url) {
        body.reply_markup = {
            inline_keyboard: [[{ text: payload.button.text, url: payload.button.url }]],
        };
    }

    const response = await fetch(`${apiUrl}/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok || !data.ok) {
        const error = new Error(data.description || `Telegram respondió ${response.status}`);
        // 400/403 (chat inexistente, bot bloqueado...) no se arreglan reintentando.
        error.permanent = response.status === 400 || response.status === 403;
        throw error;
    }

    return data.result?.message_id;
}

module.exports = { isEnabled, send };
