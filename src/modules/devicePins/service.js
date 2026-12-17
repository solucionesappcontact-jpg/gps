const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');

// ===================================================================
// FIJAR GPS
// ===================================================================
// La persona deja el vehículo «clavado» en una coordenada exacta del mapa
// aunque el equipo siga reportando. Las posiciones reales se siguen
// guardando en Traccar como siempre (historial, replay y reportes no
// cambian); solo el mapa en vivo muestra el punto fijado.
// Se guarda en los atributos del dispositivo (attributes.vzPin) con el
// usuario de servicio, así cualquier persona con acceso al vehículo (aunque
// sea de solo lectura) puede fijarlo, y todos los demás lo ven al instante
// por el websocket de Traccar.
// ===================================================================

const ATTRIBUTE = 'vzPin';

const number = (value, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= min && n <= max ? n : null;
};

async function deviceFor(auth, deviceId) {
    const device = await traccar.getDeviceForUser(auth, deviceId);
    if (!device) throw new HttpError(404, 'No tienes acceso a ese vehículo');
    // La copia completa (con todos los atributos) la da el usuario de servicio.
    return (await traccar.getDevice(device.id)) || device;
}

async function pin(user, auth, deviceId, body) {
    const latitude = number(body?.latitude, -90, 90);
    const longitude = number(body?.longitude, -180, 180);
    if (latitude === null || longitude === null) throw new HttpError(400, 'Escribe una latitud y una longitud válidas');
    const device = await deviceFor(auth, toId(deviceId));
    const value = {
        latitude,
        longitude,
        userId: user.id,
        userName: String(user.name || user.email || '').slice(0, 120),
        at: new Date().toISOString(),
    };
    await traccar.updateDevice({ ...device, attributes: { ...(device.attributes || {}), [ATTRIBUTE]: value } });
    return { deviceId: device.id, pin: value };
}

async function unpin(auth, deviceId) {
    const device = await deviceFor(auth, toId(deviceId));
    const attributes = { ...(device.attributes || {}) };
    delete attributes[ATTRIBUTE];
    await traccar.updateDevice({ ...device, attributes });
    return { deviceId: device.id, pin: null };
}

module.exports = { pin, unpin, ATTRIBUTE };
