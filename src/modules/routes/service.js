const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const channelConfig = require('../../integrations/channelConfig');
const delivery = require('../delivery/service');
const { HttpError } = require('../../utils/http');
const { vehicleNameOf } = require('../alerts/messages');
const { parseLineString, distanceMeters, distanceToLine } = require('./geometry');
const { routeMessage } = require('./messages');
const { createCache, setOf } = require('../../utils/cache');
const webhooks = require('../webhooks/service');
const assignments = require('../alertAssignments/service');
const membership = require('../tenants/membership');

// ===================================================================
// RUTAS: alertas de inicio, fin y desvío
// ===================================================================
// Una ruta es una geocerca de Traccar tipo línea con attributes.route = true
// (se dibuja en la web, pantalla Rutas). El primer punto es el inicio y el
// último el final. Atributos opcionales de la ruta:
//   routeWidth   metros a cada lado de la línea antes de considerar desvío (100)
//   routeRadius  radio del punto de inicio y del final (150)
//
// Con cada posición que reenvía Traccar, para cada vehículo y ruta vigilada:
//   inicio  → estaba en el punto de inicio y sale avanzando por la ruta
//   fin     → con la ruta empezada, llega al punto final
//   desvío  → con la ruta empezada, se aleja más del corredor (2 posiciones
//             seguidas, para no avisar por un salto del GPS). Vuelve a
//             avisar solo si regresa a la ruta y se sale otra vez.
// Las alertas son por usuario (Alertas → Recomendadas) y salen por los
// canales elegidos que estén activos en Servidor → Canales.
// ===================================================================

const TYPES = ['routeStart', 'routeEnd', 'routeDeviation'];
const CHANNELS = delivery.ALL;
const DEFAULT_WIDTH = 100;
const DEFAULT_RADIUS = 150;
const STALE_HOURS = 24; // una ruta empezada sin terminar se olvida a las 24 h
const CACHE_MS = 60_000;

// ---------------- caché simple ----------------
// Las consultas iguales en curso se comparten (ver utils/cache.js).
const caches = createCache({ ttl: CACHE_MS });
const cached = (key, loader, ttl) => caches.get(key, loader, ttl);
const forget = (prefix) => caches.forget(prefix);

const isRoute = (geofence) => geofence?.attributes?.route === true || geofence?.attributes?.route === 'true';

// Rectángulo que contiene la ruta con un margen holgado (el doble del mayor
// entre el ancho del corredor y el radio): fuera de él no hace falta medir.
const boxOf = (line, margin) => {
    const lats = line.map((p) => p.lat);
    const lons = line.map((p) => p.lon);
    const minLat = Math.min(...lats);
    const maxLat = Math.max(...lats);
    const cos = Math.max(0.01, Math.cos((Math.max(Math.abs(minLat), Math.abs(maxLat)) * Math.PI) / 180));
    const dLat = (margin * 2) / 110540;
    const dLon = (margin * 2) / (111320 * cos);
    return { minLat: minLat - dLat, maxLat: maxLat + dLat, minLon: Math.min(...lons) - dLon, maxLon: Math.max(...lons) + dLon };
};
const inBox = (box, point) => point.lat >= box.minLat && point.lat <= box.maxLat && point.lon >= box.minLon && point.lon <= box.maxLon;

const toRoute = (geofence) => {
    const line = parseLineString(geofence.area);
    if (!line) return null;
    const width = Number(geofence.attributes?.routeWidth) || DEFAULT_WIDTH;
    const radius = Number(geofence.attributes?.routeRadius) || DEFAULT_RADIUS;
    return {
        id: geofence.id,
        name: geofence.name,
        line,
        start: line[0],
        end: line[line.length - 1],
        width,
        radius,
        box: boxOf(line, Math.max(width, radius)),
    };
};

// Rutas que ve un usuario (Traccar aplica sus permisos).
const routesOfUser = (userId) =>
    cached(`routes:${userId}`, async () => {
        const list = (await traccar.asService(`/api/geofences?userId=${Number(userId)}`)) || [];
        return list.filter(isRoute).map(toRoute).filter(Boolean);
    });

const userOf = (userId) => cached(`user:${userId}`, () => traccar.getUser(userId).catch(() => null));

const devicesOfUser = (userId) =>
    cached(`devices:${userId}`, async () => {
        const list = (await traccar.asService(`/api/devices?userId=${Number(userId)}&excludeAttributes=true`)) || [];
        return new Set(list.map((device) => device.id));
    });

// ---------------- configuración por usuario ----------------
const parse = (text, fallback) => {
    try {
        const value = JSON.parse(text);
        return value ?? fallback;
    } catch {
        return fallback;
    }
};

// Columnas añadidas después de la migración 12 (sin migración nueva): se crean
// una sola vez al cargar el módulo, solo si faltan.
//   schedule  JSON { grid, tz }  grid = 168 caracteres '0'/'1' (lunes primero,
//             24 horas por día, igual que la cuadrícula de la web) y tz = zona
//             horaria IANA. NULL = las 24 horas.
//   command   JSON { type, attributes, description }  comando que se envía al
//             vehículo cuando la alerta salta. NULL = ninguno.
const alertColumns = db.prepare('PRAGMA table_info(route_alerts)').all().map((column) => column.name);
['schedule', 'command'].forEach((column) => {
    if (!alertColumns.includes(column)) db.exec(`ALTER TABLE route_alerts ADD COLUMN ${column} TEXT`);
});

const rowToAlert = (row) => ({
    type: row.type,
    enabled: Boolean(row.enabled),
    routeIds: parse(row.route_ids, null), // null = todas las rutas del usuario
    deviceIds: parse(row.device_ids, null), // null = todos sus vehículos
    channels: parse(row.channels, ['web']),
    schedule: parse(row.schedule, null),
    command: parse(row.command, null),
});

// ---------------- horario ----------------
const validTimeZone = (tz) => {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
};

// Devuelve { grid, tz } o null (= 24 horas). Una cuadrícula toda en 1 o toda en 0 equivale a "sin horario".
function cleanSchedule(value) {
    if (value === null || value === undefined) return null;
    const grid = String(value.grid || '');
    if (!/^[01]{168}$/.test(grid)) throw new HttpError(400, 'El horario no es válido');
    if (!grid.includes('1') || !grid.includes('0')) return null;
    const tz = validTimeZone(value.tz) ? value.tz : 'America/Guayaquil';
    return { grid, tz };
}

const WEEKDAYS = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
// ¿Está encendido el horario en este momento? (sin horario = siempre)
function inSchedule(schedule, at = new Date()) {
    if (!schedule?.grid) return true;
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: schedule.tz, weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(at);
    const day = WEEKDAYS[parts.find((p) => p.type === 'weekday')?.value];
    const hour = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
    if (day === undefined || !Number.isFinite(hour)) return true;
    return schedule.grid[day * 24 + hour] === '1';
}

// ---------------- comando ----------------
function cleanCommand(value) {
    if (value === null || value === undefined) return null;
    const type = String(value.type || '');
    if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(type)) throw new HttpError(400, 'El comando no es válido');
    const attributes = value.attributes && typeof value.attributes === 'object' && !Array.isArray(value.attributes) ? value.attributes : {};
    return { type, attributes, description: String(value.description || '').slice(0, 120) };
}

const selectUser = db.prepare('SELECT * FROM route_alerts WHERE user_id = ?');
const selectOne = db.prepare('SELECT * FROM route_alerts WHERE user_id = ? AND type = ?');
const selectEnabled = db.prepare('SELECT * FROM route_alerts WHERE enabled = 1');
const upsertAlert = db.prepare(`
    INSERT INTO route_alerts (user_id, type, enabled, route_ids, device_ids, channels, schedule, command, updated_at)
    VALUES (@userId, @type, @enabled, @routeIds, @deviceIds, @channels, @schedule, @command, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id, type) DO UPDATE SET enabled = excluded.enabled, route_ids = excluded.route_ids,
        device_ids = excluded.device_ids, channels = excluded.channels, schedule = excluded.schedule,
        command = excluded.command, updated_at = excluded.updated_at
`);

function getAlerts(user) {
    const rows = selectUser.all(user.id);
    const alerts = {};
    TYPES.forEach((type) => {
        const row = rows.find((r) => r.type === type);
        alerts[type] = row ? rowToAlert(row) : { type, enabled: false, routeIds: null, deviceIds: null, channels: ['web'], schedule: null, command: null };
    });
    // Canales del gerente del usuario (si tiene propios) o los generales.
    return { alerts, channels: channelConfig.enabledChannels(membership.managerOf(user.id)) };
}

const cleanIds = (value) =>
    Array.isArray(value) ? [...new Set(value.map(Number).filter((id) => Number.isInteger(id) && id > 0))] : null;

async function saveAlert(user, auth, type, body = {}) {
    if (!TYPES.includes(type)) throw new HttpError(404, 'Tipo de alerta desconocido');
    const routeIds = cleanIds(body.routeIds);
    const deviceIds = cleanIds(body.deviceIds);
    const channels = Array.isArray(body.channels) ? [...new Set(body.channels.filter((c) => CHANNELS.includes(c)))] : ['web'];
    // Horario y comando: si el cuerpo no los trae se conservan los guardados (clientes antiguos).
    const previous = selectOne.get(user.id, type);
    const schedule = 'schedule' in body ? cleanSchedule(body.schedule) : parse(previous?.schedule, null);
    const command = 'command' in body ? cleanCommand(body.command) : parse(previous?.command, null);
    if (!channels.length && !command) throw new HttpError(400, 'Deja al menos un canal (o activa un comando)');

    // Solo rutas y vehículos que el usuario puede ver.
    if (routeIds?.length) {
        const visible = new Set(((await traccar.asUser(auth, '/api/geofences')) || []).filter(isRoute).map((g) => g.id));
        if (routeIds.some((id) => !visible.has(id))) throw new HttpError(403, 'Elegiste una ruta que no es tuya');
    }
    if (deviceIds?.length) {
        const visible = new Set(((await traccar.asUser(auth, '/api/devices?excludeAttributes=true')) || []).map((d) => d.id));
        if (deviceIds.some((id) => !visible.has(id))) throw new HttpError(403, 'Elegiste un vehículo que no es tuyo');
    }

    upsertAlert.run({
        userId: user.id,
        type,
        enabled: body.enabled === false ? 0 : 1,
        routeIds: routeIds && routeIds.length ? JSON.stringify(routeIds) : null,
        deviceIds: deviceIds && deviceIds.length ? JSON.stringify(deviceIds) : null,
        channels: JSON.stringify(channels),
        schedule: schedule ? JSON.stringify(schedule) : null,
        command: command ? JSON.stringify(command) : null,
    });
    forget(`routes:${user.id}`);
    forget(`devices:${user.id}`);
    // La lista de alertas activas se vuelve a leer en la próxima posición.
    enabledCache = { at: 0, rows: [], version: -1 };
    return getAlerts(user);
}

// ---------------- estado de cada vehículo en cada ruta ----------------
// Se guarda en memoria y en SQLite; a la base solo se escribe cuando el
// estado cambia (no con cada posición). Al reiniciar se vuelve a leer.
const selectState = db.prepare('SELECT * FROM route_state WHERE device_id = ? AND route_id = ?');
const NEUTRAL = Object.freeze({ atStart: false, active: false, deviated: false, offCount: 0, startedAt: null });
const isNeutral = (s) => !s.atStart && !s.active && !s.deviated && !s.offCount && !s.startedAt;
const sameState = (a, b) =>
    a.atStart === b.atStart && a.active === b.active && a.deviated === b.deviated && a.offCount === b.offCount && a.startedAt === b.startedAt;
const states = new Map(); // `${deviceId}:${routeId}` -> { state, touched }

function loadState(deviceId, routeId) {
    const key = `${deviceId}:${routeId}`;
    let entry = states.get(key);
    if (!entry) {
        const row = selectState.get(deviceId, routeId);
        const state = row
            ? { atStart: Boolean(row.at_start), active: Boolean(row.active), deviated: Boolean(row.deviated), offCount: row.off_count, startedAt: row.started_at }
            : NEUTRAL;
        entry = { state, touched: 0 };
        states.set(key, entry);
    }
    entry.touched = Date.now();
    return entry;
}

// Vehículo/ruta sin posiciones en 1 hora: se suelta de la memoria (queda en la base).
setInterval(() => {
    const limit = Date.now() - 3_600_000;
    for (const [key, entry] of states) if (entry.touched < limit) states.delete(key);
}, 10 * 60_000).unref();

// Limpieza (la llama la limpieza diaria): filas iguales al estado inicial
// (no aportan nada) y filas sin cambios en 7 días (ruta o vehículo borrado,
// o ruta empezada que ya venció a las 24 h).
const pruneStatement = db.prepare(`
    DELETE FROM route_state WHERE rowid IN (
        SELECT rowid FROM route_state
        WHERE (at_start = 0 AND active = 0 AND deviated = 0 AND off_count = 0) OR updated_at < datetime('now', '-7 days')
        LIMIT 5000)
`);
function pruneState() {
    let total = 0;
    for (;;) {
        const { changes } = pruneStatement.run();
        total += changes;
        if (changes < 5000) break;
    }
    return total;
}
const saveState = db.prepare(`
    INSERT INTO route_state (device_id, route_id, at_start, active, deviated, off_count, started_at, updated_at)
    VALUES (@deviceId, @routeId, @atStart, @active, @deviated, @offCount, @startedAt, CURRENT_TIMESTAMP)
    ON CONFLICT(device_id, route_id) DO UPDATE SET at_start = excluded.at_start, active = excluded.active,
        deviated = excluded.deviated, off_count = excluded.off_count, started_at = excluded.started_at,
        updated_at = excluded.updated_at
`);

// Avanza la "máquina de estados" con una posición. Devuelve los eventos.
function step(state, route, point, now = new Date()) {
    const s = { ...state };
    const events = [];
    const dStart = distanceMeters(point, route.start);
    const dEnd = distanceMeters(point, route.end);
    const dLine = distanceToLine(point, route.line);

    if (s.active && s.startedAt && now - new Date(s.startedAt) > STALE_HOURS * 3600_000) {
        Object.assign(s, { active: false, deviated: false, offCount: 0, startedAt: null });
    }

    if (dStart <= route.radius) {
        // En el punto de inicio: listo para empezar (o empezar de nuevo).
        if (!s.active || dEnd > route.radius) {
            s.atStart = true;
            if (s.active && dEnd > route.radius) Object.assign(s, { active: false, deviated: false, offCount: 0, startedAt: null });
        }
    } else if (s.atStart && !s.active) {
        // Salió del inicio: si va por la ruta, empezó.
        if (dLine <= route.width) {
            Object.assign(s, { active: true, atStart: false, deviated: false, offCount: 0, startedAt: now.toISOString() });
            events.push({ type: 'routeStart', distance: dLine });
        } else {
            s.atStart = false;
        }
    }

    if (s.active && !events.length) {
        if (dEnd <= route.radius) {
            events.push({ type: 'routeEnd', distance: dLine, startedAt: s.startedAt });
            Object.assign(s, { active: false, deviated: false, offCount: 0, startedAt: null, atStart: dStart <= route.radius });
        } else if (dLine > route.width) {
            s.offCount += 1;
            if (s.offCount >= 2 && !s.deviated) {
                s.deviated = true;
                events.push({ type: 'routeDeviation', distance: dLine });
            }
        } else {
            s.offCount = 0;
            s.deviated = false;
        }
    }
    return { state: s, events };
}

const recent = new Map();
const throttled = (key, ms = 60_000) => {
    const now = Date.now();
    if (recent.has(key) && now - recent.get(key) < ms) return true;
    recent.set(key, now);
    if (recent.size > 5000) for (const [k, t] of recent) if (now - t > ms) recent.delete(k);
    return false;
};

let enabledCache = { at: 0, rows: [], version: -1 };
// Alertas encendidas + copias para los usuarios a quienes se las asignaron.
const enabledAlerts = () => {
    if (Date.now() - enabledCache.at > 5000 || enabledCache.version !== assignments.getVersion()) {
        const own = selectEnabled.all().map((row) => ({ userId: row.user_id, ...rowToAlert(row) }));
        enabledCache = { at: Date.now(), rows: assignments.expand('route', own), version: assignments.getVersion() };
    }
    return enabledCache.rows;
};

async function covers(alert, deviceId) {
    if (alert.deviceIds && !setOf(alert.deviceIds).has(deviceId)) return false;
    // Asignada: además el vehículo debe ser del usuario que la recibe.
    if (alert.deviceIds && !alert.assignedBy) return true;
    const user = await userOf(alert.userId);
    if (!user || user.disabled) return false;
    if (user.administrator) return true;
    return (await devicesOfUser(alert.userId)).has(deviceId);
}

async function notify({ alert, event, route, device, position }) {
    const user = await userOf(alert.userId);
    if (!user || user.disabled) return null;
    // Comando guardado en la alerta: se envía al vehículo que generó el evento.
    if (alert.command) {
        await traccar
            .sendCommand({ deviceId: device.id, type: alert.command.type, attributes: alert.command.attributes || {} })
            .catch((error) => console.error('[RUTAS] No se pudo enviar el comando:', error.message));
    }
    if (!alert.channels.length) return null;
    const address = await traccar.geocode(position);
    const msg = routeMessage({
        type: event.type,
        vehicleName: vehicleNameOf(device),
        routeName: route.name,
        address,
        position,
        startedAt: event.startedAt,
        distance: event.distance,
        managerId: membership.managerOf(user.id),
    });
    return delivery.deliver({
        users: [user],
        channels: alert.channels,
        title: msg.title,
        message: msg.message,
        type: event.type,
        urgent: event.type === 'routeDeviation',
        createdBy: 0,
        telegram: msg.telegram,
    });
}

// Se llama con cada posición que reenvía Traccar.
async function evaluatePosition({ device, position }) {
    const alerts = enabledAlerts();
    if (!alerts.length || !device?.id || !Number.isFinite(Number(position?.latitude))) return { events: [] };

    // Las alertas se revisan a la vez (las consultas a Traccar se comparten en la caché).
    const flags = await Promise.all(alerts.map((alert) => covers(alert, device.id)));
    const mine = alerts.filter((alert, i) => flags[i]);
    if (!mine.length) return { events: [] };

    // Rutas vigiladas para este vehículo (de cada dueño de alerta).
    const watched = new Map(); // routeId -> route
    const lists = await Promise.all(mine.map((alert) => routesOfUser(alert.assignedBy || alert.userId)));
    mine.forEach((alert, i) => {
        const wanted = setOf(alert.routeIds);
        lists[i].filter((r) => !wanted || wanted.has(r.id)).forEach((r) => watched.set(r.id, r));
    });

    const point = { lat: Number(position.latitude), lon: Number(position.longitude) };
    const now = position.fixTime ? new Date(position.fixTime) : new Date();
    const fired = [];
    for (const route of watched.values()) {
        const entry = loadState(device.id, route.id);
        // Lejos de la ruta y sin nada pendiente: no hay nada que calcular.
        if (isNeutral(entry.state) && !inBox(route.box, point)) continue;
        const { state, events } = step(entry.state, route, point, now);
        if (!sameState(state, entry.state)) {
            entry.state = state;
            saveState.run({
                deviceId: device.id,
                routeId: route.id,
                atStart: state.atStart ? 1 : 0,
                active: state.active ? 1 : 0,
                deviated: state.deviated ? 1 : 0,
                offCount: state.offCount,
                startedAt: state.startedAt,
            });
        }
        for (const event of events) {
            if (throttled(`${device.id}:${route.id}:${event.type}`)) continue;
            fired.push({ type: event.type, routeId: route.id });
            for (const alert of mine.filter((a) => a.type === event.type && (!a.routeIds || setOf(a.routeIds).has(route.id)))) {
                // la ruta debe ser visible para el dueño de la alerta
                // eslint-disable-next-line no-await-in-loop
                const ownRoutes = await routesOfUser(alert.assignedBy || alert.userId);
                if (!ownRoutes.some((r) => r.id === route.id)) continue;
                // fuera del horario de la alerta no avisa ni envía comando
                if (!inSchedule(alert.schedule, now)) continue;
                webhooks.fire(alert.userId, event.type, webhooks.buildBody({
                    event: event.type,
                    alertKey: event.type,
                    device,
                    position,
                    message: `${webhooks.EVENT_TITLES[event.type]} · ${vehicleNameOf(device)} · ruta ${route.name}`,
                    details: { routeId: route.id, routeName: route.name, distanceMeters: event.distance ?? null },
                }));
                // eslint-disable-next-line no-await-in-loop
                await notify({ alert, event, route, device, position }).catch((error) => console.error('[RUTAS] No se pudo avisar:', error.message));
            }
        }
    }
    if (fired.length) console.log('[RUTAS]', { deviceId: device.id, events: fired });
    return { events: fired };
}

module.exports = {
    getAlerts,
    saveAlert,
    evaluatePosition,
    step,
    inSchedule,
    cleanSchedule,
    cleanCommand,
    pruneState,
    TYPES,
    _forgetCaches: () => {
        caches.clear();
        states.clear();
    },
};
