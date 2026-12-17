const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const channelConfig = require('../../integrations/channelConfig');
const delivery = require('../delivery/service');
const ecodriving = require('../ecodriving/service');
const routes = require('../routes/service');
const webhooks = require('../webhooks/service');
const assignments = require('../alertAssignments/service');
const membership = require('../tenants/membership');
const { vehicleNameOf } = require('../alerts/messages');
const { escapeHtml, formatDateTime, mapsUrl } = require('../../utils/format');
const { HttpError } = require('../../utils/http');
const { createCache, setOf } = require('../../utils/cache');

// ===================================================================
// ALERTAS DE CONDUCCIÓN (Ecodriving)
// ===================================================================
// Con cada posición que reenvía Traccar, la API compara con la posición
// anterior del mismo vehículo y detecta, con los MISMOS umbrales del
// reporte Modo de conducción (Configuración → Ecodriving, o los
// personalizados del dispositivo):
//   harshAcceleration  aceleración brusca
//   harshBraking       frenado brusco
//   harshCornering     giro brusco
//   ecoSpeeding        exceso de velocidad (límite de Ecodriving)
// Cada usuario las enciende en Alertas (como las de ruta) y elige
// canales, vehículos, horario, comando y webhook.
// ===================================================================

const TYPES = ['harshAcceleration', 'harshBraking', 'harshCornering', 'ecoSpeeding'];
const CHANNELS = delivery.ALL;
const CACHE_MS = 60_000;

const INFO = {
    harshAcceleration: { emoji: '🚀', title: 'Aceleración brusca' },
    harshBraking: { emoji: '🛑', title: 'Frenado brusco' },
    harshCornering: { emoji: '↪️', title: 'Giro brusco' },
    ecoSpeeding: { emoji: '⚠️', title: 'Exceso de velocidad' },
};

// ---------- Base de datos ----------
const parse = (text, fallback) => {
    try {
        return text ? JSON.parse(text) : fallback;
    } catch {
        return fallback;
    }
};

const selectUser = db.prepare('SELECT * FROM eco_alerts WHERE user_id = ?');
const selectOne = db.prepare('SELECT * FROM eco_alerts WHERE user_id = ? AND type = ?');
const selectEnabled = db.prepare('SELECT * FROM eco_alerts WHERE enabled = 1');
const upsertAlert = db.prepare(`
    INSERT INTO eco_alerts (user_id, type, enabled, device_ids, channels, schedule, command, updated_at)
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
    return { alerts, channels: channelConfig.enabledChannels(membership.managerOf(user.id)), thresholds: ecodriving.view().settings };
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
        enabledCache = { at: Date.now(), rows: assignments.expand('eco', own), version: assignments.getVersion() };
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

// ---------- Detección ----------
const knotsToKmh = (value) => (Number.isFinite(Number(value)) ? Number(value) * 1.852 : 0);
const courseDifference = (a, b) => {
    const d = Math.abs(b - a) % 360;
    return d > 180 ? 360 - d : d;
};
const round = (value) => Math.round(value * 10) / 10;

// Estado de cada vehículo (en memoria): última posición, últimos avisos y exceso en curso.
const states = new Map();

// Devuelve los eventos que produce esta posición (sin avisar).
function detect(device, position, config, now = Date.now()) {
    const t = Date.parse(position?.fixTime || position?.deviceTime || '');
    if (!Number.isFinite(t)) return [];
    const point = {
        t,
        speed: knotsToKmh(position.speed),
        course: Number(position.course) || 0,
        reliable: position.valid !== false,
    };
    const state = states.get(device.id) || { last: null, fired: {}, speeding: null, touched: now };
    state.touched = now;
    const events = [];
    const cooldown = config.eventCooldown * 1000;
    const push = (type, details) => {
        if (point.t - (state.fired[type] ?? -Infinity) < cooldown) return;
        state.fired[type] = point.t;
        events.push({ type, details });
    };

    const prev = state.last;
    if (prev && point.t <= prev.t) return []; // posición vieja o repetida
    if (prev) {
        const dt = (point.t - prev.t) / 1000;
        if (dt <= config.maximumCalculationGap && prev.reliable && point.reliable) {
            const bothStopped = prev.speed < config.minimumMovingSpeed && point.speed < config.minimumMovingSpeed;
            const acceleration = (point.speed - prev.speed) / dt;
            if (!bothStopped && Math.abs(acceleration) <= config.noiseAcceleration) {
                const details = { fromKmh: round(prev.speed), toKmh: round(point.speed), seconds: round(dt), rate: round(acceleration) };
                if (acceleration >= config.accelerationThreshold) push('harshAcceleration', details);
                if (acceleration <= -config.brakingThreshold) push('harshBraking', details);
            }
            if (point.speed >= config.corneringMinimumSpeed) {
                const change = courseDifference(prev.course, point.course);
                const rate = change / dt;
                if (change >= config.corneringCourseChange && rate >= config.corneringAngularRate) {
                    push('harshCornering', { degrees: round(change), seconds: round(dt), speedKmh: round(point.speed) });
                }
            }
        }
    }

    // Exceso: un aviso por episodio, después de la duración mínima.
    if (point.reliable) {
        if (point.speed > config.speedingLimit) {
            const ep = state.speeding;
            if (!ep || (point.t - ep.lastT) / 1000 > config.speedingMaximumGap) {
                state.speeding = { start: point.t, lastT: point.t, max: point.speed, fired: false };
            } else {
                ep.lastT = point.t;
                ep.max = Math.max(ep.max, point.speed);
            }
            const current = state.speeding;
            if (!current.fired && (point.t - current.start) / 1000 >= config.speedingMinimumDuration) {
                current.fired = true;
                events.push({ type: 'ecoSpeeding', details: { speedKmh: round(point.speed), limitKmh: config.speedingLimit } });
            }
        } else {
            state.speeding = null;
        }
    }

    state.last = point;
    states.set(device.id, state);
    return events;
}

// Vehículos que no reportan hace más de 6 horas se olvidan (memoria).
setInterval(() => {
    const limit = Date.now() - 6 * 3_600_000;
    for (const [id, state] of states) if (state.touched < limit) states.delete(id);
}, 30 * 60_000).unref();

// ---------- Avisos ----------
function messageOf(type, device, details, position) {
    const vehicle = vehicleNameOf(device);
    const info = INFO[type];
    let detail;
    if (type === 'harshAcceleration') detail = `Pasó de ${details.fromKmh} a ${details.toKmh} km/h en ${details.seconds} s.`;
    else if (type === 'harshBraking') detail = `Bajó de ${details.fromKmh} a ${details.toKmh} km/h en ${details.seconds} s.`;
    else if (type === 'harshCornering') detail = `Giró ${details.degrees}° en ${details.seconds} s a ${details.speedKmh} km/h.`;
    else detail = `Va a ${details.speedKmh} km/h (límite ${details.limitKmh} km/h).`;
    const when = formatDateTime(position?.fixTime);
    const url = mapsUrl(position);
    return {
        title: `${info.title}: ${vehicle}`,
        message: `${detail} ${when}`,
        telegram: {
            text: `${info.emoji} <b>${escapeHtml(info.title.toUpperCase())}</b>\n\n🚗 ${escapeHtml(vehicle)}\n${escapeHtml(detail)}\n🕒 ${escapeHtml(when)}`,
            button: url ? { text: 'Ver en el mapa', url } : null,
        },
    };
}

async function notify(alert, device, position, event) {
    const user = await userOf(alert.userId);
    if (!user || user.disabled) return;
    const msg = messageOf(event.type, device, event.details, position);
    webhooks.fire(alert.userId, event.type, webhooks.buildBody({
        event: event.type,
        alertKey: event.type,
        device,
        position,
        message: `${msg.title}. ${msg.message}`,
        details: event.details,
    }));
    if (alert.command) {
        await traccar
            .sendCommand({ deviceId: device.id, type: alert.command.type, attributes: alert.command.attributes || {} })
            .catch((error) => console.error('[ECODRIVING] No se pudo enviar el comando:', error.message));
    }
    if (!alert.channels.length) return;
    delivery.deliver({
        users: [user],
        channels: alert.channels,
        title: msg.title,
        message: msg.message,
        type: event.type,
        urgent: event.type === 'ecoSpeeding',
        telegram: msg.telegram,
    });
}

// Se llama con cada posición que reenvía Traccar.
async function evaluatePosition({ device, position }) {
    if (!device?.id || !position) return { events: [] };
    const alerts = enabledAlerts();
    // Sin alertas encendidas no se guarda estado (no hay nada que avisar).
    if (!alerts.length) return { events: [] };
    const events = detect(device, position, ecodriving.resolveForDevice(device));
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
            await notify(alert, device, position, event).catch((error) => console.error('[ECODRIVING] No se pudo avisar:', error.message));
        }
    }
    return { events };
}

module.exports = {
    getAlerts,
    saveAlert,
    evaluatePosition,
    detect,
    TYPES,
    _reset: () => {
        states.clear();
        caches.clear();
        enabledCache = { at: 0, rows: [], version: -1 };
    },
};
