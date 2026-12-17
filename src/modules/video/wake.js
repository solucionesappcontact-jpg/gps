const { HttpError } = require('../../utils/http');
const sms = require('../sms/service');
const traccar = require('../../integrations/traccar');
const gateway = require('./gateway');
const transport = require('./transport');
const cmd = require('./commands');

// ===================================================================
// DESPERTAR CÁMARAS DORMIDAS POR SMS (JT/T 1078-2016, sección 5.8)
// ===================================================================
// Cuando la cámara está dormida (ACC apagado) no atiende el pedido de
// video 0x9101: en sueño profundo ni siquiera tiene conexión. La norma
// dice que la plataforma la despierta con un SMS «WAKEUPxx» (xx =
// minutos que queda despierta; 0 = hasta encender el motor). Para que
// la cámara obedezca debe tener activado el «despertar manual» en su
// parámetro 0x007C (se activa desde Video → lápiz de la cámara).
//
// El SMS sale por la Pasarela SMS de la plataforma (Servidor → Pasarela
// SMS, módulo sms/service.js), la misma de los comandos por SMS. El número
// es Dispositivo → Número SIM (el chip de la cámara).
//
// Antes del SMS se prueba GRATIS por internet: si la cámara sigue conectada
// a la pasarela, se le manda el mismo «WAKEUPxx» como mensaje de texto
// (0x8300). Algunas lo atienden aun en reposo; si no despierta, va el SMS.
// ===================================================================

// Tiempos del intento por internet (se pueden acortar en las pruebas).
const timing = { gprsAckMs: 5000, gprsWaitMs: 8000, probeMs: 8000 };

// No se repite el SMS al mismo equipo antes de este tiempo.
const RESEND_MS = 60000;
const lastSent = new Map(); // deviceId → { at, to, text }
// Lo de hace más de un día se olvida (memoria).
setInterval(() => {
    const limit = Date.now() - 24 * 3600 * 1000;
    lastSent.forEach((entry, id) => {
        if (entry.at < limit) lastSent.delete(id);
    });
}, 3600 * 1000).unref();
const { VIAS, getSettings, configured, view, save, sendText, cleanPhone } = sms;

// SMS de despertar a la cámara de un vehículo (una vez por minuto como máximo).
async function sendWake(device, minutes) {
    const recent = lastSent.get(device.id);
    if (recent && Date.now() - recent.at < RESEND_MS) return { ...recent, repeated: true };
    const result = await sendText(device.phone, cmd.wakeSms(minutes), device.id);
    const entry = { ...result, at: Date.now(), minutes: Number(minutes) || 0 };
    lastSent.set(device.id, entry);
    console.log(`[VIDEO] Despertar: SMS «${result.text}» a ${result.to} (${device.name || device.id}) por ${result.via}`);
    return entry;
}

const lastWake = (deviceId) => {
    const entry = lastSent.get(deviceId);
    return entry ? { at: new Date(entry.at).toISOString(), to: entry.to, text: entry.text, via: entry.via } : null;
};

// ¿Se le puede escribir por internet? Solo por la pasarela (ahí se sabe si despertó).
const gprsSession = (device, profile) => (profile?.mode === 'traccar' ? null : gateway.sessionFor(device?.uniqueId));

// ¿Se le puede mandar el SMS? (teléfono y pasarela SMS)
const smsReady = (device) => configured() && cleanPhone(device?.phone).replace(/\D/g, '').length >= 7;

// «WAKEUPxx» como texto por internet. Dormida puede no contestar aunque lo
// reciba: igual se sigue. Devuelve null si no se pudo intentar.
async function sendWakeGprs(device, profile, minutes) {
    const session = gprsSession(device, profile);
    if (!session) return null;
    const text = cmd.wakeSms(minutes);
    try {
        await transport.send(device, { ...profile, mode: 'gateway' }, cmd.MSG.TEXT_MESSAGE, cmd.textMessage(text, session.version === 2019), { timeoutMs: timing.gprsAckMs });
    } catch (error) {
        if (!unreachable(error)) return null;
    }
    console.log(`[VIDEO] Despertar: «${text}» por internet (pasarela) a ${device.name || device.id}`);
    return { text, via: 'gprs', at: Date.now() };
}

// ¿Ya despertó? Se le pregunta un parámetro: en reposo no contesta.
async function isAwake(device, profile) {
    try {
        await transport.request(device, profile, cmd.MSG.QUERY_PARAMS, cmd.queryParams([cmd.WAKE_PARAM]), cmd.MSG.PARAMS_RESPONSE, timing.probeMs);
        return true;
    } catch {
        return false;
    }
}

// ¿Este error significa «la cámara no está escuchando»? (y no «la cámara dijo que no»)
function unreachable(error) {
    const status = Number(error?.status);
    const text = String(error?.message || '');
    if (/rechaz/i.test(text)) return false;
    return status === 504 || status === 503 || (status === 409 && /pasarela|desconectad/i.test(text));
}

// ¿Tiene sentido intentar despertar esta cámara? (por internet o por SMS)
const applies = (device, profile, error) =>
    Boolean(profile?.wake?.enabled) && unreachable(error) && (smsReady(device) || Boolean(gprsSession(device, profile)));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Espera a que la cámara vuelva a estar alcanzable: por la pasarela o,
// si el perfil lo permite, en línea en Traccar.
function waitReachable(device, profile, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        let done = false;
        const finish = (via) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(via);
        };
        const timer = setTimeout(() => {
            if (done) return;
            done = true;
            reject(new HttpError(504, 'La cámara no se conectó después del SMS. Puede estar sin señal, sin batería o sin el «despertar manual» activado.'));
        }, timeoutMs);
        gateway.waitForSession(device.uniqueId, timeoutMs).then(() => finish('gateway')).catch(() => {});
        if (profile.mode !== 'gateway') {
            (async () => {
                while (!done) {
                    await sleep(5000);
                    if (done) return;
                    const fresh = await traccar.getDevice(device.id).catch(() => null);
                    if (fresh?.status === 'online' && fresh.lastUpdate && Date.now() - new Date(fresh.lastUpdate).getTime() < 60000) finish('traccar');
                }
            })();
        }
    });
}

module.exports = { VIAS, RESEND_MS, getSettings, configured, view, save, sendText, sendWake, sendWakeGprs, isAwake, smsReady, gprsSession, lastWake, unreachable, applies, waitReachable, timing, _lastSent: lastSent };
