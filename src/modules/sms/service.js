const db = require('../../database/database');
const { HttpError, toId } = require('../../utils/http');
const smsGateway = require('../../integrations/whatsappGateway');
const traccar = require('../../integrations/traccar');

// ===================================================================
// PASARELA SMS (Servidor → Pasarela SMS)
// ===================================================================
// Una sola configuración para todos los SMS que salen de la plataforma:
//   · Comandos por SMS a cualquier GPS (Enviar comando → «SMS»).
//   · Despertar cámaras dormidas («WAKEUPxx», ver video/wake.js).
// Vías:
//   'http'    → una pasarela SMS por HTTP (mismo formulario que WhatsApp:
//               URL con %NUMBER% y %MESSAGE%).
//   'traccar' → el «sms.http» de Traccar (comando con textChannel). Solo
//               sirve si ese sms.http es un SMS real, no WhatsApp.
//   'off'     → apagado.
// El número es Dispositivo → Número SIM (campo «phone»).
// Se guarda en settings con la clave de antes ('video.wakeSms') para no
// perder lo ya configurado.
// ===================================================================

const KEY = 'video.wakeSms';
const VIAS = ['off', 'http', 'traccar'];
const MAX_TEXT = 300;

let statements = null;
const st = () => {
    if (!statements) {
        statements = {
            get: db.prepare('SELECT value FROM settings WHERE key = ?'),
            put: db.prepare(`
                INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, CURRENT_TIMESTAMP, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
            `),
        };
    }
    return statements;
};

function getSettings() {
    try {
        const saved = JSON.parse(st().get.get(KEY)?.value || 'null');
        if (saved && VIAS.includes(saved.via)) return { via: saved.via, gateway: saved.gateway || null };
    } catch {
        // valor dañado: apagado
    }
    return { via: 'off', gateway: null };
}

const configured = (settings = getSettings()) =>
    settings.via === 'traccar' || (settings.via === 'http' && smsGateway.complete(settings.gateway));

// Para la web del administrador (sin claves).
function view() {
    const s = getSettings();
    return { via: s.via, gateway: smsGateway.view(s.gateway || {}), configured: configured(s) };
}

// Para cualquier usuario: ¿se puede mandar por SMS?
function status() {
    const s = getSettings();
    return { configured: configured(s), via: configured(s) ? s.via : 'off' };
}

function save(body, user) {
    const previous = getSettings();
    const via = VIAS.includes(body?.via) ? body.via : 'off';
    let gw = previous.gateway;
    if (via === 'http') gw = smsGateway.clean(body?.gateway || {}, previous.gateway);
    st().put.run(KEY, JSON.stringify({ via, gateway: gw }), user?.id ?? null);
    return view();
}

const cleanPhone = (value) => String(value || '').replace(/[^\d+]/g, '');
const validPhone = (value) => cleanPhone(value).replace(/\D/g, '').length >= 7;

// Envía un texto a un número por la vía configurada.
async function sendText(phone, text, deviceId = null) {
    const s = getSettings();
    const to = cleanPhone(phone);
    if (!validPhone(to)) throw new HttpError(400, 'El equipo no tiene un número SIM válido (Dispositivo → Número SIM).');
    if (s.via === 'http') {
        if (!smsGateway.complete(s.gateway)) throw new HttpError(409, 'Falta configurar la pasarela SMS (Servidor → Pasarela SMS).');
        const request = smsGateway.buildRequest(s.gateway, to, text);
        let response;
        try {
            response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body, signal: AbortSignal.timeout(20000) });
        } catch (error) {
            throw new HttpError(502, `No se pudo enviar el SMS: ${String(error.message).slice(0, 160)}`);
        }
        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            throw new HttpError(502, `La pasarela SMS respondió ${response.status}: ${detail.slice(0, 160)}`);
        }
        return { to, text, via: 'http' };
    }
    if (s.via === 'traccar') {
        if (!deviceId) throw new HttpError(400, 'Por Traccar el SMS solo se envía a un vehículo.');
        try {
            await traccar.sendCommand({ deviceId, type: 'custom', attributes: { data: text }, textChannel: true });
        } catch (error) {
            throw new HttpError(502, `Traccar no pudo enviar el SMS: ${String(error.message).slice(0, 160)}`);
        }
        return { to, text, via: 'traccar' };
    }
    throw new HttpError(409, 'La pasarela SMS está apagada (Servidor → Pasarela SMS).');
}

// Enviar comando → «SMS»: el texto va al número SIM del vehículo.
async function sendToDevice(req, id, body = {}) {
    const user = req.user || {};
    if (!user.administrator && (user.readonly || user.limitCommands)) {
        throw new HttpError(403, 'Tu usuario no tiene permiso para enviar comandos');
    }
    const text = String(body.text || '').trim();
    if (!text) throw new HttpError(400, 'Escribe el comando');
    if (text.length > MAX_TEXT) throw new HttpError(400, `El SMS es muy largo (máximo ${MAX_TEXT} caracteres)`);
    const device = await traccar.getDeviceForUser(req.traccarAuth, toId(id, 'Vehículo'));
    if (!device) throw new HttpError(404, 'Vehículo no encontrado');
    if (!configured()) throw new HttpError(409, 'La pasarela SMS está apagada (Servidor → Pasarela SMS).');
    const result = await sendText(device.phone, text, device.id);
    console.log(`[SMS] «${text.slice(0, 60)}» a ${result.to} (${device.name || device.id}) por ${result.via}`);
    return { sent: true, to: result.to, via: result.via };
}

module.exports = { VIAS, getSettings, configured, view, status, save, sendText, sendToDevice, cleanPhone, validPhone };
