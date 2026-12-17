const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const channelConfig = require('../../integrations/channelConfig');
const delivery = require('../delivery/service');
const routes = require('../routes/service');
const webhooks = require('../webhooks/service');
const assignments = require('../alertAssignments/service');
const membership = require('../tenants/membership');
const { vehicleNameOf } = require('../alerts/messages');
const { escapeHtml, formatDateTime, mapsUrl } = require('../../utils/format');
const { HttpError } = require('../../utils/http');
const { createCache, setOf } = require('../../utils/cache');

// ===================================================================
// ALERTAS DE SENSORES EYE (Teltonika, BLE)
// ===================================================================
// Traccar deja las lecturas de cada EYE en la posición como bleTemp1,
// bleHumidity1, bleMagnet1, bleMovement1, bleBattery1, bleLowBattery1…
// (el número es la ranura del Configurador de Teltonika, 1 a 4).
// Cada vehículo guarda en sus atributos cómo se llama cada ranura y sus
// límites (Dock → tarjeta Teltonika EYE → lápiz):
//   eye.N.name, eye.N.type, eye.N.icon, eye.N.place,
//   eye.N.tempMin, eye.N.tempMax, eye.N.humidityMax, eye.N.magnetOpen
// Con cada posición que reenvía Traccar se detecta:
//   eyeRange     temperatura o humedad fuera de los límites (y cuando vuelve)
//   eyeDoor      puerta abierta (imán)
//   eyeMovement  movimiento del sensor
//   eyeBattery   batería baja del sensor
//   eyeOffline   sensor con nombre que dejó de reportar
// Cada usuario las enciende en Alertas (como las de conducción) y elige
// canales, vehículos, horario, comando y webhook.
// ===================================================================

const TYPES = ['eyeRange', 'eyeDoor', 'eyeMovement', 'eyeBattery', 'eyeOffline'];
const CHANNELS = delivery.ALL;
const CACHE_MS = 60_000;
const OFFLINE_MS = 30 * 60_000; // sin lectura durante 30 min = sin señal
const COOLDOWN_MS = { eyeRange: 10 * 60_000, eyeDoor: 2 * 60_000, eyeMovement: 5 * 60_000, eyeBattery: 24 * 3_600_000, eyeOffline: 6 * 3_600_000 };

const INFO = {
    eyeRange: { emoji: '🌡️', title: 'Sensor fuera de rango' },
    eyeDoor: { emoji: '🚪', title: 'Puerta abierta' },
    eyeMovement: { emoji: '📳', title: 'Movimiento en el sensor' },
    eyeBattery: { emoji: '🪫', title: 'Batería baja del sensor' },
    eyeOffline: { emoji: '📡', title: 'Sensor sin señal' },
};

// ---------- Base de datos ----------
const parse = (text, fallback) => {
    try {
        return text ? JSON.parse(text) : fallback;
    } catch {
        return fallback;
    }
};

const selectUser = db.prepare('SELECT * FROM eye_alerts WHERE user_id = ?');
const selectOne = db.prepare('SELECT * FROM eye_alerts WHERE user_id = ? AND type = ?');
const selectEnabled = db.prepare('SELECT * FROM eye_alerts WHERE enabled = 1');
const upsertAlert = db.prepare(`
    INSERT INTO eye_alerts (user_id, type, enabled, device_ids, channels, schedule, command, updated_at)
    VALUES (@userId, @type, @enabled, @deviceIds, @channels, @schedule, @command, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id, type) DO UPDATE SET enabled = excluded.enabled, device_ids = excluded.device_ids,
        channels = excluded.channels, schedule = excluded.schedule, command = excluded.command, updated_at = excluded.updated_at
`);

const rowToAlert = (row) => ({
    type: row.type,
    enabled: Boolean(row.enabled),
    routeIds: null,
    deviceIds: parse(row.device_ids, null),
    channels: parse(row.channels, ['web']),
    schedule: parse(row.schedule, null),
    command: parse(row.command, null),
});

function getAlerts(user) {
    const rows = selectUser.all(user.id);
    const alerts = {};
    TYPES.forEach((type) => {
        const row = rows.find((r) => r.type === type);
        alerts[type] = row ? rowToAlert(row) : { type, enabled: false, routeIds: null, deviceIds: null, channels: ['web'], schedule: null, command: null };
    });
    return { alerts, channels: channelConfig.enabledChannels(membership.managerOf(user.id)), thresholds: { offlineMinutes: OFFLINE_MS / 60_000 } };
}

const cleanIds = (value) =>
    Array.isArray(value) ? [...new Set(value.map(Number).filter((id) => Number.isInteger(id) && id > 0))] : null;

let enabledCache = { at: 0, rows: [], version: -1 };

async function saveAlert(user, auth, type, body = {}) {
    if (!TYPES.includes(type)) throw new HttpError(404, 'Tipo de alerta desconocido');
    const deviceIds = cleanIds(body.deviceIds);
    const channels = Array.isArray(body.channels) ? [...new Set(body.channels.filter((c) => CHANNELS.includes(c)))] : ['web'];
    const previous = selectOne.get(user.id, type);
    const schedule = 'schedule' in body ? routes.cleanSchedule(body.schedule) : parse(previous?.schedule, null);
    const command = 'command' in body ? routes.cleanCommand(body.command) : parse(previous?.command, null);
    if (!channels.length && !command) throw new HttpError(400, 'Deja al menos un canal (o activa un comando)');
    if (deviceIds?.length) {
        const visible = new Set(((await traccar.asUser(auth, '/api/devices?excludeAttributes=true')) || []).map((d) => d.id));
        if (deviceIds.some((id) => !visible.has(id))) throw new HttpError(403, 'Elegiste un vehículo que no es tuyo');
    }
    upsertAlert.run({
        userId: user.id,
        type,
        enabled: body.enabled === false ? 0 : 1,
        deviceIds: deviceIds && deviceIds.length ? JSON.stringify(deviceIds) : null,
        channels: JSON.stringify(channels),
        schedule: schedule ? JSON.stringify(schedule) : null,
        command: command ? JSON.stringify(command) : null,
    });
    caches.delete(`devices:${user.id}`);
    enabledCache = { at: 0, rows: [], version: -1 };
    return getAlerts(user);
}

// ---------- Cachés ----------
// Las consultas iguales en curso se comparten (ver utils/cache.js).
const caches = createCache({ ttl: CACHE_MS });
const cached = (key, loader) => caches.get(key, loader);
const userOf = (userId) => cached(`user:${userId}`, () => traccar.getUser(userId).catch(() => null));
const devicesOfUser = (userId) =>
    cached(`devices:${userId}`, async () => new Set(((await traccar.asService(`/api/devices?userId=${Number(userId)}&excludeAttributes=true`)) || []).map((d) => d.id)));

// Alertas encendidas + copias para los usuarios a quienes se las asignaron.
const enabledAlerts = () => {
    if (Date.now() - enabledCache.at > 5000 || enabledCache.version !== assignments.getVersion()) {
        const own = selectEnabled.all().map((row) => ({ userId: row.user_id, ...rowToAlert(row) }));
        enabledCache = { at: Date.now(), rows: assignments.expand('eye', own), version: assignments.getVersion() };
    }
    return enabledCache.rows;
};

async function covers(alert, deviceId) {
    const user = await userOf(alert.userId);
    if (!user || user.disabled) return false;
    if (alert.deviceIds) return setOf(alert.deviceIds).has(deviceId) && (user.administrator || (await devicesOfUser(alert.userId)).has(deviceId));
    if (user.administrator) return true;
    return (await devicesOfUser(alert.userId)).has(deviceId);
}

// ---------- Lecturas y configuración ----------
const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};
const bool = (value) => value === true || value === 'true' || value === 1 || value === '1';

// Algunos equipos (p. ej. FMC920) llegan con los números crudos de Teltonika
// (io10800 = temperatura del EYE 1…) y otros con eyeTemp1 / eyeRoll1: se
// traducen a bleTemp1, bleHumidity1… IGUAL que eyeAttributes() de la web
// (traccar-web/src/common/components/deviceDock/sensors/attributeReaders.js).
const EYE_IO = [
    [10800, 'Temp', (v) => v / 100],
    [10804, 'Humidity', (v) => v],
    [10808, 'Magnet', (v) => v !== 0],
    [10812, 'Movement', (v) => v !== 0],
    [10816, 'Pitch', (v) => v],
    [10820, 'LowBattery', (v) => v !== 0],
    [10824, 'Battery', (v) => (v > 100 ? v / 1000 : v)],
    [10832, 'Roll', (v) => v],
    [10836, 'MovementCount', (v) => v],
    [10840, 'MagnetCount', (v) => v],
];
const eyeValid = (field, value) =>
    !(field === 'Temp' && (typeof value !== 'number' || Math.abs(value) > 200))
    && !(field === 'Humidity' && (typeof value !== 'number' || value < 0 || value > 100));

function eyeAttributes(attributes = {}) {
    const out = { ...attributes };
    const put = (field, index, value) => {
        const key = `ble${field}${index}`;
        if (out[key] === undefined && value !== null && value !== undefined && eyeValid(field, value)) out[key] = value;
    };
    EYE_IO.forEach(([base, field, convert]) => {
        for (let i = 0; i < 4; i += 1) {
            const raw = num(attributes[`io${base + i}`]);
            if (raw !== null) put(field, i + 1, convert(raw));
        }
    });
    Object.entries(attributes).forEach(([key, value]) => {
        const m = /^eye([A-Z][A-Za-z]*)(\d)$/.exec(key);
        if (m) put(m[1], m[2], typeof value === 'boolean' ? value : num(value) ?? value);
    });
    // Lecturas «sin dato» de Teltonika (32767, 65535): se descartan.
    Object.keys(out).forEach((key) => {
        const m = /^ble(Temp|Humidity)(\d+)$/.exec(key);
        if (m && !eyeValid(m[1], num(out[key]) ?? out[key])) delete out[key];
    });
    return out;
}

// { 1: { temp, humidity, magnet, movement, movementCount, battery, batteryLevel, lowBattery }, … }
function readSlots(attributes = {}) {
    const slots = {};
    Object.entries(eyeAttributes(attributes)).forEach(([key, value]) => {
        const m = /^ble([A-Za-z]+?)(\d+)$/.exec(key);
        if (!m) return;
        const field = m[1].charAt(0).toLowerCase() + m[1].slice(1);
        if (!slots[m[2]]) slots[m[2]] = {};
        slots[m[2]][field] = value;
    });
    return slots;
}

// Configuración de la ranura N en los atributos del dispositivo.
function configOf(device, index) {
    const a = device?.attributes || {};
    const get = (key) => a[`eye.${index}.${key}`];
    return {
        index,
        name: get('name') ? String(get('name')) : '',
        type: get('type') ? String(get('type')) : '',
        place: get('place') ? String(get('place')) : '',
        tempMin: num(get('tempMin')),
        tempMax: num(get('tempMax')),
        humidityMax: num(get('humidityMax')),
        magnetOpen: bool(get('magnetOpen')),
    };
}
const labelOf = (config) => config.name || `EYE ${config.index}`;
const configuredSlots = (device) => [1, 2, 3, 4].map((i) => configOf(device, i)).filter((c) => c.name);

// ---------- Detección ----------
// Estado por vehículo (en memoria): por ranura, última lectura y últimos avisos.
const states = new Map();

// Devuelve los eventos que produce esta posición (sin avisar).
function detect(device, position) {
    const t = Date.parse(position?.fixTime || position?.deviceTime || '');
    if (!Number.isFinite(t)) return [];
    const state = states.get(device.id) || { slots: {}, lastT: 0, touched: Date.now() };
    state.touched = Date.now();
    if (t <= state.lastT) return []; // posición vieja o repetida
    state.lastT = t;
    const slots = readSlots(position.attributes);
    const events = [];
    const slotState = (index) => state.slots[index] || (state.slots[index] = { fired: {}, seenAt: 0, out: false, magnet: null, movement: null, movementCount: null, offline: false });
    const push = (ss, type, config, details) => {
        if (t - (ss.fired[type] ?? -Infinity) < COOLDOWN_MS[type]) return;
        ss.fired[type] = t;
        events.push({ type, slot: config.index, sensor: labelOf(config), place: config.place, details });
    };

    // Lecturas presentes en esta posición.
    Object.entries(slots).forEach(([index, reading]) => {
        const config = configOf(device, index);
        const ss = slotState(index);
        const wasOffline = ss.offline;
        ss.seenAt = t;
        ss.offline = false;
        if (wasOffline && config.name) {
            events.push({ type: 'eyeOffline', slot: config.index, sensor: labelOf(config), place: config.place, details: { back: true } });
        }

        // Temperatura / humedad fuera de rango (solo si hay límites), y cuando vuelve.
        const temp = num(reading.temp);
        const humidity = num(reading.humidity);
        const problems = [];
        if (temp !== null && config.tempMin !== null && temp < config.tempMin) problems.push({ what: 'temp', value: temp, limit: config.tempMin, below: true });
        if (temp !== null && config.tempMax !== null && temp > config.tempMax) problems.push({ what: 'temp', value: temp, limit: config.tempMax, below: false });
        if (humidity !== null && config.humidityMax !== null && humidity > config.humidityMax) problems.push({ what: 'humidity', value: humidity, limit: config.humidityMax, below: false });
        const hasLimits = config.tempMin !== null || config.tempMax !== null || config.humidityMax !== null;
        if (hasLimits) {
            if (problems.length && !ss.out) {
                ss.out = true;
                push(ss, 'eyeRange', config, { problems, temp, humidity });
            } else if (!problems.length && ss.out) {
                ss.out = false;
                ss.fired.eyeRange = -Infinity; // la vuelta a rango se avisa siempre
                push(ss, 'eyeRange', config, { back: true, temp, humidity });
            }
        }

        // Puerta: imán detectado = cerrada (o abierta si así se configuró).
        if ('magnet' in reading) {
            const detected = bool(reading.magnet);
            const open = config.magnetOpen ? detected : !detected;
            if (ss.magnet !== null && open && !ss.magnet) push(ss, 'eyeDoor', config, { open: true });
            ss.magnet = open;
        }

        // Movimiento: cambia a «sí» o sube el contador.
        if ('movement' in reading || 'movementCount' in reading) {
            const moving = 'movement' in reading ? bool(reading.movement) : null;
            const count = num(reading.movementCount);
            const started = moving !== null && ss.movement !== null && moving && !ss.movement;
            const counted = count !== null && ss.movementCount !== null && count > ss.movementCount;
            if (started || counted) push(ss, 'eyeMovement', config, { count });
            if (moving !== null) ss.movement = moving;
            if (count !== null) ss.movementCount = count;
        }

        // Batería baja: aviso del sensor, nivel < 15 % o voltaje < 2,2 V (pila de botón 3 V).
        const level = num(reading.batteryLevel);
        const volts = num(reading.battery);
        const low = bool(reading.lowBattery) || (level !== null && level < 15) || (volts !== null && volts > 0 && volts < 2.2);
        if (low) push(ss, 'eyeBattery', config, { level, volts });
    });

    // Sensores con nombre que llevan más de 30 min sin lectura (con la hora del GPS).
    configuredSlots(device).forEach((config) => {
        if (slots[config.index]) return;
        const ss = slotState(config.index);
        if (!ss.seenAt) ss.seenAt = t; // primera vez que lo vemos: empieza a contar desde ahora
        if (!ss.offline && t - ss.seenAt >= OFFLINE_MS) {
            ss.offline = true;
            push(ss, 'eyeOffline', config, { minutes: Math.round((t - ss.seenAt) / 60_000) });
        }
    });

    states.set(device.id, state);
    return events;
}

// Vehículos que no reportan hace más de 6 horas se olvidan (memoria).
setInterval(() => {
    const limit = Date.now() - 6 * 3_600_000;
    for (const [id, state] of states) if (state.touched < limit) states.delete(id);
}, 30 * 60_000).unref();

// ---------- Avisos ----------
const fmt = (value, unit) => (value === null || value === undefined ? '--' : `${Math.round(value * 10) / 10} ${unit}`);

function messageOf(event, device, position) {
    const vehicle = vehicleNameOf(device);
    const where = event.place ? ` (${event.place})` : '';
    const sensor = `${event.sensor}${where}`;
    const d = event.details || {};
    let title = INFO[event.type].title;
    let emoji = INFO[event.type].emoji;
    let detail;
    if (event.type === 'eyeRange') {
        if (d.back) {
            title = 'Sensor de vuelta en rango';
            emoji = '✅';
            detail = `${sensor} volvió a la normalidad: ${fmt(d.temp, '°C')}${d.humidity !== null && d.humidity !== undefined ? `, humedad ${fmt(d.humidity, '%')}` : ''}.`;
        } else {
            detail = d.problems
                .map((p) => (p.what === 'temp'
                    ? `${sensor} está a ${fmt(p.value, '°C')} (${p.below ? 'mínimo' : 'máximo'} ${fmt(p.limit, '°C')})`
                    : `${sensor} tiene ${fmt(p.value, '%')} de humedad (máximo ${fmt(p.limit, '%')})`))
                .join('. ');
            detail += '.';
        }
    } else if (event.type === 'eyeDoor') {
        detail = `Se abrió ${sensor}.`;
    } else if (event.type === 'eyeMovement') {
        detail = `Se detectó movimiento en ${sensor}${d.count !== null && d.count !== undefined ? ` (${d.count} movimientos)` : ''}.`;
    } else if (event.type === 'eyeBattery') {
        const level = d.level !== null && d.level !== undefined ? `${d.level} %` : d.volts !== null && d.volts !== undefined ? `${d.volts} V` : 'baja';
        detail = `La pila de ${sensor} está en ${level}. Cámbiala pronto.`;
    } else if (d.back) {
        title = 'Sensor volvió a reportar';
        emoji = '✅';
        detail = `${sensor} volvió a enviar lecturas.`;
    } else {
        detail = `${sensor} lleva ${d.minutes} minutos sin enviar lecturas. Revisa la pila, la distancia al equipo o el emparejamiento.`;
    }
    const when = formatDateTime(position?.fixTime);
    const url = mapsUrl(position);
    return {
        title: `${title}: ${vehicle}`,
        message: `${detail} ${when}`,
        telegram: {
            text: `${emoji} <b>${escapeHtml(title.toUpperCase())}</b>\n\n🚗 ${escapeHtml(vehicle)}\n${escapeHtml(detail)}\n🕒 ${escapeHtml(when)}`,
            button: url ? { text: 'Ver en el mapa', url } : null,
        },
    };
}

async function notify(alert, device, position, event) {
    const user = await userOf(alert.userId);
    if (!user || user.disabled) return;
    const msg = messageOf(event, device, position);
    webhooks.fire(alert.userId, event.type, webhooks.buildBody({
        event: event.type,
        alertKey: event.type,
        device,
        position,
        message: `${msg.title}. ${msg.message}`,
        details: { slot: event.slot, sensor: event.sensor, place: event.place, ...event.details },
    }));
    if (alert.command) {
        await traccar
            .sendCommand({ deviceId: device.id, type: alert.command.type, attributes: alert.command.attributes || {} })
            .catch((error) => console.error('[EYE] No se pudo enviar el comando:', error.message));
    }
    if (!alert.channels.length) return;
    delivery.deliver({
        users: [user],
        channels: alert.channels,
        title: msg.title,
        message: msg.message,
        type: event.type,
        urgent: event.type === 'eyeDoor' || (event.type === 'eyeRange' && !event.details?.back),
        telegram: msg.telegram,
    });
}

// Se llama con cada posición que reenvía Traccar.
async function evaluatePosition({ device, position }) {
    if (!device?.id || !position) return { events: [] };
    const alerts = enabledAlerts();
    if (!alerts.length) return { events: [] };
    const events = detect(device, position);
    if (!events.length) return { events: [] };
    const at = position.fixTime ? new Date(position.fixTime) : new Date();
    for (const alert of alerts) {
        const wanted = events.filter((e) => e.type === alert.type);
        if (!wanted.length) continue;
        // eslint-disable-next-line no-await-in-loop
        if (!(await covers(alert, device.id))) continue;
        if (!routes.inSchedule(alert.schedule, at)) continue;
        for (const event of wanted) {
            // eslint-disable-next-line no-await-in-loop
            await notify(alert, device, position, event).catch((error) => console.error('[EYE] No se pudo avisar:', error.message));
        }
    }
    return { events };
}

module.exports = {
    getAlerts,
    saveAlert,
    evaluatePosition,
    detect,
    readSlots,
    eyeAttributes,
    configOf,
    TYPES,
    _reset: () => {
        states.clear();
        caches.clear();
        enabledCache = { at: 0, rows: [], version: -1 };
    },
};
