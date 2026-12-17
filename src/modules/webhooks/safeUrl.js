const dns = require('dns').promises;
const net = require('net');
const config = require('../../config/env');
const { HttpError } = require('../../utils/http');

// ===================================================================
// Dirección de un webhook: solo http(s) y, por seguridad, nunca hacia la
// red interna del servidor (si no, cualquier usuario podría usar la API
// para llegar a Traccar, a la base de datos u otros servicios internos).
// Se revisa al guardar y otra vez justo antes de cada envío.
// ===================================================================

const PRIVATE_V4 = [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const toInt = (ip) => ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
const inV4 = (ip, [base, bits]) => {
    const mask = bits === 0 ? 0 : 2 ** 32 - 2 ** (32 - bits);
    // eslint-disable-next-line no-bitwise
    return ((toInt(ip) & mask) >>> 0) === ((toInt(base) & mask) >>> 0);
};

function isPrivateIp(ip) {
    if (net.isIPv4(ip)) return PRIVATE_V4.some((range) => inV4(ip, range));
    const v6 = ip.toLowerCase();
    if (v6.startsWith('::ffff:')) return isPrivateIp(v6.slice(7));
    return v6 === '::' || v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9')
        || v6.startsWith('fea') || v6.startsWith('feb') || v6.startsWith('ff');
}

// Revisión de forma (sin consultar DNS). Devuelve la URL normalizada.
function cleanUrl(value) {
    const text = String(value || '').trim();
    if (!text) throw new HttpError(400, 'Escribe la dirección del webhook');
    if (text.length > 500) throw new HttpError(400, 'La dirección del webhook es demasiado larga');
    let url;
    try {
        url = new URL(text);
    } catch {
        throw new HttpError(400, 'La dirección del webhook no es válida (ej. https://mi-sistema.com/alertas)');
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new HttpError(400, 'El webhook debe empezar con https:// o http://');
    if (url.username || url.password) throw new HttpError(400, 'No pongas usuario ni contraseña dentro de la dirección');
    return url.toString();
}

// Revisión completa: también a qué IP apunta el nombre.
async function assertPublicUrl(value) {
    const url = new URL(cleanUrl(value));
    if (config.webhookAllowPrivate) return url.toString();
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
        const error = new HttpError(400, 'El webhook no puede apuntar a la red interna del servidor');
        error.permanent = true;
        throw error;
    }
    const addresses = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => {
        const error = new HttpError(400, `No se encontró el servidor ${host}`);
        throw error;
    });
    if (addresses.some((a) => isPrivateIp(a.address))) {
        const error = new HttpError(400, 'El webhook no puede apuntar a la red interna del servidor');
        error.permanent = true;
        throw error;
    }
    return url.toString();
}

module.exports = { cleanUrl, assertPublicUrl, isPrivateIp };
