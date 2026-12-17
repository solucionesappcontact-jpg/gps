const fs = require('fs');
const roles = require('../../utils/roles');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const db = require('../../database/database');
const config = require('../../config/env');
const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');
const { serverTimeZone } = require('../../utils/serverTime');
const gateway = require('../video/gateway');
const transport = require('../video/transport');
const profiles = require('../video/profiles');
const media = require('../video/media');
const catalog = require('./catalog');
const { createLogLimiter } = require('../../utils/logLimit');

// ===================================================================
// EVENTOS DE LAS CÁMARAS (ADAS / DSM / punto ciego) CON FOTOS Y VIDEOS
// ===================================================================
// 1. La cámara detecta algo (fatiga, celular, choque frontal…) y lo envía
//    en su posición (0x0200). Lo leemos de:
//      · Traccar (forward): adasAlarm / dmsAlarm + alarmLabel;
//      · la pasarela (servidor 2): la trama completa (nivel, velocidad).
//    Un mismo evento llega por los dos lados: alarmLabel lo identifica.
// 2. Si el evento trae adjuntos, le pedimos a la cámara que los suba
//    (0x9208) a nuestro servidor de adjuntos (attachments.js).
// 3. La web los muestra en Video → Eventos y Video → Reportes.
// ===================================================================

const v = config.video;
const MSG_ATTACHMENT_REQUEST = 0x9208;
const DEDUPE_MS = 30 * 1000;
const MAX_LIST = 500;

let q = null;
const st = () => {
    if (!q) {
        q = {
            byLabel: db.prepare('SELECT * FROM video_events WHERE device_id = ? AND category = ? AND alarm_label = ?'),
            recent: db.prepare(`
                SELECT * FROM video_events
                WHERE device_id = ? AND category = ? AND code = ? AND alarm_label IS NULL
                  AND event_time BETWEEN ? AND ?
                ORDER BY id DESC LIMIT 1
            `),
            insert: db.prepare(`
                INSERT INTO video_events (device_id, category, code, type, level, speed, latitude, longitude, event_time,
                    alarm_label, attachments_expected, attachments_status, source, position_id)
                VALUES (@deviceId, @category, @code, @type, @level, @speed, @latitude, @longitude, @time,
                    @label, @expected, @attachmentsStatus, @source, @positionId)
            `),
            fill: db.prepare(`
                UPDATE video_events SET level = COALESCE(level, @level), speed = COALESCE(speed, @speed),
                    latitude = COALESCE(latitude, @latitude), longitude = COALESCE(longitude, @longitude)
                WHERE id = @id
            `),
            get: db.prepare('SELECT * FROM video_events WHERE id = ?'),
            byNumber: db.prepare('SELECT * FROM video_events WHERE alarm_number = ?'),
            setRequest: db.prepare('UPDATE video_events SET alarm_number = ?, attachments_status = ?, attachments_note = ? WHERE id = ?'),
            setAttachments: db.prepare('UPDATE video_events SET attachments_status = ?, attachments_note = ? WHERE id = ?'),
            files: db.prepare('SELECT * FROM video_event_files WHERE event_id = ? ORDER BY kind, name'),
            file: db.prepare('SELECT * FROM video_event_files WHERE id = ? AND event_id = ?'),
            fileByName: db.prepare('SELECT * FROM video_event_files WHERE event_id = ? AND name = ?'),
            addFile: db.prepare(`
                INSERT INTO video_event_files (event_id, name, kind, channel, size, path, mime)
                VALUES (@eventId, @name, @kind, @channel, @size, @path, @mime)
                ON CONFLICT(event_id, name) DO UPDATE SET size = MAX(video_event_files.size, excluded.size)
            `),
            progress: db.prepare('UPDATE video_event_files SET received = ? WHERE id = ?'),
            finish: db.prepare('UPDATE video_event_files SET complete = 1, received = size, path = ?, mime = ? WHERE id = ?'),
            review: db.prepare('UPDATE video_events SET status = ?, reviewed_by = ?, reviewed_at = ?, note = COALESCE(?, note) WHERE id = ?'),
            old: db.prepare('SELECT id FROM video_events WHERE event_time < ?'),
            remove: db.prepare('DELETE FROM video_events WHERE id = ?'),
        };
    }
    return q;
};

// ---------- Identificación del evento (16 bytes) ----------
// terminal(7) · hora BCD(6) · nº(1) · cantidad de adjuntos(1) · reservado(1)
function parseLabel(hex) {
    const clean = String(hex || '').trim().toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(clean)) return null;
    const buf = Buffer.from(clean, 'hex');
    return { hex: clean, buf, attachments: buf[14] };
}

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', bmp: 'image/bmp', mp4: 'video/mp4', wav: 'audio/wav', mp3: 'audio/mpeg', txt: 'text/plain' };
const mimeOf = (name) => MIME[String(name).split('.').pop().toLowerCase()] || 'application/octet-stream';

// ---------- Guardar un evento (sin repetir) ----------
function record({ deviceId, category, code, level = null, speed = null, latitude = null, longitude = null, time, label = null, source = 'traccar', positionId = null }) {
    const s = st();
    const parsed = parseLabel(label);
    const at = new Date(time && !Number.isNaN(new Date(time).getTime()) ? time : Date.now());
    const values = {
        deviceId,
        category,
        code: Number(code) || 0,
        type: catalog.typeOf(category, code).type,
        level: Number.isFinite(Number(level)) && level !== null ? Number(level) : null,
        speed: Number.isFinite(Number(speed)) && speed !== null ? Math.round(Number(speed) * 10) / 10 : null,
        latitude: Number.isFinite(Number(latitude)) && latitude !== null ? Number(latitude) : null,
        longitude: Number.isFinite(Number(longitude)) && longitude !== null ? Number(longitude) : null,
        time: at.toISOString(),
        label: parsed?.hex || null,
        expected: parsed?.attachments || 0,
        attachmentsStatus: parsed?.attachments ? 'pending' : 'none',
        source,
        positionId,
    };
    let existing = null;
    if (values.label) existing = s.byLabel.get(deviceId, category, values.label);
    else {
        existing = s.recent.get(deviceId, category, values.code,
            new Date(at.getTime() - DEDUPE_MS).toISOString(), new Date(at.getTime() + DEDUPE_MS).toISOString());
    }
    if (existing) {
        s.fill.run({ ...values, id: existing.id });
        return { event: s.get.get(existing.id), created: false };
    }
    const info = s.insert.run(values);
    return { event: s.get.get(info.lastInsertRowid), created: true };
}

// ---------- Pedir los adjuntos a la cámara (0x9208) ----------
function attachmentRequestBody({ host, port, label, number }) {
    const ip = Buffer.from(String(host), 'ascii');
    const ports = Buffer.alloc(4);
    ports.writeUInt16BE(port, 0); // TCP
    ports.writeUInt16BE(0, 2); // sin UDP
    const numberBuf = Buffer.alloc(32);
    numberBuf.write(String(number).slice(0, 32), 'ascii');
    return Buffer.concat([Buffer.from([ip.length]), ip, ports, Buffer.from(label, 'hex'), numberBuf, Buffer.alloc(16)]);
}

async function sendToCamera(device, msgId, body) {
    const session = gateway.sessionFor(device.uniqueId);
    if (session) return session.send(msgId, body, { timeoutMs: 10000 });
    return transport.send(device, profiles.resolve(device), msgId, body, { timeoutMs: 10000 });
}

async function requestAttachments(event, device) {
    const s = st();
    if (!event.alarm_label) {
        s.setAttachments.run('none', 'Este evento no trae identificación: la cámara no puede subir sus fotos.', event.id);
        return s.get.get(event.id);
    }
    const missing = [
        !v.enabled && 'el video está desactivado (VIDEO_ENABLED=false)',
        !v.attachmentEnabled && 'el servidor de adjuntos está apagado (VIDEO_ATTACHMENT_ENABLED=false)',
        !v.publicHost && 'falta VIDEO_PUBLIC_HOST en el .env de la API',
    ].filter(Boolean);
    if (missing.length) {
        s.setAttachments.run('error', `No se pidieron las fotos: ${missing.join(', ')}.`, event.id);
        return s.get.get(event.id);
    }
    const number = event.alarm_number || crypto.randomBytes(16).toString('hex');
    s.setRequest.run(number, 'requested', null, event.id);
    try {
        await sendToCamera(device, MSG_ATTACHMENT_REQUEST, attachmentRequestBody({ host: v.publicHost, port: v.attachmentPort, label: event.alarm_label, number }));
    } catch (error) {
        s.setAttachments.run('error', `La cámara no recibió el pedido de fotos: ${String(error.message).slice(0, 200)}`, event.id);
    }
    return s.get.get(event.id);
}

const later = (task) => setImmediate(() => Promise.resolve().then(task).catch((e) => console.warn('[VIDEO] Eventos:', e.message)));

// ---------- Desde Traccar (forward de posiciones) ----------
const KNOTS = 1.852;
async function onPosition({ device, position }) {
    const a = position?.attributes || {};
    const found = [['adasAlarm', 'adas'], ['dmsAlarm', 'dsm']].filter(([key]) => a[key] !== undefined && a[key] !== null && a[key] !== '');
    for (const [key, category] of found) {
        const { event, created } = record({
            deviceId: device.id,
            category,
            code: Number(a[key]),
            speed: Number.isFinite(Number(position.speed)) ? Number(position.speed) * KNOTS : null,
            latitude: position.latitude,
            longitude: position.longitude,
            time: position.fixTime || position.deviceTime || position.serverTime,
            label: a.alarmLabel,
            source: 'traccar',
            positionId: position.id || null,
        });
        if (created && event.attachments_expected > 0) {
            // eslint-disable-next-line no-await-in-loop
            await requestAttachments(event, device);
        }
    }
}

// ---------- Desde la pasarela (servidor 2): trama completa ----------
function readExtras(body) {
    const items = [];
    let offset = 28;
    while (offset + 2 <= body.length) {
        const id = body[offset];
        const length = body[offset + 1];
        items.push({ id, data: body.subarray(offset + 2, offset + 2 + length) });
        offset += 2 + length;
    }
    return items;
}

const coord = (value) => (value ? value / 1e6 : null);

// Lugar y velocidad de una posición 0x0200.
function basicsOf(body) {
    const status = body.readUInt32BE(4);
    let latitude = coord(body.readUInt32BE(8));
    let longitude = coord(body.readUInt32BE(12));
    if (latitude && status & 0x04) latitude = -latitude;
    if (longitude && status & 0x08) longitude = -longitude;
    return { latitude, longitude, baseSpeed: body.readUInt16BE(18) / 10 };
}

// Una posición 0x0200 → eventos ADAS (0x64), DSM (0x65) y punto ciego (0x67).
// extras: los de readExtras(body), si ya se leyeron.
function parseLocationEvents(body, extras = null) {
    if (!body || body.length < 28) return [];
    const { latitude, longitude, baseSpeed } = basicsOf(body);
    const events = [];
    (extras || readExtras(body)).forEach(({ id, data }) => {
        if ((id === 0x64 || id === 0x65) && data.length >= 47) {
            events.push({
                category: id === 0x64 ? 'adas' : 'dsm',
                code: data[5],
                level: data[6],
                speed: data[12] || baseSpeed,
                latitude,
                longitude,
                label: data.subarray(31, 47).toString('hex'),
            });
        } else if (id === 0x67 && data.length >= 41) {
            events.push({ category: 'bsd', code: data[5], level: null, speed: data[6] || baseSpeed, latitude, longitude, label: data.subarray(25, 41).toString('hex') });
        }
    });
    return events;
}

// Conducta anormal del conductor según la norma JT/T 1078 (tabla 15), en el
// extra 0x18 de la posición: bit 0 fatiga, bit 1 llamada, bit 2 fumar (y el
// nivel de fatiga 0–100). Es un ESTADO: sigue en 1 mientras dura, así que el
// evento se crea solo cuando se enciende (no en cada posición).
const BEHAVIORS = [
    [0x01, 0x01], // fatiga → DSM 0x01
    [0x02, 0x02], // llamada → DSM 0x02
    [0x04, 0x03], // fumar → DSM 0x03
];
const lastBehavior = new Map(); // id del equipo → { bits, at } de la posición anterior
function behaviorEvents(key, body, extras = null) {
    if (!body || body.length < 28) return [];
    const extra = (extras || readExtras(body)).find((e) => e.id === 0x18 && e.data.length >= 2);
    const bits = extra ? extra.data.readUInt16BE(0) : 0;
    const before = lastBehavior.get(key)?.bits || 0;
    lastBehavior.set(key, { bits, at: Date.now() });
    const turnedOn = bits & ~before;
    if (!turnedOn) return [];
    const { latitude, longitude, baseSpeed } = basicsOf(body);
    const level = extra && extra.data.length >= 3 ? extra.data[2] : null;
    return BEHAVIORS.filter(([bit]) => turnedOn & bit).map(([, code]) => ({
        category: 'dsm',
        code,
        level: code === 0x01 ? level : null,
        speed: baseSpeed,
        latitude,
        longitude,
        label: null,
    }));
}

function locationBodies(msgId, body) {
    if (msgId === 0x0200) return [body];
    if (msgId !== 0x0704 || body.length < 3) return [];
    const list = [];
    let offset = 3;
    while (offset + 2 <= body.length) {
        const length = body.readUInt16BE(offset);
        list.push(body.subarray(offset + 2, offset + 2 + length));
        offset += 2 + length;
    }
    return list;
}

// Dispositivo de Traccar por su identificador (con caché). Si Traccar no lo
// conoce, también se recuerda (NOT_FOUND_MS) para no preguntarle con cada posición.
const DEVICE_MS = 10 * 60_000;
const NOT_FOUND_MS = 5 * 60_000;
const deviceCache = new Map(); // id → { device | null, at }
async function deviceByIds(ids) {
    const now = Date.now();
    for (const id of ids) {
        const hit = deviceCache.get(id);
        if (hit && now - hit.at < (hit.device ? DEVICE_MS : NOT_FOUND_MS)) return hit.device;
    }
    for (const id of ids) {
        // eslint-disable-next-line no-await-in-loop
        const list = await traccar.asService(`/api/devices?uniqueId=${encodeURIComponent(id)}`).catch(() => null);
        if (Array.isArray(list) && list.length) {
            ids.forEach((other) => deviceCache.set(other, { device: list[0], at: Date.now() }));
            return list[0];
        }
        // Sin respuesta de Traccar (caído): no se recuerda como «no existe».
        if (!Array.isArray(list)) return null;
    }
    ids.forEach((other) => deviceCache.set(other, { device: null, at: Date.now() }));
    return null;
}

// Para revisar en el registro (pm2 logs) qué datos extra manda cada cámara
// en sus posiciones: se anota cada tipo nuevo una sola vez. Si nunca aparece
// 0x64 (ADAS) ni 0x65 (DSM), la cámara no está enviando alertas a la plataforma.
const extrasSeen = new Map(); // id del equipo → Set de extras
// Extras del fabricante (0x80–0xFF): muchas marcas mandan ahí sus alertas
// propias. Se anota su contenido (máximo 30 por hora y equipo) para poder
// entenderlas: los que llegan de vez en cuando (posibles eventos) cada vez;
// los que vienen en casi todas las posiciones, solo las 3 primeras.
const VENDOR_LOG_PER_HOUR = 30;
const extraCounts = new Map(); // id del equipo → { positions, ids: Map(id → veces), at }
const vendorLogged = new Map(); // id del equipo → { hour, count }
// Además, un tope GLOBAL por minuto para cada tipo de aviso (muchas cámaras a la vez).
const allowLog = createLogLimiter({ perMinute: v.logLinesPerMinute, label: '[EVENTOS]' });
function noteVendor(key, id, data) {
    const hour = Math.floor(Date.now() / 3600000);
    const entry = vendorLogged.get(key);
    const state = entry && entry.hour === hour ? entry : { hour, count: 0 };
    if (state.count >= VENDOR_LOG_PER_HOUR) return;
    state.count += 1;
    vendorLogged.set(key, state);
    if (!allowLog('dato del fabricante')) return;
    console.log(`[EVENTOS] ${new Date().toISOString()} ${key}: dato del fabricante 0x${id.toString(16)} (${data.length} bytes): ${data.toString('hex').slice(0, 200)}`);
}
// extrasList[i]: los datos extra ya leídos de bodies[i].
function noteExtras(ids, bodies, extrasList) {
    const key = String(ids[0]);
    const seen = extrasSeen.get(key) || new Set();
    const fresh = [];
    const counts = extraCounts.get(key) || { positions: 0, ids: new Map(), at: 0 };
    counts.at = Date.now();
    extraCounts.set(key, counts);
    bodies.forEach((one, index) => {
        counts.positions += 1;
        extrasList[index].forEach(({ id, data }) => {
            if (id >= 0x80) {
                const times = (counts.ids.get(id) || 0) + 1;
                counts.ids.set(id, times);
                const rare = counts.positions > 20 && times / counts.positions < 0.3;
                if (times <= 3 || rare) noteVendor(key, id, data);
            }
            if ((id === 0x64 || id === 0x65 || id === 0x67) && data.length < (id === 0x67 ? 41 : 47) && allowLog('alerta corta')) {
                console.log(`[EVENTOS] ${key}: alerta 0x${id.toString(16)} más corta de lo esperado (${data.length} bytes): ${data.toString('hex').slice(0, 120)}`);
            }
            if (!seen.has(id)) {
                seen.add(id);
                fresh.push(`0x${id.toString(16).padStart(2, '0')}`);
            }
        });
    });
    extrasSeen.set(key, seen);
    if (fresh.length && allowLog('datos extra')) console.log(`[EVENTOS] ${new Date().toISOString()} ${key} manda en sus posiciones (datos extra): ${fresh.join(', ')}`);
}

async function onGatewayLocation({ ids, msgId, body, extras = null }) {
    const bodies = locationBodies(msgId, body);
    // Los extras se leen una sola vez por posición (la pasarela ya los trae en 0x0200).
    const extrasList = bodies.map((one) => (one === body && extras ? extras : one.length >= 28 ? readExtras(one) : []));
    noteExtras(ids, bodies, extrasList);
    const key = String(ids[0]);
    const found = bodies.flatMap((one, i) => [...parseLocationEvents(one, extrasList[i]), ...behaviorEvents(key, one, extrasList[i])]);
    if (!found.length) return;
    const device = await deviceByIds(ids);
    if (!device) return;
    for (const item of found) {
        const { event, created } = record({ ...item, deviceId: device.id, time: new Date(), source: 'gateway' });
        if (created && event.attachments_expected > 0) {
            // eslint-disable-next-line no-await-in-loop
            await requestAttachments(event, device);
        }
    }
}

// ---------- Archivos (los usa el servidor de adjuntos) ----------
const monthDir = (event) => String(event.event_time || '').slice(0, 7) || 'sin-fecha';
const safeName = (name) => String(name).replace(/[^\w.-]+/g, '_').slice(0, 120) || 'archivo';

function fileTarget(event, name) {
    const relative = path.join(monthDir(event), String(event.id), safeName(name));
    const absolute = path.join(v.eventsDir, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    return { relative, absolute };
}

function eventByNumber(number) {
    const clean = String(number || '').replace(/\0/g, '').trim();
    return clean ? st().byNumber.get(clean) : null;
}

function addFile(event, { name, size, typeByte }) {
    const s = st();
    const { relative } = fileTarget(event, name);
    s.addFile.run({
        eventId: event.id,
        name,
        kind: catalog.fileKind(name, typeByte),
        channel: catalog.fileChannel(name),
        size: Number(size) || 0,
        path: relative,
        mime: mimeOf(name),
    });
    if (event.attachments_status !== 'receiving') s.setAttachments.run('receiving', null, event.id);
    return s.fileByName.get(event.id, name);
}

const setProgress = (fileId, received) => st().progress.run(received, fileId);

// Archivo completo. Los videos que no son mp4 se pasan a mp4 (si hay ffmpeg)
// para que se vean en el navegador.
function finishFile(event, file) {
    const s = st();
    s.finish.run(file.path, file.mime, file.id);
    const done = () => {
        const all = s.files.all(event.id);
        if (all.length && all.every((f) => f.complete)) s.setAttachments.run('done', null, event.id);
    };
    const ext = String(file.name).split('.').pop().toLowerCase();
    if (file.kind !== 'video' || ext === 'mp4' || !media.ffmpegAvailable()) {
        done();
        return;
    }
    const input = path.join(v.eventsDir, file.path);
    const outputRel = file.path.replace(/\.[^./]+$/, '') + '.mp4';
    const output = path.join(v.eventsDir, outputRel);
    execFile(v.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-c', 'copy', '-movflags', '+faststart', output], { timeout: 60000 }, (error) => {
        if (!error && fs.existsSync(output)) {
            s.finish.run(outputRel, 'video/mp4', file.id);
            fs.rm(input, () => {});
        }
        done();
    });
}

// ---------- Consultas para la web ----------
const VISIBLE_MS = 30_000;
const visibleCache = new Map(); // usuario → { ids, at } (se barre cada minuto)
async function visibleDeviceIds(req) {
    const key = req.user.id;
    const hit = visibleCache.get(key);
    if (hit && Date.now() - hit.at < VISIBLE_MS) return hit.ids;
    const manager = roles.isAdmin(req.user) || roles.isManager(req.user);
    let list = null;
    if (manager) list = await traccar.asUser(req.traccarAuth, '/api/devices?all=true&excludeAttributes=true').catch(() => null);
    if (!Array.isArray(list)) list = (await traccar.asUser(req.traccarAuth, '/api/devices?excludeAttributes=true')) || [];
    const ids = new Set(list.map((d) => d.id));
    visibleCache.set(key, { ids, at: Date.now() });
    return ids;
}

const many = (value) => (Array.isArray(value) ? value : value === undefined ? [] : [value]).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean);

function rangeOf(query) {
    const to = query.to ? new Date(query.to) : new Date();
    const from = query.from ? new Date(query.from) : new Date(to.getTime() - 24 * 3600 * 1000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw new HttpError(400, 'Rango de fechas inválido');
    if (to - from > 93 * 24 * 3600 * 1000) throw new HttpError(400, 'Elige un rango de hasta 3 meses');
    return { from: from.toISOString(), to: to.toISOString() };
}

async function scope(req, query) {
    const visible = await visibleDeviceIds(req);
    const asked = many(query.deviceId).map(Number).filter(Number.isInteger);
    const devices = asked.length ? asked.filter((id) => visible.has(id)) : [...visible];
    return { devices, ...rangeOf(query) };
}

const fileView = (event, f) => ({
    id: f.id,
    name: f.name,
    kind: f.kind,
    channel: f.channel,
    size: f.size,
    received: f.received,
    complete: Boolean(f.complete),
    mime: f.mime,
    url: `video/events/${event.id}/files/${f.id}`,
});

function eventView(row, files) {
    const info = catalog.typeOf(row.category, row.code);
    return {
        id: row.id,
        deviceId: row.device_id,
        category: row.category,
        categoryLabel: catalog.CATEGORIES[row.category]?.label || row.category,
        code: row.code,
        type: row.type,
        label: info.label,
        level: row.level,
        speed: row.speed,
        latitude: row.latitude,
        longitude: row.longitude,
        time: row.event_time,
        status: row.status,
        reviewedAt: row.reviewed_at,
        note: row.note,
        source: row.source,
        attachments: { expected: row.attachments_expected, status: row.attachments_status, note: row.attachments_note },
        files: (files || []).map((f) => fileView(row, f)),
    };
}

// Los vehículos van como UNA lista JSON (json_each), no un «?» por vehículo:
// con flotas grandes SQLite no admite tantos parámetros (límite ~32 000).
function whereFor({ devices, from, to }, query, { withTypes = true } = {}) {
    const where = ['device_id IN (SELECT value FROM json_each(?))', 'event_time >= ?', 'event_time <= ?'];
    const params = [JSON.stringify(devices), from, to];
    const categories = many(query.category).filter((c) => catalog.CATEGORIES[c]);
    if (categories.length) {
        where.push(`category IN (${categories.map(() => '?').join(',')})`);
        params.push(...categories);
    }
    const types = withTypes ? many(query.type) : [];
    if (types.length) {
        where.push(`type IN (${types.map(() => '?').join(',')})`);
        params.push(...types);
    }
    if (['new', 'reviewed'].includes(query.status)) {
        where.push('status = ?');
        params.push(query.status);
    }
    if (query.withFiles === '1' || query.withFiles === 'true') where.push('EXISTS (SELECT 1 FROM video_event_files f WHERE f.event_id = video_events.id)');
    return { sql: where.join(' AND '), params };
}

async function list(req, query = {}) {
    const sc = await scope(req, query);
    if (!sc.devices.length) return { total: 0, items: [], types: [], from: sc.from, to: sc.to };
    const { sql, params } = whereFor(sc, query);
    const limit = Math.min(Math.max(Number(query.limit) || 100, 1), MAX_LIST);
    const offset = Math.max(Number(query.offset) || 0, 0);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM video_events WHERE ${sql}`).get(...params).n;
    const rows = db.prepare(`SELECT * FROM video_events WHERE ${sql} ORDER BY event_time DESC, id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
    // Tipos con su cantidad (para los filtros), sin el filtro de tipo.
    const all = whereFor(sc, query, { withTypes: false });
    const types = db.prepare(`SELECT category, code, type, COUNT(*) AS count FROM video_events WHERE ${all.sql} GROUP BY category, type ORDER BY count DESC`).all(...all.params)
        .map((t) => ({ ...t, label: catalog.typeOf(t.category, t.code).label }));
    const files = st().files;
    return { total, items: rows.map((r) => eventView(r, files.all(r.id))), types, from: sc.from, to: sc.to };
}

async function eventFor(req, id) {
    const row = st().get.get(toId(id, 'Evento'));
    if (!row) throw new HttpError(404, 'Evento no encontrado');
    const visible = await visibleDeviceIds(req);
    if (!visible.has(row.device_id)) throw new HttpError(404, 'Evento no encontrado');
    return row;
}

async function detail(req, id) {
    const row = await eventFor(req, id);
    return eventView(row, st().files.all(row.id));
}

async function review(req, id, body = {}) {
    const row = await eventFor(req, id);
    const status = body.status === 'new' ? 'new' : 'reviewed';
    const note = body.note === undefined ? null : String(body.note).slice(0, 500);
    st().review.run(status, status === 'reviewed' ? req.user.id : null, status === 'reviewed' ? new Date().toISOString() : null, note, row.id);
    return eventView(st().get.get(row.id), st().files.all(row.id));
}

// Volver a pedir las fotos/videos a la cámara.
async function retryAttachments(req, id) {
    const row = await eventFor(req, id);
    const device = await traccar.getDeviceForUser(req.traccarAuth, row.device_id);
    if (!device) throw new HttpError(404, 'Vehículo no encontrado');
    const updated = await requestAttachments(row, device);
    return eventView(updated, st().files.all(row.id));
}

async function file(req, id, fileId) {
    const row = await eventFor(req, id);
    const f = st().file.get(toId(fileId, 'Archivo'), row.id);
    if (!f || !f.path) throw new HttpError(404, 'Archivo no encontrado');
    const absolute = path.resolve(v.eventsDir, f.path);
    if (!absolute.startsWith(path.resolve(v.eventsDir)) || !fs.existsSync(absolute)) throw new HttpError(404, 'El archivo todavía no llegó');
    return { absolute, mime: f.mime || mimeOf(f.name), complete: Boolean(f.complete), name: f.name };
}

// Resumen para Video → Reportes.
const dayOf = (iso, tz) => {
    try {
        return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
    } catch {
        return String(iso).slice(0, 10);
    }
};

async function summary(req, query = {}) {
    const sc = await scope(req, query);
    const empty = { total: 0, reviewed: 0, withFiles: 0, byCategory: { adas: 0, dsm: 0, bsd: 0 }, byType: [], byDevice: [], byDay: [], from: sc.from, to: sc.to };
    if (!sc.devices.length) return empty;
    const { sql, params } = whereFor(sc, query);
    const rows = db.prepare(`
        SELECT device_id, category, code, type, status, event_time,
            EXISTS (SELECT 1 FROM video_event_files f WHERE f.event_id = video_events.id) AS has_files
        FROM video_events WHERE ${sql}
    `).all(...params);
    const tz = serverTimeZone();
    const out = { ...empty, total: rows.length };
    const types = new Map();
    const devices = new Map();
    const days = new Map();
    rows.forEach((r) => {
        if (r.status === 'reviewed') out.reviewed += 1;
        if (r.has_files) out.withFiles += 1;
        out.byCategory[r.category] = (out.byCategory[r.category] || 0) + 1;
        const t = types.get(r.type) || { type: r.type, category: r.category, code: r.code, label: catalog.typeOf(r.category, r.code).label, count: 0 };
        t.count += 1;
        types.set(r.type, t);
        const d = devices.get(r.device_id) || { deviceId: r.device_id, total: 0, adas: 0, dsm: 0, bsd: 0, reviewed: 0, byType: {} };
        d.total += 1;
        d[r.category] = (d[r.category] || 0) + 1;
        if (r.status === 'reviewed') d.reviewed += 1;
        d.byType[r.type] = (d.byType[r.type] || 0) + 1;
        devices.set(r.device_id, d);
        const day = dayOf(r.event_time, tz);
        days.set(day, (days.get(day) || 0) + 1);
    });
    out.byType = [...types.values()].sort((a, b) => b.count - a.count);
    out.byDevice = [...devices.values()].sort((a, b) => b.total - a.total);
    out.byDay = [...days.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, count]) => ({ day, count }));
    return out;
}

// ---------- Limpieza diaria ----------
function cleanup() {
    const s = st();
    const limit = new Date(Date.now() - v.eventsDays * 24 * 3600 * 1000).toISOString();
    const old = s.old.all(limit);
    old.forEach(({ id }) => {
        const row = s.get.get(id);
        if (row) fs.rm(path.join(v.eventsDir, monthDir(row), String(id)), { recursive: true, force: true }, () => {});
        s.remove.run(id);
    });
    return old.length;
}

// Memoria: se olvida lo de equipos que no mandan nada hace rato.
const FORGET_MS = 6 * 3600_000;
function sweep(now = Date.now()) {
    visibleCache.forEach((hit, key) => {
        if (now - hit.at > VISIBLE_MS) visibleCache.delete(key);
    });
    deviceCache.forEach((hit, key) => {
        if (now - hit.at > DEVICE_MS) deviceCache.delete(key);
    });
    lastBehavior.forEach((entry, key) => {
        if (now - entry.at > FORGET_MS) lastBehavior.delete(key);
    });
    const hour = Math.floor(now / 3600000);
    vendorLogged.forEach((entry, key) => {
        if (entry.hour !== hour) vendorLogged.delete(key);
    });
    extraCounts.forEach((counts, key) => {
        if (now - counts.at > FORGET_MS) {
            extraCounts.delete(key);
            extrasSeen.delete(key);
        }
    });
}

let timer = null;
let sweepTimer = null;
function start() {
    gateway.events.on('location', (msg) => later(() => onGatewayLocation(msg)));
    later(cleanup);
    timer = setInterval(() => later(cleanup), 24 * 3600 * 1000);
    timer.unref?.();
    sweepTimer = setInterval(() => sweep(), 60_000);
    sweepTimer.unref?.();
}
function stop() {
    clearInterval(timer);
    clearInterval(sweepTimer);
    timer = null;
    sweepTimer = null;
    gateway.events.removeAllListeners('location');
}

module.exports = {
    record,
    onPosition,
    onGatewayLocation,
    parseLocationEvents,
    parseLabel,
    attachmentRequestBody,
    requestAttachments,
    eventByNumber,
    addFile,
    fileTarget,
    setProgress,
    finishFile,
    list,
    detail,
    review,
    retryAttachments,
    file,
    summary,
    types: catalog.list,
    cleanup,
    start,
    stop,
};
