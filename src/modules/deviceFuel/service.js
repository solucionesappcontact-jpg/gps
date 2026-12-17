const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');

// ===================================================================
// COMBUSTIBLE DEL VEHÍCULO PARA CUALQUIER USUARIO
// ===================================================================
// El usuario (cliente final) es de solo lectura en Traccar, así que no
// puede guardar el dispositivo. El rendimiento y el costo del combustible
// son datos suyos, así que el API los guarda con el usuario de servicio
// igual que el ícono: solo toca los atributos fuel.measure, fuel.rate,
// fuel.cost y fuel.type; el resto del dispositivo queda como está.
// ===================================================================

const MEASURES = ['kmgal', 'kml', 'l100km', 'mpg', 'lh', 'kwhkm'];
const TYPES = ['gasoline', 'diesel', 'ethanol', 'lpg', 'cng', 'methanol', 'hydrogen', 'hybridGasoline', 'hybridDiesel', 'electric'];

const number = (value, label) => {
    if (value === '' || value === null || value === undefined) return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1e6) throw new HttpError(400, `${label} no válido`);
    return n;
};

async function save(auth, deviceId, body) {
    const seen = await traccar.getDeviceForUser(auth, toId(deviceId));
    if (!seen) throw new HttpError(404, 'No tienes acceso a ese vehículo');
    const device = (await traccar.getDevice(seen.id)) || seen;
    const attributes = { ...(device.attributes || {}) };
    const set = (key, value) => {
        if (value === null || value === '') delete attributes[key];
        else attributes[key] = value;
    };
    const wants = body || {};
    if ('measure' in wants) {
        const measure = wants.measure ? String(wants.measure) : '';
        if (measure && !MEASURES.includes(measure)) throw new HttpError(400, 'Medida no válida');
        set('fuel.measure', measure);
    }
    if ('rate' in wants) set('fuel.rate', number(wants.rate, 'Rendimiento'));
    if ('cost' in wants) set('fuel.cost', number(wants.cost, 'Costo'));
    if ('type' in wants) {
        const type = wants.type ? String(wants.type) : '';
        if (type && !TYPES.includes(type)) throw new HttpError(400, 'Tipo de combustible no válido');
        set('fuel.type', type);
    }
    return traccar.updateDevice({ ...device, attributes });
}

module.exports = { save, MEASURES, TYPES };
