const crypto = require('crypto');
const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const outbox = require('../../outbox/outbox');
const webhookChannel = require('../../outbox/channels/webhook');
const { vehicleNameOf } = require('../alerts/messages');
const { HttpError } = require('../../utils/http');
const { cleanUrl, assertPublicUrl } = require('./safeUrl');
const { createCache } = require('../../utils/cache');

// ===================================================================
// WEBHOOKS DE ALERTAS
// ===================================================================
// En cualquier alerta (Alertas → configurar → pestaña Webhook) el usuario
// puede poner una dirección: cada vez que la alerta suena, la API le envía
// un JSON por POST (con reintentos, por la cola de envíos).
//
// alert_key:
//   routeStart / routeEnd / routeDeviation         → alertas de ruta
//   harshAcceleration / harshBraking / …           → alertas de Ecodriving
//   notification:<id>                               → alertas de Traccar
// Para las de Traccar, la API recibe los eventos que reenvía Traccar
// (/traccar/events) y busca los webhooks de ese tipo de evento.
// ===================================================================

const ROUTE_KEYS = ['routeStart', 'routeEnd', 'routeDeviation'];
const ECO_KEYS = ['harshAcceleration', 'harshBraking', 'harshCornering', 'ecoSpeeding'];
const CACHE_MS = 60_000;

const EVENT_TITLES = {
    deviceOverspeed: 'Exceso de velocidad',
    geofenceEnter: 'Entrada a geocerca',
    geofenceExit: 'Salida de geocerca',
    geofenceCrossed: 'Cruce de geocerca',
    ignitionOn: 'Encendido del vehículo',
    ignitionOff: 'Apagado del vehículo',
    alarm: 'Alarma',
    deviceOnline: 'Dispositivo en línea',
    deviceOffline: 'Dispositivo desconectado',
    deviceUnknown: 'Dispositivo sin estado',
    deviceMoving: 'Vehículo en movimiento',
    deviceStopped: 'Vehículo detenido',
    deviceInactive: 'Dispositivo inactivo',
    deviceFuelDrop: 'Caída de combustible',
    deviceFuelIncrease: 'Carga de combustible',
    maintenance: 'Mantenimiento',
    driverChanged: 'Cambio de conductor',
    commandResult: 'Resultado de comando',
    textMessage: 'Mensaje de texto',
    media: 'Archivo multimedia',
    routeStart: 'Inicio de ruta',
    routeEnd: 'Fin de ruta',
    routeDeviation: 'Desvío de ruta',
    harshAcceleration: 'Aceleración brusca',
    harshBraking: 'Frenado brusco',
    harshCornering: 'Giro brusco',
    ecoSpeeding: 'Exceso de velocidad (Ecodriving)',
};
const ALARM_TITLES = { sos: 'Botón de pánico', powerCut: 'Batería desconectada', tampering: 'Manipulación del dispositivo' };

// ---------- Base de datos ----------
const selectUser = db.prepare('SELECT * FROM alert_webhooks WHERE user_id = ? ORDER BY alert_key');
const selectOne = db.prepare('SELECT * FROM alert_webhooks WHERE user_id = ? AND alert_key = ?');
const selectByEvent = db.prepare('SELECT * FROM alert_webhooks WHERE event_type = ? AND enabled = 1');
const upsert = db.prepare(`
    INSERT INTO alert_webhooks (user_id, alert_key, url, secret, enabled, event_type, alarms, updated_at)
    VALUES (@userId, @key, @url, @secret, @enabled, @eventType, @alarms, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id, alert_key) DO UPDATE SET url = excluded.url, secret = excluded.secret,
        enabled = excluded.enabled, event_type = excluded.event_type, alarms = excluded.alarms, updated_at = excluded.updated_at
`);
const removeStatement = db.prepare('DELETE FROM alert_webhooks WHERE user_id = ? AND alert_key = ?');
const markLast = db.prepare('UPDATE alert_webhooks SET last_status = ?, last_at = CURRENT_TIMESTAMP WHERE user_id = ? AND alert_key = ?');

const view = (row) => ({
    alertKey: row.alert_key,
    url: row.url,
    enabled: Boolean(row.enabled),
    secret: row.secret,
    lastStatus: row.last_status,
    lastAt: row.last_at,
});

const newSecret = () => crypto.randomBytes(24).toString('hex');

const validKey = (key) => ROUTE_KEYS.includes(key) || ECO_KEYS.includes(key) || /^notification:\d{1,12}$/.test(key);

// ---------- Caché de Traccar ----------
// Las consultas iguales en curso se comparten y las vencidas se barren solas
// (incluidas las `d:<vehículo>`, una por cada vehículo con eventos).
const caches = createCache({ ttl: CACHE_MS });
const cached = (key, loader) => caches.get(key, loader);
const notificationsOfUser = (userId) =>
    cached(`n:${userId}`, async () => (await traccar.asService(`/api/notifications?userId=${Number(userId)}`)) || []);
const notificationsOfDevice = (deviceId) =>
    cached(`d:${deviceId}`, async () => (await traccar.asService(`/api/notifications?deviceId=${Number(deviceId)}`)) || []);
const devicesOfUser = (userId) =>
    cached(`v:${userId}`, async () => new Set(((await traccar.asService(`/api/devices?userId=${Number(userId)}&excludeAttributes=true`)) || []).map((d) => d.id)));
const userOf = (userId) => cached(`u:${userId}`, () => traccar.getUser(userId).catch(() => null));

// ---------- API ----------
const list = (user) => selectUser.all(user.id).map(view);

async function save(user, auth, key, body = {}) {
    if (!validKey(key)) throw new HttpError(404, 'Alerta desconocida');
    const url = cleanUrl(body.url);
    await assertPublicUrl(url);

    let eventType = key;
    let alarms = null;
    if (key.startsWith('notification:')) {
        const id = Number(key.split(':')[1]);
        const mine = ((await traccar.asUser(auth, '/api/notifications')) || []).find((n) => n.id === id);
        if (!mine) throw new HttpError(404, 'Esa alerta no es tuya');
        eventType = mine.type;
        alarms = mine.type === 'alarm' ? String(mine.attributes?.alarms || '') || null : null;
    }
    const previous = selectOne.get(user.id, key);
    upsert.run({
        userId: user.id,
        key,
        url,
        secret: previous && !body.newSecret ? previous.secret : newSecret(),
        enabled: body.enabled === false ? 0 : 1,
        eventType,
        alarms,
    });
    caches.delete(`n:${user.id}`);
    return view(selectOne.get(user.id, key));
}

function remove(user, key) {
    removeStatement.run(user.id, key);
    return { deleted: true };
}

const samplePosition = { latitude: -2.170998, longitude: -79.922359, speedKmh: 72, course: 90, fixTime: new Date().toISOString(), address: 'Av. 9 de Octubre, Guayaquil' };

// Envía un ejemplo AHORA (sin cola) y dice qué respondió el receptor.
async function test(user, body = {}) {
    const url = cleanUrl(body.url);
    const key = String(body.alertKey || 'test');
    const row = validKey(key) ? selectOne.get(user.id, key) : null;
    const secret = row?.url === url ? row.secret : String(body.secret || 'prueba');
    try {
        await webhookChannel.send(url, {
            secret,
            event: 'test',
            body: {
                source: 'velozatech',
                test: true,
                event: 'test',
                alert: { key, title: 'Prueba de webhook' },
                time: new Date().toISOString(),
                device: { id: 0, name: 'Vehículo de prueba', uniqueId: '000000' },
                position: samplePosition,
                message: `Prueba enviada por ${user.name || 'tu usuario'}. Si ves esto, el webhook funciona.`,
            },
        });
        return { ok: true, message: 'El webhook respondió correctamente.' };
    } catch (error) {
        return { ok: false, message: error.message };
    }
}

// ---------- Envío ----------
const positionOf = (position) =>
    position
        ? {
            latitude: position.latitude ?? null,
            longitude: position.longitude ?? null,
            speedKmh: Number.isFinite(Number(position.speed)) ? Math.round(Number(position.speed) * 1.852 * 10) / 10 : null,
            course: position.course ?? null,
            fixTime: position.fixTime || null,
            address: position.address || null,
        }
        : null;

// Cuerpo JSON común de todos los webhooks.
function buildBody({ event, alertKey, title, device, position, message, details }) {
    return {
        source: 'velozatech',
        event,
        alert: { key: alertKey, title: title || EVENT_TITLES[event] || event },
        time: new Date().toISOString(),
        device: device ? { id: device.id, name: vehicleNameOf(device), uniqueId: device.uniqueId || null } : null,
        position: positionOf(position),
        message: message || null,
        details: details || {},
    };
}

// Encola el webhook de esa alerta del usuario (si tiene uno activo).
function fire(userId, alertKey, body) {
    const row = selectOne.get(userId, alertKey);
    if (!row || !row.enabled) return false;
    outbox.enqueue('webhook', row.url, { secret: row.secret, event: body.event, body }, `webhook:${userId}:${alertKey}`);
    markLast.run('enviado a la cola', userId, alertKey);
    return true;
}

// Eventos que reenvía Traccar: webhooks de las alertas de Traccar.
async function onTraccarEvent({ event, device, position }) {
    if (!event?.type || !device?.id) return 0;
    const rows = selectByEvent.all(event.type);
    let sent = 0;
    for (const row of rows) {
        if (row.alarms) {
            const wanted = row.alarms.split(/[,\s]+/).filter(Boolean);
            if (!wanted.includes(event.attributes?.alarm)) continue;
        }
        const id = Number(row.alert_key.split(':')[1]);
        // eslint-disable-next-line no-await-in-loop
        const user = await userOf(row.user_id);
        if (!user || user.disabled) continue;
        // eslint-disable-next-line no-await-in-loop
        const notification = (await notificationsOfUser(row.user_id)).find((n) => n.id === id);
        if (!notification) continue; // la alerta ya no existe (se apagó)
        if (notification.attributes?.vzOff || notification.type === 'vzPaused') continue; // apagada
        let covered;
        if (notification.always) {
            // eslint-disable-next-line no-await-in-loop
            covered = user.administrator || (await devicesOfUser(row.user_id)).has(device.id);
        } else {
            // eslint-disable-next-line no-await-in-loop
            covered = (await notificationsOfDevice(device.id)).some((n) => n.id === id);
        }
        if (!covered) continue;
        const alarm = event.attributes?.alarm;
        const title = alarm ? ALARM_TITLES[alarm] || `Alarma: ${alarm}` : EVENT_TITLES[event.type];
        fire(row.user_id, row.alert_key, buildBody({
            event: event.type,
            alertKey: row.alert_key,
            title,
            device,
            position,
            message: `${title} · ${vehicleNameOf(device)}`,
            details: { eventId: event.id ?? null, alarm: alarm || null, geofenceId: event.geofenceId || null, attributes: event.attributes || {} },
        }));
        sent += 1;
    }
    return sent;
}

module.exports = { list, save, remove, test, fire, buildBody, onTraccarEvent, EVENT_TITLES, _forgetCaches: () => caches.clear() };
