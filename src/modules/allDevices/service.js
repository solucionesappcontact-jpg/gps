const traccar = require('../../integrations/traccar');

// ===================================================================
// USUARIOS CON «TODOS LOS DISPOSITIVOS»
// ===================================================================
// Un administrador lo enciende en Usuario → Conexiones → Dispositivos
// (atributo velozatech.allDevices del usuario). La web le asigna en ese
// momento todos los vehículos; aquí se le asignan los que se creen después:
//   - cada SYNC_MS (por si acaso),
//   - y en cuanto Traccar reenvía la posición de un vehículo que todavía
//     no se había visto (un vehículo nuevo que empieza a reportar).
// Necesita que el usuario de servicio sea administrador.
//
// La revisión completa (todos los usuarios marcados × todos los vehículos) es
// cara: se hace al arrancar y cada SYNC_MS, nunca dos a la vez. Un vehículo
// nuevo NO dispara otra completa: solo se le asigna a esos usuarios (con lo
// que se sabe de la última revisión).
// ===================================================================

const ATTRIBUTE = 'velozatech.allDevices';
const SYNC_MS = 10 * 60 * 1000;
// Sin una revisión completa todavía, no se intenta más seguido que esto.
const RETRY_MS = 30 * 1000;
// Vehículos que no reportan en un día se olvidan (memoria).
const FORGET_MS = 24 * 3600 * 1000;

const known = new Map(); // vehículo → última vez visto (ms)
// Última revisión completa: usuarios marcados y qué vehículos tiene cada uno.
let snapshot = null; // { users: [{ id, mine: Set }] }
let timer = null;
let running = null;
let lastAttempt = 0;
let retryTimer = null;

const link = (userId, deviceId) => traccar.asService('/api/permissions', {
    method: 'POST',
    json: { userId, deviceId },
});

async function sync() {
    if (running) return running;
    lastAttempt = Date.now();
    running = (async () => {
        const result = { users: 0, linked: 0 };
        const users = ((await traccar.asService('/api/users')) || [])
            .filter((u) => u.attributes?.[ATTRIBUTE] === true && !u.disabled);
        const devices = (await traccar.asService('/api/devices?all=true&excludeAttributes=true')) || [];
        const now = Date.now();
        devices.forEach((d) => known.set(d.id, now));
        const next = [];
        for (const user of users) {
            result.users += 1;
            // eslint-disable-next-line no-await-in-loop
            const mine = new Set(((await traccar.asService(`/api/devices?userId=${user.id}&excludeAttributes=true`)) || []).map((d) => d.id));
            for (const device of devices.filter((d) => !mine.has(d.id))) {
                try {
                    // eslint-disable-next-line no-await-in-loop
                    await link(user.id, device.id);
                    mine.add(device.id);
                    result.linked += 1;
                } catch (error) {
                    console.error('[TODOS LOS VEHÍCULOS] No se pudo asignar', { userId: user.id, deviceId: device.id, error: error.message });
                }
            }
            next.push({ id: user.id, mine });
        }
        snapshot = { users: next };
        if (result.linked) console.log('[TODOS LOS VEHÍCULOS] Asignados', result);
        return result;
    })().finally(() => {
        running = null;
    });
    return running;
}

// Vehículo nuevo: se asigna solo ese a los usuarios marcados que no lo tienen.
async function linkNew(deviceId) {
    let linked = 0;
    for (const user of snapshot?.users || []) {
        if (user.mine.has(deviceId)) continue;
        try {
            // eslint-disable-next-line no-await-in-loop
            await link(user.id, deviceId);
            user.mine.add(deviceId);
            linked += 1;
        } catch (error) {
            console.error('[TODOS LOS VEHÍCULOS] No se pudo asignar', { userId: user.id, deviceId, error: error.message });
        }
    }
    if (linked) console.log('[TODOS LOS VEHÍCULOS] Vehículo nuevo asignado', { deviceId, users: linked });
    return linked;
}

const runSync = () => sync().catch((error) => console.error('[TODOS LOS VEHÍCULOS]', error.message));

// Se llama con cada posición reenviada: un vehículo nunca visto se asigna.
function onDevice(device) {
    if (!device?.id) return null;
    const seen = known.has(device.id);
    known.set(device.id, Date.now());
    if (seen) return null;
    // Revisión completa en curso: al terminar, se completa solo este vehículo.
    if (running) return running.then(() => linkNew(device.id)).catch((error) => console.error('[TODOS LOS VEHÍCULOS]', error.message));
    if (snapshot) return linkNew(device.id).catch((error) => console.error('[TODOS LOS VEHÍCULOS]', error.message));
    // Todavía sin revisión completa (recién arrancó o Traccar no respondía):
    // una sola, y no más de una cada RETRY_MS.
    const wait = lastAttempt + RETRY_MS - Date.now();
    if (wait <= 0) return runSync();
    if (!retryTimer) {
        retryTimer = setTimeout(() => {
            retryTimer = null;
            runSync();
        }, wait);
        retryTimer.unref?.();
    }
    return null;
}

function start() {
    if (timer) return;
    setTimeout(runSync, 15 * 1000).unref?.();
    timer = setInterval(() => {
        const limit = Date.now() - FORGET_MS;
        known.forEach((at, id) => {
            if (at < limit) known.delete(id);
        });
        runSync();
    }, SYNC_MS);
    timer.unref?.();
}

function stop() {
    clearInterval(timer);
    clearTimeout(retryTimer);
    timer = null;
    retryTimer = null;
}

module.exports = { ATTRIBUTE, sync, onDevice, start, stop, _known: known };
