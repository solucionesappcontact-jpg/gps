const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');

// ===================================================================
// APARIENCIA DEL VEHÍCULO (ícono y color) PARA CUALQUIER USUARIO
// ===================================================================
// El usuario (cliente final) es de solo lectura en Traccar, así que no
// puede guardar el dispositivo. Como el ícono es solo apariencia, el API
// lo guarda con el usuario de servicio igual que Fijar GPS: se cambia solo
// la categoría y los atributos customIcon / markerColor / iconSize /
// iconNoHalo; el resto del dispositivo queda como está.
// ===================================================================

const CATEGORY_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const HALO_STATES = ['moving', 'idle', 'parking'];

async function save(auth, deviceId, body) {
    const seen = await traccar.getDeviceForUser(auth, toId(deviceId));
    if (!seen) throw new HttpError(404, 'No tienes acceso a ese vehículo');
    const device = (await traccar.getDevice(seen.id)) || seen;
    const attributes = { ...(device.attributes || {}) };
    const next = { ...device, attributes };

    if (body?.category !== undefined) {
        const category = body.category ? String(body.category) : '';
        if (category && !CATEGORY_RE.test(category)) throw new HttpError(400, 'Ícono no válido');
        next.category = category || null;
    }
    const wants = body?.attributes || {};
    if ('customIcon' in wants) {
        const value = wants.customIcon ? String(wants.customIcon).slice(0, 80) : '';
        if (value) attributes.customIcon = value;
        else delete attributes.customIcon;
    }
    if ('markerColor' in wants) {
        const value = wants.markerColor ? String(wants.markerColor) : '';
        if (value && !COLOR_RE.test(value)) throw new HttpError(400, 'Color no válido');
        if (value) attributes.markerColor = value;
        else delete attributes.markerColor;
    }
    // Tamaño del ícono en el mapa (0.5 a 2; 1 = normal, no se guarda).
    if ('iconSize' in wants) {
        const value = Number(wants.iconSize);
        if (wants.iconSize !== '' && wants.iconSize !== null && (!Number.isFinite(value) || value < 0.5 || value > 2)) {
            throw new HttpError(400, 'Tamaño de ícono no válido');
        }
        if (Number.isFinite(value) && value !== 1 && wants.iconSize !== '' && wants.iconSize !== null) attributes.iconSize = String(value);
        else delete attributes.iconSize;
    }
    // Estados sin halo (por defecto todos lo llevan).
    if ('iconNoHalo' in wants) {
        const list = String(wants.iconNoHalo || '').split(',').map((x) => x.trim()).filter((x) => HALO_STATES.includes(x));
        if (list.length) attributes.iconNoHalo = HALO_STATES.filter((x) => list.includes(x)).join(',');
        else delete attributes.iconNoHalo;
    }
    return traccar.updateDevice(next);
}

module.exports = { save };
