const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const channelConfig = require('../../integrations/channelConfig');
const delivery = require('../delivery/service');
const mailer = require('../templates/mailer');
const membership = require('../tenants/membership');
const { vehicleNameOf } = require('../alerts/messages');
const { escapeHtml } = require('../../utils/format');
const { HttpError, toId } = require('../../utils/http');

// ===================================================================
// SERVICIOS Y MANTENIMIENTOS DE CADA VEHÍCULO
// ===================================================================
// Se crean en Dispositivo → Servicios y mantenimientos. Tres tipos:
//   odometer → cada X km     (odómetro: atributo totalDistance de Traccar)
//   hours    → cada X horas de motor (atributo hours de Traccar)
//   days     → cada X días   (fecha del último servicio)
// La API los revisa sola:
//   - con cada posición que reenvía Traccar (odómetro y horas);
//   - cada 30 minutos (días).
// Avisa UNA vez cuando está "próximo" (faltan menos de lo indicado) y UNA
// vez cuando "vence", por los canales elegidos. Si "Renovar al expirar"
// está activo, al vencer empieza solo el siguiente ciclo.
// Reciben: los usuarios del vehículo, quien creó el servicio y los correos
// extra del servicio.
// ===================================================================

const TYPES = ['odometer', 'hours', 'days'];
const CHANNELS = [...delivery.ALL, 'email'];
const UNIT = { odometer: 'km', hours: 'h', days: 'días' };
const DAY_MS = 86_400_000;
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;

// ---------- Base de datos ----------
const listStatement = db.prepare('SELECT * FROM vehicle_services WHERE device_id = ? ORDER BY id');
const listAll = db.prepare('SELECT * FROM vehicle_services ORDER BY device_id, id');
const enabledByDevice = db.prepare('SELECT * FROM vehicle_services WHERE device_id = ? AND enabled = 1');
const enabledDays = db.prepare("SELECT * FROM vehicle_services WHERE type = 'days' AND enabled = 1");
const getStatement = db.prepare('SELECT * FROM vehicle_services WHERE id = ?');
const deleteStatement = db.prepare('DELETE FROM vehicle_services WHERE id = ?');
const deleteLog = db.prepare('DELETE FROM vehicle_service_log WHERE service_id = ?');
const insertStatement = db.prepare(`
    INSERT INTO vehicle_services (device_id, name, type, interval_value, last_value, last_date, notify_before, renew,
        description, emails, channels, enabled, created_by)
    VALUES (@deviceId, @name, @type, @interval, @lastValue, @lastDate, @notifyBefore, @renew,
        @description, @emails, @channels, @enabled, @createdBy)
`);
const updateStatement = db.prepare(`
    UPDATE vehicle_services SET name = @name, type = @type, interval_value = @interval, last_value = @lastValue,
        last_date = @lastDate, notify_before = @notifyBefore, renew = @renew, description = @description,
        emails = @emails, channels = @channels, enabled = @enabled, status = 'ok', notified_soon = 0, notified_due = 0,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
`);
const saveState = db.prepare(`
    UPDATE vehicle_services SET status = @status, current_value = @current, notified_soon = @notifiedSoon,
        notified_due = @notifiedDue, last_value = @lastValue, last_date = @lastDate, updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
`);
const insertLog = db.prepare('INSERT INTO vehicle_service_log (service_id, device_id, event, value, user_id) VALUES (?, ?, ?, ?, ?)');
const lastLogs = db.prepare('SELECT event, value, user_id, created_at FROM vehicle_service_log WHERE service_id = ? ORDER BY id DESC LIMIT 5');

// ---------- Lecturas del vehículo ----------
const round = (value, digits = 1) => Math.round(Number(value) * 10 ** digits) / 10 ** digits;

const readingsOf = (position) => {
    const attributes = position?.attributes || {};
    const meters = Number(attributes.totalDistance ?? attributes.odometer);
    const ms = Number(attributes.hours);
    return {
        odometer: Number.isFinite(meters) ? round(meters / 1000, 3) : null,
        hours: Number.isFinite(ms) ? round(ms / 3_600_000, 2) : null,
    };
};

const today = () => new Date().toISOString().slice(0, 10);
const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

// Estado de un servicio con la lectura actual.
function compute(row, readings, now = Date.now()) {
    const interval = Number(row.interval_value);
    if (row.type === 'days') {
        const last = row.last_date || today();
        const dueDate = addDays(last, interval);
        const remaining = Math.ceil((Date.parse(`${dueDate}T00:00:00Z`) - now) / DAY_MS);
        return finish(row, { current: null, due: dueDate, remaining, interval });
    }
    const current = readings?.[row.type] ?? row.current_value ?? null;
    const due = Number(row.last_value || 0) + interval;
    const remaining = current === null ? null : round(due - current, 2);
    return finish(row, { current, due, remaining, interval });
}

function finish(row, { current, due, remaining, interval }) {
    let status = 'ok';
    if (remaining !== null && remaining <= 0) status = 'due';
    else if (remaining !== null && Number(row.notify_before) > 0 && remaining <= Number(row.notify_before)) status = 'soon';
    const progress = remaining === null ? 0 : Math.max(0, Math.min(1, (interval - remaining) / interval));
    return { status, current, due, remaining, progress: round(progress, 3) };
}

const parseChannels = (text) => {
    try {
        const list = JSON.parse(text);
        return Array.isArray(list) ? list.filter((c) => CHANNELS.includes(c)) : ['web'];
    } catch {
        return ['web'];
    }
};

const view = (row, readings) => ({
    id: row.id,
    deviceId: row.device_id,
    name: row.name,
    type: row.type,
    unit: UNIT[row.type],
    interval: row.interval_value,
    lastValue: row.last_value,
    lastDate: row.last_date,
    notifyBefore: row.notify_before,
    renew: Boolean(row.renew),
    description: row.description || '',
    emails: row.emails || '',
    channels: parseChannels(row.channels),
    enabled: Boolean(row.enabled),
    ...compute(row, readings),
    history: lastLogs.all(row.id).map((log) => ({ event: log.event, value: log.value, userId: log.user_id, at: log.created_at })),
});

const availableChannels = () => ({ ...channelConfig.enabledChannels(), email: mailer.status().smtpConfigured });

// ---------- Permisos ----------
async function deviceFor(user, auth, deviceId, write) {
    if (write && (user.readonly || user.deviceReadonly)) {
        throw new HttpError(403, 'Tu usuario no puede modificar los servicios de los vehículos');
    }
    const device = await traccar.getDeviceForUser(auth, deviceId);
    if (!device) throw new HttpError(404, 'No tienes acceso a ese vehículo');
    return device;
}

async function serviceFor(user, auth, serviceId, write) {
    const row = getStatement.get(toId(serviceId));
    if (!row) throw new HttpError(404, 'Servicio no encontrado');
    const device = await deviceFor(user, auth, row.device_id, write);
    return { row, device };
}

const latestReadings = async (deviceId) => readingsOf(await traccar.getLatestPosition(deviceId).catch(() => null));

// ---------- Validación ----------
function clean(body, readings) {
    const b = body || {};
    const name = String(b.name || '').trim();
    if (!name || name.length > 80) throw new HttpError(400, 'Escribe el nombre del servicio (máximo 80 caracteres)');
    if (!TYPES.includes(b.type)) throw new HttpError(400, 'Elige cuándo vence: odómetro, horas del motor o días');

    const interval = Number(b.interval);
    if (!Number.isFinite(interval) || interval <= 0 || interval > 10_000_000) throw new HttpError(400, 'El intervalo debe ser un número mayor que 0');
    const notifyBefore = b.notifyBefore === '' || b.notifyBefore === undefined || b.notifyBefore === null ? 0 : Number(b.notifyBefore);
    if (!Number.isFinite(notifyBefore) || notifyBefore < 0 || notifyBefore >= interval) {
        throw new HttpError(400, '«Avisar cuando falten» debe ser 0 o un número menor que el intervalo');
    }

    let lastValue = null;
    let lastDate = null;
    if (b.type === 'days') {
        lastDate = b.lastDate ? String(b.lastDate) : today();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(lastDate) || Number.isNaN(Date.parse(lastDate))) throw new HttpError(400, 'La fecha del último servicio no es válida');
    } else {
        const raw = b.lastValue === '' || b.lastValue === undefined || b.lastValue === null ? readings?.[b.type] ?? 0 : b.lastValue;
        lastValue = Number(raw);
        if (!Number.isFinite(lastValue) || lastValue < 0) throw new HttpError(400, 'El valor del último servicio debe ser un número');
    }

    const channels = [...new Set((Array.isArray(b.channels) ? b.channels : ['web']).filter((c) => CHANNELS.includes(c)))];
    if (!channels.length) throw new HttpError(400, 'Elige al menos un canal para los avisos');

    const emails = String(b.emails || '')
        .split(/[,;\s]+/)
        .map((e) => e.trim())
        .filter(Boolean);
    const invalid = emails.find((e) => !EMAIL_RE.test(e));
    if (invalid) throw new HttpError(400, `Correo no válido: ${invalid}`);

    const description = String(b.description || '').trim();
    if (description.length > 500) throw new HttpError(400, 'La descripción es muy larga (máximo 500 caracteres)');

    return {
        name,
        type: b.type,
        interval,
        lastValue,
        lastDate,
        notifyBefore,
        renew: b.renew ? 1 : 0,
        description,
        emails: emails.join(', '),
        channels: JSON.stringify(channels),
        enabled: b.enabled === false ? 0 : 1,
    };
}

// ---------- API ----------
async function list(user, auth, deviceId) {
    const id = toId(deviceId);
    await deviceFor(user, auth, id, false);
    const readings = await latestReadings(id);
    return {
        readings,
        channels: availableChannels(),
        services: listStatement.all(id).map((row) => view(row, readings)),
    };
}

// Todos los servicios de los vehículos a los que la persona tiene acceso
// (Perfil → Mis servicios). Las lecturas salen de las últimas posiciones.
async function mine(user, auth) {
    // Vehículos (sin sus atributos: solo hace falta id y nombre) y posiciones, a la vez.
    const [devices, positions] = await Promise.all([
        traccar.asUser(auth, '/api/devices?excludeAttributes=true'),
        traccar.asUser(auth, '/api/positions').catch(() => []),
    ]);
    const readingsByDevice = {};
    (Array.isArray(positions) ? positions : []).forEach((p) => {
        readingsByDevice[p.deviceId] = readingsOf(p);
    });
    const list = Array.isArray(devices) ? devices : [];
    const ids = new Set(list.map((d) => d.id));
    const names = Object.fromEntries(list.map((d) => [d.id, d.name || d.uniqueId]));
    const services = listAll
        .all()
        .filter((row) => ids.has(row.device_id))
        .map((row) => ({ deviceId: row.device_id, deviceName: names[row.device_id], ...view(row, readingsByDevice[row.device_id] || { odometer: null, hours: null }) }));
    return {
        channels: availableChannels(),
        devices: list.map((d) => ({ id: d.id, name: d.name || d.uniqueId, readings: readingsByDevice[d.id] || { odometer: null, hours: null } })),
        services,
    };
}

async function create(user, auth, deviceId, body) {
    const id = toId(deviceId);
    const device = await deviceFor(user, auth, id, true);
    const readings = await latestReadings(id);
    const data = clean(body, readings);
    const { lastInsertRowid } = insertStatement.run({ ...data, deviceId: id, createdBy: user.id });
    await evaluateRows(device, [getStatement.get(lastInsertRowid)], readings);
    return view(getStatement.get(lastInsertRowid), readings);
}

async function update(user, auth, serviceId, body) {
    const { row, device } = await serviceFor(user, auth, serviceId, true);
    const readings = await latestReadings(row.device_id);
    updateStatement.run({ ...clean(body, readings), id: row.id });
    await evaluateRows(device, [getStatement.get(row.id)], readings);
    return view(getStatement.get(row.id), readings);
}

async function remove(user, auth, serviceId) {
    const { row } = await serviceFor(user, auth, serviceId, true);
    db.transaction(() => {
        deleteLog.run(row.id);
        deleteStatement.run(row.id);
    })();
    return { deleted: true };
}

// "Servicio realizado": el siguiente ciclo empieza con la lectura de hoy.
async function done(user, auth, serviceId, body = {}) {
    const { row } = await serviceFor(user, auth, serviceId, true);
    const readings = await latestReadings(row.device_id);
    let lastValue = row.last_value;
    let lastDate = row.last_date;
    if (row.type === 'days') {
        lastDate = body.date && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : today();
    } else {
        const value = body.value !== undefined && body.value !== '' ? Number(body.value) : readings[row.type];
        if (!Number.isFinite(value) || value < 0) throw new HttpError(400, 'No hay lectura actual del vehículo: escribe el valor del servicio');
        lastValue = value;
    }
    const next = { ...row, last_value: lastValue, last_date: lastDate };
    const state = compute(next, readings);
    saveState.run({ id: row.id, status: state.status, current: state.current, notifiedSoon: 0, notifiedDue: 0, lastValue, lastDate });
    insertLog.run(row.id, row.device_id, 'done', row.type === 'days' ? null : lastValue, user.id);
    return view(getStatement.get(row.id), readings);
}

// ---------- Avisos ----------
const format = (value, unit) => `${Number(value).toLocaleString('es-EC', { maximumFractionDigits: 1 })} ${unit}`;

function messageOf(row, device, state, kind) {
    const vehicle = vehicleNameOf(device);
    const unit = UNIT[row.type];
    const title = kind === 'due' ? `Mantenimiento vencido: ${row.name}` : `Mantenimiento próximo: ${row.name}`;
    let detail;
    if (row.type === 'days') {
        detail = kind === 'due' ? `Venció el ${state.due}.` : `Vence el ${state.due} (faltan ${format(state.remaining, unit)}).`;
    } else {
        detail = kind === 'due'
            ? `Llegó a ${format(state.current, unit)} (vencía a los ${format(state.due, unit)}).`
            : `Faltan ${format(state.remaining, unit)} (vence a los ${format(state.due, unit)}).`;
    }
    const extra = row.description ? `\n${row.description}` : '';
    const message = `${vehicle}: ${detail}${extra}`;
    const icon = kind === 'due' ? '⚠️' : '🔧';
    return {
        title,
        message,
        html: `${icon} <b>${escapeHtml(title)}</b>\n\n🚗 ${escapeHtml(vehicle)}\n${escapeHtml(detail)}${row.description ? `\n\n${escapeHtml(row.description)}` : ''}`,
    };
}

async function recipientsOf(row) {
    const users = [];
    const deviceUsers = await traccar.getDeviceUsers(row.device_id).catch(() => []);
    users.push(...(Array.isArray(deviceUsers) ? deviceUsers : []));
    if (row.created_by && !users.some((u) => u.id === row.created_by)) {
        const creator = await traccar.getUser(row.created_by).catch(() => null);
        if (creator) users.push(creator);
    }
    return users.filter((u) => u && !u.disabled);
}

async function notify(row, device, state, kind) {
    const channels = parseChannels(row.channels);
    const users = await recipientsOf(row);
    const msg = messageOf(row, device, state, kind);
    const pushable = channels.filter((c) => c !== 'email');
    if (pushable.length) {
        delivery.deliver({
            users,
            channels: pushable,
            title: msg.title,
            message: msg.message,
            type: 'maintenance',
            urgent: kind === 'due',
            telegram: { text: msg.html },
        });
    }
    if (channels.includes('email')) {
        // Cada correo sale por el correo del gerente del destinatario (si tiene propio).
        const targets = new Map();
        users.forEach((u) => {
            const to = String(u.email || '').trim();
            if (EMAIL_RE.test(to) && !targets.has(to)) targets.set(to, membership.managerOf(u.id));
        });
        const ownerTenant = row.created_by ? membership.managerOf(row.created_by) : null;
        String(row.emails || '').split(/[,;\s]+/).filter((e) => EMAIL_RE.test(e)).forEach((to) => {
            if (!targets.has(to)) targets.set(to, ownerTenant);
        });
        await Promise.all([...targets].filter(([, tenant]) => mailer.status(tenant).smtpConfigured).map(([to, tenant]) =>
            mailer
                .send({ to, subject: msg.title, text: msg.message, html: `<p>${msg.html.replace(/\n/g, '<br>')}</p>`, tenant })
                .catch((error) => console.error('[SERVICIOS] No se pudo enviar el correo:', error.message))));
    }
}

// Revisa servicios de un vehículo con la lectura actual y avisa si toca.
async function evaluateRows(device, rows, readings) {
    for (const row of rows) {
        if (!row || !row.enabled) continue;
        let current = { ...row };
        let state = compute(current, readings);
        let { notified_soon: notifiedSoon, notified_due: notifiedDue } = current;

        if (state.status === 'soon' && !notifiedSoon) {
            notifiedSoon = 1;
            insertLog.run(row.id, row.device_id, 'soon', state.current, null);
            // eslint-disable-next-line no-await-in-loop
            await notify(current, device, state, 'soon').catch((error) => console.error('[SERVICIOS]', error.message));
        }
        if (state.status === 'due' && !notifiedDue) {
            notifiedDue = 1;
            insertLog.run(row.id, row.device_id, 'due', state.current, null);
            // eslint-disable-next-line no-await-in-loop
            await notify(current, device, state, 'due').catch((error) => console.error('[SERVICIOS]', error.message));
            if (row.renew) {
                // Siguiente ciclo: desde el punto en que vencía.
                current = row.type === 'days'
                    ? { ...current, last_date: state.due }
                    : { ...current, last_value: state.due };
                state = compute(current, readings);
                notifiedSoon = 0;
                notifiedDue = 0;
                insertLog.run(row.id, row.device_id, 'renewed', row.type === 'days' ? null : current.last_value, null);
            }
        }

        const changed = state.status !== row.status
            || notifiedSoon !== row.notified_soon
            || notifiedDue !== row.notified_due
            || current.last_value !== row.last_value
            || current.last_date !== row.last_date
            || (state.current !== null && Math.abs((row.current_value ?? -1e9) - state.current) >= 1);
        if (changed) {
            saveState.run({
                id: row.id,
                status: state.status,
                current: state.current,
                notifiedSoon,
                notifiedDue,
                lastValue: current.last_value,
                lastDate: current.last_date,
            });
        }
    }
}

// Con cada posición (la reenvía Traccar).
async function evaluatePosition({ device, position }) {
    const rows = enabledByDevice.all(Number(device.id)).filter((row) => row.type !== 'days');
    if (!rows.length) return;
    await evaluateRows(device, rows, readingsOf(position));
}

// Servicios por días (cada 30 minutos).
async function evaluateDays() {
    const byDevice = new Map();
    enabledDays.all().forEach((row) => byDevice.set(row.device_id, [...(byDevice.get(row.device_id) || []), row]));
    for (const [deviceId, rows] of byDevice) {
        // eslint-disable-next-line no-await-in-loop
        const device = await traccar.getDevice(deviceId).catch(() => null);
        if (!device) continue;
        // eslint-disable-next-line no-await-in-loop
        await evaluateRows(device, rows, null);
    }
}

let timer = null;
function start() {
    if (timer) return;
    timer = setInterval(() => evaluateDays().catch((error) => console.error('[SERVICIOS]', error.message)), 30 * 60_000);
    timer.unref();
    setTimeout(() => evaluateDays().catch((error) => console.error('[SERVICIOS]', error.message)), 15_000).unref();
}

module.exports = {
    mine, list, create, update, remove, done, evaluatePosition, evaluateDays, start, compute, readingsOf };
