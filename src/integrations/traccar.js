const config = require('../config/env');
const { HttpError } = require('../utils/http');

// Cliente de la API REST de Traccar.
//
// Hay dos formas de llamar a Traccar:
//  - "asUser": con la cookie/token del usuario que hizo la petición. Traccar
//    aplica sus permisos, así sabemos qué puede ver ese usuario.
//  - "asService": con el usuario de servicio (administrador) configurado en
//    .env. Se usa para tareas automáticas: enviar comandos, leer usuarios de
//    un dispositivo, etc.

const serviceHeaders = () => {
    const { serviceToken, serviceEmail, servicePassword } = config.traccar;
    if (serviceToken) {
        return { Authorization: `Bearer ${serviceToken}` };
    }
    if (serviceEmail && servicePassword) {
        const basic = Buffer.from(`${serviceEmail}:${servicePassword}`).toString('base64');
        return { Authorization: `Basic ${basic}` };
    }
    throw new HttpError(
        503,
        'Configura TRACCAR_SERVICE_TOKEN (o TRACCAR_SERVICE_EMAIL y TRACCAR_SERVICE_PASSWORD) en .env',
    );
};

const userHeaders = (auth = {}) => {
    const headers = {};
    if (auth.cookie) headers.Cookie = auth.cookie;
    if (auth.authorization) headers.Authorization = auth.authorization;
    return headers;
};

async function request(path, { method = 'GET', headers = {}, json, form, raw = false } = {}) {
    const init = {
        method,
        headers: { Accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(config.traccar.timeoutMs),
    };
    if (json !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(json);
    } else if (form !== undefined) {
        init.body = new URLSearchParams(form);
    }

    let response;
    try {
        response = await fetch(`${config.traccar.url}${path}`, init);
    } catch (error) {
        throw new HttpError(502, `No se pudo conectar con Traccar: ${error.message}`);
    }

    if (raw) {
        return response;
    }
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        const error = new HttpError(
            response.status === 401 || response.status === 403 ? response.status : 502,
            `Traccar respondió ${response.status} en ${method} ${path}: ${text.slice(0, 200)}`,
        );
        error.traccarStatus = response.status;
        throw error;
    }
    const type = response.headers.get('content-type') || '';
    if (response.status === 204) return null;
    return type.includes('application/json') ? response.json() : response.text();
}

const asService = (path, options = {}) =>
    request(path, { ...options, headers: { ...serviceHeaders(), ...options.headers } });

const asUser = (auth, path, options = {}) =>
    request(path, { ...options, headers: { ...userHeaders(auth), ...options.headers } });

// ---------- Sesión del usuario ----------

// Devuelve el usuario de Traccar dueño de esa cookie/token, o null.
async function getSessionUser(auth) {
    if (!auth?.cookie && !auth?.authorization) {
        return null;
    }
    const response = await request('/api/session', { headers: userHeaders(auth), raw: true });
    if (response.ok) {
        return response.json();
    }
    if (response.status === 401 || response.status === 404) {
        return null;
    }
    throw new HttpError(502, `Traccar respondió ${response.status} al validar la sesión`);
}

// Devuelve el dispositivo si el usuario tiene acceso a él; si no, null.
async function getDeviceForUser(auth, deviceId) {
    try {
        const devices = await asUser(auth, `/api/devices?id=${deviceId}`);
        return Array.isArray(devices) && devices.length ? devices[0] : null;
    } catch (error) {
        // Traccar responde 400/403/404 cuando el usuario no tiene permiso.
        if ([400, 403, 404].includes(error.traccarStatus)) {
            return null;
        }
        throw error;
    }
}

// Envía una notificación de prueba al usuario de la sesión por ese canal.
const testNotificator = (auth, notificator) =>
    asUser(auth, `/api/notifications/test/${encodeURIComponent(notificator)}`, { method: 'POST' });

// ---------- Llamadas como usuario de servicio ----------

async function getDevice(deviceId) {
    const devices = await asService(`/api/devices?id=${deviceId}`);
    return Array.isArray(devices) && devices.length ? devices[0] : null;
}

const updateDevice = (device) =>
    asService(`/api/devices/${device.id}`, { method: 'PUT', json: device });

const getUser = (userId) => asService(`/api/users/${userId}`);

// Usuarios que administra un gerente (requiere el usuario de servicio).
const getManagedUsers = (managerId) => asService(`/api/users?userId=${Number(managerId)}&excludeAttributes=true`);

// Usuarios que ESTE usuario puede ver (Traccar aplica sus permisos).
const getVisibleUsers = (auth) => asUser(auth, '/api/users?excludeAttributes=true');

// Usuarios que tienen asignado ese dispositivo (requiere administrador).
const getDeviceUsers = (deviceId) => asService(`/api/users?deviceId=${deviceId}`);

async function getLatestPosition(deviceId) {
    const positions = await asService(`/api/positions?deviceId=${deviceId}`);
    return Array.isArray(positions) && positions.length ? positions[0] : null;
}

const sendCommand = ({ deviceId, type, attributes = {}, textChannel = false }) =>
    asService('/api/commands/send', {
        method: 'POST',
        json: { deviceId, type, attributes, textChannel },
    });

// Dirección a partir de coordenadas, usando el geocodificador configurado en
// Traccar. Nunca lanza error: si falla devuelve ''.
async function geocode(position) {
    if (position?.address) {
        return position.address;
    }
    if (!Number.isFinite(Number(position?.latitude)) || !Number.isFinite(Number(position?.longitude))) {
        return '';
    }
    try {
        const query = new URLSearchParams({
            latitude: position.latitude,
            longitude: position.longitude,
        });
        const address = await asService(`/api/server/geocode?${query}`);
        return String(address || '').trim();
    } catch (error) {
        console.warn('[TRACCAR] No se pudo obtener la dirección:', error.message);
        return '';
    }
}

async function ping() {
    const response = await request('/api/server', { raw: true });
    return response.ok;
}

module.exports = {
    getSessionUser,
    getDeviceForUser,
    getDevice,
    updateDevice,
    getUser,
    getVisibleUsers,
    getManagedUsers,
    testNotificator,
    asService,
    asUser,
    getDeviceUsers,
    getLatestPosition,
    sendCommand,
    geocode,
    ping,
};
