const traccar = require('../../integrations/traccar');
const { HttpError } = require('../../utils/http');
const jt808 = require('./jt808');
const gateway = require('./gateway');

// ===================================================================
// ENVÍO DE COMANDOS DE VIDEO A LA CÁMARA
// ===================================================================
//  · Pasarela propia (si la cámara está conectada como segundo servidor):
//    directo, con respuesta.
//  · Traccar (un solo servidor): se arma la trama JT808 completa y se
//    entrega como comando «custom»; Traccar la envía tal cual (sin
//    modificar Traccar). No hay respuesta: se confirma cuando llega el video.
// ===================================================================

// Modelos con los que Traccar NO envía el comando «custom» tal cual.
const TRACCAR_SPECIAL = ['AL300', 'GL100', 'VL300', 'BSJ', 'C5', 'C5L'];
const traccarBlocks = (model) => Boolean(model) && (TRACCAR_SPECIAL.includes(model) || model.startsWith('JC'));

// ¿Cómo hablar con este dispositivo ahora?
function routeFor(device, profile) {
    const session = gateway.sessionFor(device.uniqueId);
    if (profile.mode === 'gateway') {
        if (!session) {
            throw new HttpError(409, 'La cámara no está conectada a la pasarela de video (servidor 2). Revisa su configuración (docs/VIDEO.md).');
        }
        return { via: 'gateway', session };
    }
    if (profile.mode === 'auto' && session) return { via: 'gateway', session };
    return { via: 'traccar', session: null };
}

async function send(device, profile, msgId, body, options = {}) {
    const route = routeFor(device, profile);
    if (route.via === 'gateway') {
        const response = await route.session.send(msgId, body, options);
        if (response && typeof response.result === 'number' && response.result !== 0) {
            throw new HttpError(409, `La cámara rechazó el pedido (código ${response.result}). Puede que no tenga esa grabación o ese canal.`);
        }
        return { via: 'gateway', response };
    }
    if (traccarBlocks(device.model)) {
        throw new HttpError(
            409,
            `En Traccar el campo «Modelo» de este equipo es «${device.model}» y así Traccar no deja pasar los comandos de video. Cámbialo a «Jimi IoT ${device.model}» (Dispositivo → Modelo, o «Corregir modelos Jimi» en Configuración → Video y cámaras).`,
        );
    }
    const version = profile.version === 'auto' ? (String(device.uniqueId).length > 15 ? 2019 : 2013) : Number(profile.version);
    const frame = jt808.buildFrame({ msgId, uniqueId: device.uniqueId, body, version });
    try {
        await traccar.sendCommand({ deviceId: device.id, type: 'custom', attributes: { data: frame.toString('hex') } });
    } catch (error) {
        const text = String(error.message || '');
        if (/offline|not.*connected|Device is not online/i.test(text)) throw new HttpError(409, 'La cámara está desconectada de Traccar.');
        throw new HttpError(502, `Traccar no pudo enviar el comando a la cámara: ${text.slice(0, 160)}`);
    }
    return { via: 'traccar', response: null };
}

// Pide algo que necesita respuesta con datos (solo por la pasarela).
async function request(device, profile, msgId, body, expect, timeoutMs = 20000) {
    const route = routeFor(device, profile);
    if (route.via !== 'gateway') {
        throw new HttpError(409, 'Esta función necesita que la cámara esté conectada también a la pasarela de video (servidor 2).');
    }
    return route.session.send(msgId, body, { expect, timeoutMs });
}

module.exports = { send, request, routeFor, traccarBlocks };
