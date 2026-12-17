const fs = require('fs');
const path = require('path');
const db = require('../../database/database');
const config = require('../../config/env');
const traccar = require('../../integrations/traccar');
const media = require('./media');
const profiles = require('./profiles');
const transport = require('./transport');
const cmd = require('./commands');

// ===================================================================
// GRABACIÓN EN LA NUBE (en este mismo servidor)
// ===================================================================
// Se activa en el perfil de la cámara (Configuración → Video y cámaras) y cada
// vehículo puede tener su propio plan de días (video.cloudDays).
//   · Con «motor encendido»: graba mientras ignition = true y hasta
//     VIDEO_RECORD_GRACE_SECONDS después de apagarlo.
//   · Pide a la cámara su video en calidad LIGERA y lo guarda en bloques de
//     ~1 minuto (MPEG-TS, sin recodificar). Si se corta, lo vuelve a pedir.
//   · Si alguien abre ese canal En vivo, ve el mismo video (no se pide dos
//     veces a la cámara).
//   · Borra lo que pasó del plan y, si el disco pasa del límite, lo más viejo.
// ===================================================================

const v = config.video;
const RETRY_MS = 60 * 1000;
const ONLINE_MS = 10 * 60 * 1000;
// Vehículos sin posiciones en este tiempo se olvidan (memoria).
const FORGET_MS = 6 * ONLINE_MS;
const DEVICE_CACHE_MS = 30 * 60 * 1000;
// Canales que se empiezan a la vez en cada vuelta (cada uno espera a la cámara).
const START_PARALLEL = 4;

const state = new Map(); // deviceId → { device, ignition, offAt, lastAt }
const active = new Map(); // `${deviceId}:${channel}` → { session, retryAt, error }
const tracked = new Set(); // sesiones con bloques por guardar (también las que terminaron)
const deviceCache = new Map(); // deviceId → { device, at } (para la limpieza)

let q = null;
const st = () => {
    if (!q) {
        q = {
            insert: db.prepare('INSERT INTO video_recordings (device_id, channel, start_time, end_time, size, path) VALUES (?, ?, ?, ?, ?, ?)'),
            range: db.prepare(`
                SELECT id, start_time, end_time, size, path FROM video_recordings
                WHERE device_id = ? AND channel = ? AND end_time > ? AND start_time < ?
                ORDER BY start_time
            `),
            get: db.prepare('SELECT * FROM video_recordings WHERE id = ?'),
            devices: db.prepare('SELECT DISTINCT device_id FROM video_recordings'),
            old: db.prepare('SELECT id, path FROM video_recordings WHERE device_id = ? AND end_time < ? LIMIT 2000'),
            oldest: db.prepare('SELECT id, path FROM video_recordings ORDER BY start_time LIMIT 200'),
            remove: db.prepare('DELETE FROM video_recordings WHERE id = ?'),
            totals: db.prepare('SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes, MIN(start_time) AS oldest FROM video_recordings'),
            perDevice: db.prepare('SELECT device_id, COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes, MIN(start_time) AS oldest, MAX(end_time) AS newest FROM video_recordings GROUP BY device_id'),
        };
    }
    return q;
};

const ready = () => v.enabled && Boolean(v.publicHost) && media.ffmpegAvailable();

// ---------- Lo que manda Traccar (cada posición) ----------
function onPosition({ device, position }) {
    if (!device?.id) return;
    const a = position?.attributes || {};
    const prev = state.get(device.id) || {};
    const known = typeof a.ignition === 'boolean';
    const ignition = known ? a.ignition : prev.ignition ?? null;
    const now = Date.now();
    let { offAt } = prev;
    if (prev.ignition === true && ignition === false) offAt = now;
    if (ignition === true) offAt = null;
    state.set(device.id, { device, ignition, offAt, lastAt: now });
    deviceCache.set(device.id, { device, at: now });
}

// ¿Qué canales debe estar grabando ahora este vehículo?
function wanted(entry, now = Date.now()) {
    const { device } = entry;
    if (!device || device.disabled) return [];
    // Sin posiciones recientes: ni se revisa su perfil.
    if (now - entry.lastAt > ONLINE_MS) return [];
    const { cloud } = profiles.resolve(device);
    if (!cloud.enabled || !cloud.channels.length) return [];
    if (cloud.when === 'always') return cloud.channels;
    const on = entry.ignition === true || (entry.offAt && now - entry.offAt < v.recordGraceSeconds * 1000);
    return on ? cloud.channels : [];
}

// ---------- Empezar / parar ----------
let capWarned = false;
async function startChannel(device, channel) {
    const key = `${device.id}:${channel}`;
    // Si alguien ya lo mira En vivo, se espera a que termine (no se corta).
    const live = media.findActive(device.id, channel, 'live');
    if (live && !live.recording) return;
    const profile = profiles.resolve(device);
    let session;
    try {
        session = media.createSession({
            deviceId: device.id,
            uniqueId: device.uniqueId,
            channel,
            kind: 'live',
            meta: { stream: 'sub', cloud: true },
            recording: true,
        });
    } catch (error) {
        if (error.status !== 429) throw error;
        // Tope de videos al mismo tiempo (VIDEO_MAX_SESSIONS): se espera un
        // cupo y se avisa una sola vez, no en cada vuelta.
        if (!capWarned) {
            console.warn(`[NUBE] Se alcanzó el máximo de ${v.maxSessions} videos al mismo tiempo: ${device.name || device.id} canal ${channel} (y los que sigan) esperan un cupo.`);
            capWarned = true;
        }
        active.set(key, { session: null, retryAt: Date.now() + RETRY_MS, error: error.message });
        return;
    }
    capWarned = false;
    active.set(key, { session, retryAt: 0, error: null });
    tracked.add(session);
    try {
        const sent = await transport.send(device, profile, cmd.MSG.LIVE_REQUEST, cmd.liveRequest({ host: v.publicHost, port: v.mediaPort, channel, type: 'av', stream: 'sub' }));
        session.meta.via = sent.via;
        console.log(`[NUBE] Grabando ${device.name || device.id} canal ${channel}`);
        session.onEnd = () =>
            transport.send(device, profile, cmd.MSG.LIVE_CONTROL, cmd.liveControl({ channel, action: 'close', closeType: 0 }), { timeoutMs: 5000 }).catch(() => {});
    } catch (error) {
        media.endSession(session.id, 'failed');
        const text = String(error.message || error).slice(0, 200);
        console.warn(`[NUBE] No se pudo grabar ${device.name || device.id} canal ${channel}: ${text}`);
        active.set(key, { session: null, retryAt: Date.now() + RETRY_MS, error: text });
    }
}

// Deja de grabar: si alguien lo está mirando, el video sigue para él.
function stopChannel(key) {
    const entry = active.get(key);
    active.delete(key);
    const session = entry?.session;
    if (!session || session.status === 'ended') return;
    session.recording = false;
    console.log(`[NUBE] Fin de la grabación ${key.replace(':', ' canal ')}`);
    const watching = [...session.viewers.values()].some((info) => info.expires > Date.now());
    if (!watching) media.endSession(session.id, 'recording-stopped');
}

// ---------- Guardar los bloques terminados ----------
const dayDir = (ms) => new Date(ms).toISOString().slice(0, 10);

// Lee solo lo NUEVO de la lista CSV de ffmpeg (desde run.offset, en bytes) y
// solo renglones completos; sin lecturas que frenen la API (fs asíncrono).
async function newLines(run) {
    let handle;
    try {
        handle = await fs.promises.open(run.csv, 'r');
    } catch {
        return []; // todavía no hay lista
    }
    try {
        const { size } = await handle.stat();
        if (size <= run.offset) return [];
        const buf = Buffer.alloc(size - run.offset);
        const { bytesRead } = await handle.read(buf, 0, buf.length, run.offset);
        const end = buf.lastIndexOf(0x0a, bytesRead - 1);
        if (end < 0) return []; // renglón a medio escribir
        run.offset += end + 1;
        return buf.subarray(0, end + 1).toString('utf8').split('\n').filter(Boolean);
    } finally {
        await handle.close().catch(() => {});
    }
}

async function ingestRun(session, run) {
    for (const line of await newLines(run)) {
        run.processed += 1;
        const [file, startText, endText] = line.split(',');
        const source = path.join(run.dir, file);
        const startSec = Number(startText);
        const endSec = Number(endText);
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
        const start = Math.round(run.base + startSec * 1000);
        const end = Math.round(run.base + endSec * 1000);
        const relative = path.join(String(session.deviceId), String(session.channel), dayDir(start), `${start}.ts`);
        const target = path.join(v.recordDir, relative);
        try {
            /* eslint-disable no-await-in-loop */
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            await fs.promises.rename(source, target);
            const { size } = await fs.promises.stat(target);
            /* eslint-enable no-await-in-loop */
            st().insert.run(session.deviceId, session.channel, start, end, size, relative);
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('[VIDEO] Nube: no se pudo guardar un bloque:', error.message);
        }
    }
}

async function ingestAll() {
    for (const session of [...tracked]) {
        // eslint-disable-next-line no-await-in-loop
        for (const run of session.record?.runs || []) await ingestRun(session, run);
        // Sesión terminada y ffmpeg cerrado: último repaso y se borra lo temporal.
        if (session.status === 'ended' && !session.ffmpeg) {
            if (!session.closedAt) session.closedAt = Date.now();
            else if (Date.now() - session.closedAt > 3000) {
                // eslint-disable-next-line no-await-in-loop
                for (const run of session.record?.runs || []) await ingestRun(session, run);
                fs.rm(media.recordTmpDir(session), { recursive: true, force: true }, () => {});
                tracked.delete(session);
            }
        }
    }
}

// Una sola pasada a la vez (la llaman la vuelta periódica y las pruebas).
let ingesting = null;
function ingest() {
    if (!ingesting) {
        ingesting = ingestAll().finally(() => {
            ingesting = null;
        });
    }
    return ingesting;
}

// ---------- Cada VIDEO_RECORD_TICK_SECONDS ----------
// Una vuelta a la vez: si la anterior sigue (cámaras lentas), esta se salta.
let ticking = false;
async function tick() {
    if (ticking) return;
    ticking = true;
    try {
        await runTick();
    } finally {
        ticking = false;
    }
}

async function runTick() {
    await ingest();
    const now = Date.now();
    // Memoria: vehículos que ya no reportan y dispositivos leídos hace rato.
    state.forEach((entry, deviceId) => {
        if (now - entry.lastAt > FORGET_MS && !isRecordingDevice(deviceId)) state.delete(deviceId);
    });
    deviceCache.forEach((hit, deviceId) => {
        if (now - hit.at > DEVICE_CACHE_MS) deviceCache.delete(deviceId);
    });
    if (!ready()) return;
    const desired = new Set();
    state.forEach((entry, deviceId) => {
        wanted(entry, now).forEach((channel) => desired.add(`${deviceId}:${channel}`));
    });
    [...active.keys()].forEach((key) => {
        if (!desired.has(key)) stopChannel(key);
    });
    const toStart = [];
    for (const key of desired) {
        const entry = active.get(key);
        const running = entry?.session && entry.session.status !== 'ended';
        if (running) continue;
        if (entry && entry.retryAt > now) continue;
        if (entry?.session && entry.session.status === 'ended') {
            // se cortó (sin señal, túnel…): se vuelve a pedir en un momento
            active.set(key, { session: null, retryAt: now + 20000, error: entry.session.error || 'Se cortó; se vuelve a pedir' });
            continue;
        }
        toStart.push(key);
    }
    // Se empiezan de a varios a la vez (no uno tras otro esperando a cada cámara).
    let next = 0;
    const worker = async () => {
        while (next < toStart.length) {
            const key = toStart[next];
            next += 1;
            const [deviceId, channel] = key.split(':').map(Number);
            const entry = state.get(deviceId);
            // eslint-disable-next-line no-await-in-loop
            if (entry) await startChannel(entry.device, channel).catch(() => {});
        }
    };
    await Promise.all(Array.from({ length: Math.min(START_PARALLEL, toStart.length) }, worker));
}

const isRecordingDevice = (deviceId) => [...active.keys()].some((key) => key.startsWith(`${deviceId}:`));

// ---------- Limpieza: días del plan y espacio en disco ----------
async function deviceFor(id) {
    const hit = deviceCache.get(id);
    if (hit && Date.now() - hit.at < DEVICE_CACHE_MS) return hit.device;
    const device = await traccar.getDevice(id).catch(() => null);
    if (device) deviceCache.set(id, { device, at: Date.now() });
    return device;
}

// Borra filas y archivos: las filas en una sola transacción.
let removeMany = null;
function removeRows(rows) {
    if (!removeMany) removeMany = db.transaction((list) => list.forEach((row) => st().remove.run(row.id)));
    removeMany(rows);
    rows.forEach((row) => fs.rm(path.join(v.recordDir, row.path), { force: true }, () => {}));
    return rows.length;
}

function diskUsage() {
    try {
        fs.mkdirSync(v.recordDir, { recursive: true });
        const s = fs.statfsSync(v.recordDir);
        const total = s.blocks * s.bsize;
        const free = s.bavail * s.bsize;
        return { total, free, usedPercent: total ? Math.round(((total - free) / total) * 1000) / 10 : 0 };
    } catch {
        return null;
    }
}

async function cleanup() {
    let removed = 0;
    for (const { device_id: id } of st().devices.all()) {
        // eslint-disable-next-line no-await-in-loop
        const device = await deviceFor(id);
        const days = device ? profiles.resolve(device).cloud.days : Math.max(...profiles.CLOUD_DAYS);
        const cutoff = Date.now() - days * 24 * 3600 * 1000;
        let rows;
        do {
            rows = st().old.all(id, cutoff);
            removed += removeRows(rows);
        } while (rows.length);
    }
    // Disco casi lleno: se borra lo más viejo hasta bajar 5 puntos del límite.
    let disk = diskUsage();
    if (disk && disk.usedPercent > v.recordMaxDiskPercent) {
        console.warn(`[NUBE] Disco al ${disk.usedPercent} %: se borra lo más viejo`);
        while (disk && disk.usedPercent > v.recordMaxDiskPercent - 5) {
            const rows = st().oldest.all();
            if (!rows.length) break;
            removed += removeRows(rows);
            disk = diskUsage();
        }
    }
    if (removed) console.log(`[NUBE] Limpieza: ${removed} bloques borrados`);
    return removed;
}

// ---------- Consultas ----------
// Bloques de un canal en un rango (para la línea de tiempo y la lista HLS).
function blocks(deviceId, channel, from, to) {
    return st().range.all(deviceId, channel, from, to);
}

// Tramos seguidos (bloques con menos de 3 s entre ellos se unen).
function spans(rows) {
    const out = [];
    rows.forEach((r) => {
        const last = out[out.length - 1];
        if (last && r.start_time - last.end <= 3000) last.end = Math.max(last.end, r.end_time);
        else out.push({ start: r.start_time, end: r.end_time });
    });
    return out.map((s) => ({ start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString() }));
}

const block = (id) => st().get.get(id);
const isRecording = (deviceId, channel) => {
    const entry = active.get(`${deviceId}:${channel}`);
    return Boolean(entry?.session && entry.session.status !== 'ended');
};

function status() {
    const totals = st().totals.get();
    const now = Date.now();
    const recordingNow = [...active.entries()]
        .filter(([, e]) => e.session && e.session.status !== 'ended')
        .map(([key, e]) => {
            const [deviceId, channel] = key.split(':').map(Number);
            return { deviceId, channel, status: e.session.status, since: new Date(e.session.createdAt).toISOString() };
        });
    const waiting = [...active.entries()]
        .filter(([, e]) => !e.session || e.session.status === 'ended')
        .map(([key, e]) => {
            const [deviceId, channel] = key.split(':').map(Number);
            return { deviceId, channel, error: e.error, retryIn: Math.max(0, Math.round((e.retryAt - now) / 1000)) };
        });
    return {
        ready: ready(),
        disk: diskUsage(),
        maxDiskPercent: v.recordMaxDiskPercent,
        files: totals.files,
        bytes: totals.bytes,
        oldest: totals.oldest ? new Date(totals.oldest).toISOString() : null,
        recording: recordingNow,
        waiting,
        devices: st().perDevice.all().map((d) => ({
            deviceId: d.device_id,
            files: d.files,
            bytes: d.bytes,
            oldest: new Date(d.oldest).toISOString(),
            newest: new Date(d.newest).toISOString(),
        })),
    };
}

let timer = null;
let cleanTimer = null;
const later = (task) => Promise.resolve().then(task).catch((e) => console.warn('[VIDEO] Nube:', e.message));
function start() {
    if (timer) return;
    fs.mkdirSync(v.recordDir, { recursive: true });
    // Restos de una ejecución anterior (la API se reinició a mitad de un bloque).
    fs.rm(path.join(v.recordDir, 'tmp'), { recursive: true, force: true }, () => {});
    timer = setInterval(() => later(tick), v.recordTickSeconds * 1000);
    timer.unref?.();
    cleanTimer = setInterval(() => later(cleanup), 30 * 60 * 1000);
    cleanTimer.unref?.();
    setTimeout(() => later(cleanup), 20000).unref?.();
}
function stop() {
    clearInterval(timer);
    clearInterval(cleanTimer);
    timer = null;
    cleanTimer = null;
    [...active.keys()].forEach(stopChannel);
}

module.exports = { onPosition, tick, ingest, cleanup, blocks, spans, block, isRecording, status, start, stop, diskUsage, _state: state, _active: active };
