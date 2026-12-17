const db = require('../../database/database');
const config = require('../../config/env');
const routes = require('../routes/service');

// ===================================================================
// LIMPIEZA DIARIA DE LA BASE (retención)
// ===================================================================
// Algunas tablas crecen sin parar (cada aviso, cada envío, cada comando).
// Una vez al día se borra lo que ya no sirve, con los días de .env
// (RETENTION_*; 0 = no borrar nunca):
//   outbox                      envíos ya hechos/fallidos (los pendientes nunca)
//   notifications (+ destinatarios)  avisos de la campana (la web muestra 7 días)
//   command_log                 reporte «Comandos enviados»
//   announcement_log            reporte «Avisos enviados»
//   vehicle_service_log         historial de servicios (siempre quedan los 5
//                               últimos de cada servicio, los que muestra la web)
//   template_marks              solo marcas de vencimiento ('exp:…') cuya fecha
//                               ya pasó; las de bienvenida se guardan siempre
//   route_state                 estados de ruta vacíos o viejos (ver rutas)
// Se borra por lotes de BATCH filas con una pausa entre lotes: nunca bloquea
// la API por mucho tiempo.
// ===================================================================

const BATCH = 5000;
const DAY_MS = 24 * 3600 * 1000;
const FIRST_RUN_MS = 5 * 60 * 1000;

const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

let q = null;
const st = () => {
    if (!q) {
        q = {
            outbox: db.prepare(`
                DELETE FROM outbox WHERE rowid IN (
                    SELECT rowid FROM outbox WHERE status <> 'pending' AND created_at < datetime('now', ?) LIMIT ${BATCH})
            `),
            recipients: db.prepare(`
                DELETE FROM notification_recipients WHERE rowid IN (
                    SELECT r.rowid FROM notifications n
                    JOIN notification_recipients r ON r.notification_id = n.id
                    WHERE n.created_at < datetime('now', ?) LIMIT ${BATCH})
            `),
            notifications: db.prepare(`
                DELETE FROM notifications WHERE rowid IN (
                    SELECT rowid FROM notifications WHERE created_at < datetime('now', ?) LIMIT ${BATCH})
            `),
            commandLog: db.prepare(`
                DELETE FROM command_log WHERE rowid IN (
                    SELECT rowid FROM command_log WHERE created_at < ? LIMIT ${BATCH})
            `),
            announcementLog: db.prepare(`
                DELETE FROM announcement_log WHERE rowid IN (
                    SELECT rowid FROM announcement_log WHERE created_at < ? LIMIT ${BATCH})
            `),
            serviceLog: db.prepare(`
                DELETE FROM vehicle_service_log WHERE rowid IN (
                    SELECT l.rowid FROM vehicle_service_log l
                    WHERE l.created_at < datetime('now', ?)
                      AND l.id NOT IN (SELECT x.id FROM vehicle_service_log x WHERE x.service_id = l.service_id ORDER BY x.id DESC LIMIT 5)
                    LIMIT ${BATCH})
            `),
            expiryMarks: db.prepare("SELECT key FROM template_marks WHERE key LIKE 'exp:%' AND created_at < datetime('now', '-1 day')"),
            removeMark: db.prepare('DELETE FROM template_marks WHERE key = ?'),
        };
    }
    return q;
};

// Repite el DELETE (que borra hasta BATCH filas) hasta que no quede nada.
async function inBatches(statement, ...params) {
    let total = 0;
    for (;;) {
        const { changes } = statement.run(...params);
        total += changes;
        if (changes < BATCH) return total;
        // eslint-disable-next-line no-await-in-loop
        await pause();
    }
}

const ago = (days) => `-${Math.round(days)} days`;
const isoAgo = (days) => new Date(Date.now() - days * DAY_MS).toISOString();

// Marcas de vencimiento ('exp:<qué>:<id>:<fecha ISO>:<días>'): la fecha ya pasó.
async function expiredMarks() {
    const now = Date.now();
    const keys = [];
    for (const { key } of st().expiryMarks.iterate()) {
        const stamp = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/.exec(key)?.[1];
        const time = stamp ? Date.parse(stamp) : NaN;
        if (Number.isFinite(time) && time < now - DAY_MS) keys.push(key);
    }
    const remove = db.transaction((list) => list.forEach((key) => st().removeMark.run(key)));
    for (let i = 0; i < keys.length; i += BATCH) {
        remove(keys.slice(i, i + BATCH));
        // eslint-disable-next-line no-await-in-loop
        if (i + BATCH < keys.length) await pause();
    }
    return keys.length;
}

let running = null;
async function runOnce() {
    const r = config.retention;
    const s = st();
    const out = {};
    if (r.outboxDays > 0) out.outbox = await inBatches(s.outbox, ago(r.outboxDays));
    if (r.notificationsDays > 0) {
        // Primero los destinatarios (por lotes) y después los avisos.
        out.recipients = await inBatches(s.recipients, ago(r.notificationsDays));
        out.notifications = await inBatches(s.notifications, ago(r.notificationsDays));
    }
    if (r.commandLogDays > 0) out.commandLog = await inBatches(s.commandLog, isoAgo(r.commandLogDays));
    if (r.logsDays > 0) {
        out.announcementLog = await inBatches(s.announcementLog, isoAgo(r.logsDays));
        out.serviceLog = await inBatches(s.serviceLog, ago(r.logsDays));
    }
    out.templateMarks = await expiredMarks();
    out.routeState = routes.pruneState();
    const total = Object.values(out).reduce((sum, n) => sum + n, 0);
    if (total) {
        const detail = Object.entries(out).filter(([, n]) => n).map(([name, n]) => `${name}: ${n}`).join(', ');
        console.log(`[LIMPIEZA] Base de datos: ${total} filas viejas borradas (${detail})`);
    }
    return out;
}

// Una sola limpieza a la vez.
function run() {
    if (!running) {
        running = runOnce()
            .catch((error) => {
                console.error('[LIMPIEZA] No se pudo limpiar la base:', error.message);
                return null;
            })
            .finally(() => {
                running = null;
            });
    }
    return running;
}

let timers = [];
function start() {
    if (timers.length) return;
    timers = [setTimeout(run, FIRST_RUN_MS), setInterval(run, DAY_MS)];
    timers.forEach((t) => t.unref?.());
}
function stop() {
    timers.forEach((t) => clearTimeout(t));
    timers = [];
}

module.exports = { run, start, stop };
