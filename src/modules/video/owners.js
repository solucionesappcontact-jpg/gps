const traccar = require('../../integrations/traccar');

// ===================================================================
// ¿DE QUÉ GERENTE ES ESTE VEHÍCULO? (para usar sus perfiles de cámara)
// ===================================================================
// Solo importan los gerentes que guardaron perfiles propios. Se arma un
// mapa vehículo → gerente con sus vehículos asignados y se renueva cada
// minuto en segundo plano (la consulta de perfiles no espera a Traccar).
// ===================================================================

const REFRESH_MS = 60_000;
let map = new Map();
let at = 0;
let pending = null;

async function refresh() {
    // Se carga aquí para evitar la dependencia circular con profiles.js.
    // eslint-disable-next-line global-require
    const { managersWithProfiles } = require('./profiles');
    const next = new Map();
    for (const managerId of managersWithProfiles()) {
        // eslint-disable-next-line no-await-in-loop
        const devices = await traccar.asService(`/api/devices?userId=${managerId}&excludeAttributes=true`).catch(() => []);
        (Array.isArray(devices) ? devices : []).forEach((d) => {
            if (!next.has(d.id)) next.set(d.id, managerId);
        });
    }
    map = next;
    at = Date.now();
}

function update() {
    if (!pending) {
        pending = refresh()
            .catch((error) => console.warn('[VIDEO] No se pudo leer los vehículos de los gerentes:', error.message))
            .finally(() => {
                pending = null;
            });
    }
    return pending;
}

// Gerente dueño del vehículo (o null = perfiles del administrador).
function managerOfDevice(deviceId) {
    if (Date.now() - at > REFRESH_MS) update();
    return map.get(Number(deviceId)) || null;
}

// Para cuando hace falta la respuesta al día (al guardar o en pruebas).
const ready = () => update();
const invalidate = () => {
    at = 0;
    update();
};

module.exports = { managerOfDevice, ready, invalidate };
