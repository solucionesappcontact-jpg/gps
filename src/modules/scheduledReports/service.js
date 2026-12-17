const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../../database/database');
const config = require('../../config/env');
const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');
const { serverTimeZone } = require('../../utils/serverTime');
const roles = require('../../utils/roles');
const membership = require('../tenants/membership');
const delivery = require('../delivery/service');
const templates = require('../templates/service');
const mailer = require('../templates/mailer');
const generator = require('./generator');

// ===================================================================
// REPORTES PROGRAMADOS
// ===================================================================
// El administrador y el gerente programan un reporte (vehículos, tipo,
// PDF o Excel, diario / semanal / mensual). A la hora elegida la API lo
// genera en el servidor, lo deja en el centro de notificaciones con el
// botón de descarga y lo envía por correo adjunto. Los archivos se
// guardan FILE_DAYS días y luego se borran solos.
//
// Límites (es un módulo que consume recursos del servidor):
//   · solo administrador y gerente; módulo apagable (ui.disableScheduledReports)
//   · hasta MAX_REPORTS programaciones por persona y MAX_DEVICES vehículos
//   · el período nunca supera lo que guarda el historial (Respaldos)
//   · se genera de a uno a la vez
// ===================================================================

const FILE_DAYS = 30;
const MAX_REPORTS = 20;
const MAX_DEVICES = 50;
const MAX_EMAILS = 5;
const FREQUENCIES = { daily: { label: 'Diario', days: 1 }, weekly: { label: 'Semanal', days: 7 }, monthly: { label: 'Mensual', days: 31 } };
const FORMATS = ['pdf', 'excel'];
const WEEKDAYS = ['', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
const DIR = path.join(config.uploadsDir, 'reports');

// Retención del historial (Respaldos → Historial de recorridos). Lite no tiene el módulo.
let backups = null;
try {
    backups = require('../backups/service'); // eslint-disable-line global-require
} catch {
    backups = null;
}
function retentionDays() {
    try {
        const r = backups?.getRetention ? backups.getRetention() : null;
        return r && r.enabled ? Number(r.days) : null;
    } catch {
        return null;
    }
}
const allowedFrequencies = () => {
    const days = retentionDays();
    return Object.keys(FREQUENCIES).filter((f) => days === null || FREQUENCIES[f].days <= days);
};

// ---------- Base de datos ----------
const q = {
    insert: db.prepare(`
        INSERT INTO scheduled_reports (user_id, manager_id, name, type, format, frequency, hour, weekday, monthday, device_ids, group_ids, emails, enabled)
        VALUES (@user_id, @manager_id, @name, @type, @format, @frequency, @hour, @weekday, @monthday, @device_ids, @group_ids, @emails, 1)
    `),
    update: db.prepare(`
        UPDATE scheduled_reports SET name = @name, type = @type, format = @format, frequency = @frequency, hour = @hour, weekday = @weekday,
            monthday = @monthday, device_ids = @device_ids, group_ids = @group_ids, emails = @emails, updated_at = CURRENT_TIMESTAMP
        WHERE id = @id
    `),
    byId: db.prepare('SELECT * FROM scheduled_reports WHERE id = ?'),
    mine: db.prepare('SELECT * FROM scheduled_reports WHERE user_id = ? ORDER BY id DESC'),
    all: db.prepare('SELECT * FROM scheduled_reports ORDER BY id DESC'),
    enabled: db.prepare('SELECT * FROM scheduled_reports WHERE enabled = 1'),
    countMine: db.prepare('SELECT COUNT(*) AS n FROM scheduled_reports WHERE user_id = ?'),
    toggle: db.prepare('UPDATE scheduled_reports SET enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?'),
    remove: db.prepare('DELETE FROM scheduled_reports WHERE id = ?'),
    ran: db.prepare('UPDATE scheduled_reports SET last_run_at = CURRENT_TIMESTAMP, last_run_day = ?, last_status = ? WHERE id = ?'),
    insertRun: db.prepare(`
        INSERT INTO scheduled_report_runs (report_id, user_id, name, type, format, period_from, period_to, device_count, rows, file_name, file_path, file_size, token, status, error, email_status, trigger_kind, expires_at)
        VALUES (@report_id, @user_id, @name, @type, @format, @period_from, @period_to, @device_count, @rows, @file_name, @file_path, @file_size, @token, @status, @error, @email_status, @trigger_kind, @expires_at)
    `),
    runById: db.prepare('SELECT * FROM scheduled_report_runs WHERE id = ?'),
    runByToken: db.prepare('SELECT * FROM scheduled_report_runs WHERE token = ?'),
    runsMine: db.prepare('SELECT * FROM scheduled_report_runs WHERE user_id = ? ORDER BY id DESC LIMIT 200'),
    runsAll: db.prepare('SELECT * FROM scheduled_report_runs ORDER BY id DESC LIMIT 400'),
    runsOf: db.prepare('SELECT * FROM scheduled_report_runs WHERE report_id = ? ORDER BY id DESC LIMIT 1'),
    expired: db.prepare("SELECT * FROM scheduled_report_runs WHERE expires_at < datetime('now')"),
    removeRun: db.prepare('DELETE FROM scheduled_report_runs WHERE id = ?'),
    lastRunOf: db.prepare('SELECT created_at, status, id FROM scheduled_report_runs WHERE report_id = ? ORDER BY id DESC LIMIT 1'),
};

const parseList = (text) => {
    try {
        const v = JSON.parse(text || '[]');
        return Array.isArray(v) ? v : [];
    } catch {
        return [];
    }
};

// ---------- Zona horaria del servidor ----------
const tz = () => serverTimeZone();
const partsIn = (date, timeZone) => {
    const p = Object.fromEntries(
        new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
            .formatToParts(date)
            .map((x) => [x.type, x.value]),
    );
    const weekday = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[p.weekday] || 1;
    return { year: Number(p.year), month: Number(p.month), day: Number(p.day), hour: Number(p.hour), minute: Number(p.minute), weekday, date: `${p.year}-${p.month}-${p.day}` };
};
// Fecha UTC de "y-m-d h:00" en la zona horaria del servidor.
const zonedTime = (y, m, d, h, timeZone) => {
    let guess = Date.UTC(y, m - 1, d, h);
    for (let i = 0; i < 2; i += 1) {
        const p = partsIn(new Date(guess), timeZone);
        const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
        guess -= asUtc - Date.UTC(y, m - 1, d, h);
    }
    return new Date(guess);
};

// Período que cubre la próxima generación: el último día / semana / mes completo.
function periodFor(frequency, now = new Date()) {
    const timeZone = tz();
    const p = partsIn(now, timeZone);
    const today = zonedTime(p.year, p.month, p.day, 0, timeZone);
    const dayMs = 86400000;
    if (frequency === 'daily') return { from: new Date(today.getTime() - dayMs), to: today };
    if (frequency === 'weekly') {
        const monday = new Date(today.getTime() - (p.weekday - 1) * dayMs);
        return { from: new Date(monday.getTime() - 7 * dayMs), to: monday };
    }
    const first = zonedTime(p.year, p.month, 1, 0, timeZone);
    const prevMonth = p.month === 1 ? { y: p.year - 1, m: 12 } : { y: p.year, m: p.month - 1 };
    return { from: zonedTime(prevMonth.y, prevMonth.m, 1, 0, timeZone), to: first };
}

// Próxima ejecución (texto y fecha) para mostrarla en la lista.
function nextRun(report, now = new Date()) {
    const timeZone = tz();
    const p = partsIn(now, timeZone);
    for (let i = 0; i < 62; i += 1) {
        const candidate = new Date(zonedTime(p.year, p.month, p.day, report.hour, timeZone).getTime() + i * 86400000);
        const c = partsIn(candidate, timeZone);
        const dayOk = report.frequency === 'daily' || (report.frequency === 'weekly' && c.weekday === report.weekday) || (report.frequency === 'monthly' && c.day === report.monthday);
        if (dayOk && candidate.getTime() > now.getTime() && c.date !== report.last_run_day) return candidate.toISOString();
    }
    return null;
}

const scheduleText = (r) => {
    const hour = `${String(r.hour).padStart(2, '0')}:00`;
    if (r.frequency === 'daily') return `Todos los días a las ${hour} (el día anterior)`;
    if (r.frequency === 'weekly') return `Cada ${WEEKDAYS[r.weekday]} a las ${hour} (la semana anterior)`;
    return `El día ${r.monthday} de cada mes a las ${hour} (el mes anterior)`;
};

// ---------- Vista ----------
function view(row, { owner = null } = {}) {
    const last = q.lastRunOf.get(row.id);
    return {
        id: row.id,
        userId: row.user_id,
        owner: owner || undefined,
        name: row.name,
        type: row.type,
        typeLabel: generator.TYPES[row.type]?.label || row.type,
        format: row.format,
        frequency: row.frequency,
        frequencyLabel: FREQUENCIES[row.frequency]?.label || row.frequency,
        hour: row.hour,
        weekday: row.weekday,
        monthday: row.monthday,
        deviceIds: parseList(row.device_ids),
        groupIds: parseList(row.group_ids),
        emails: parseList(row.emails),
        enabled: Boolean(row.enabled),
        schedule: scheduleText(row),
        nextRunAt: row.enabled ? nextRun(row) : null,
        lastRunAt: row.last_run_at,
        lastStatus: row.last_status || (last ? last.status : null),
        lastRunId: last ? last.id : null,
        createdAt: row.created_at,
    };
}

function runView(row) {
    return {
        id: row.id,
        reportId: row.report_id,
        userId: row.user_id,
        name: row.name,
        type: row.type,
        typeLabel: generator.TYPES[row.type]?.label || row.type,
        format: row.format,
        periodFrom: row.period_from,
        periodTo: row.period_to,
        period: generator.periodText(row.period_from, row.period_to),
        deviceCount: row.device_count,
        rows: row.rows,
        fileName: row.file_name,
        fileSize: row.file_size,
        status: row.status,
        error: row.error,
        emailStatus: row.email_status,
        trigger: row.trigger_kind,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        downloadPath: row.status === 'ok' ? `scheduled-reports/files/${row.token}` : null,
    };
}

// ---------- Permisos ----------
const canSchedule = (user) => roles.isAdmin(user) || roles.isManager(user);
const assertCan = (user) => {
    if (!canSchedule(user)) throw new HttpError(403, 'Solo el administrador y el gerente pueden programar reportes');
};
const own = (user, row) => {
    if (!row) throw new HttpError(404, 'Reporte programado no encontrado');
    if (!roles.isAdmin(user) && row.user_id !== user.id) throw new HttpError(403, 'Este reporte programado no es tuyo');
    return row;
};

// Vehículos que puede ver el dueño del reporte (con el usuario de servicio).
async function devicesOf(ownerId, ownerIsAdmin) {
    const list = await traccar.asService(ownerIsAdmin ? '/api/devices?all=true' : `/api/devices?userId=${Number(ownerId)}`);
    return (Array.isArray(list) ? list : []).filter((d) => d && !d.disabled);
}
const resolveDevices = (all, deviceIds, groupIds) => {
    const wanted = new Set(deviceIds.map(Number));
    const groups = new Set(groupIds.map(Number));
    return all.filter((d) => wanted.has(d.id) || (d.groupId && groups.has(d.groupId))).slice(0, MAX_DEVICES);
};

// ---------- Opciones para la pantalla ----------
function options() {
    const days = retentionDays();
    return {
        types: Object.entries(generator.TYPES).map(([id, t]) => ({ id, label: t.label, description: t.description })),
        formats: FORMATS,
        frequencies: Object.entries(FREQUENCIES).map(([id, f]) => ({ id, label: f.label, days: f.days, allowed: days === null || f.days <= days })),
        retentionDays: days,
        maxDevices: MAX_DEVICES,
        maxReports: MAX_REPORTS,
        maxEmails: MAX_EMAILS,
        fileDays: FILE_DAYS,
        timeZone: tz(),
    };
}

// ---------- Validación ----------
async function clean(body, user) {
    const name = String(body?.name || '').trim().slice(0, 60);
    const type = String(body?.type || '');
    const format = String(body?.format || 'pdf');
    const frequency = String(body?.frequency || 'daily');
    const hour = Number(body?.hour ?? 7);
    const weekday = Number(body?.weekday ?? 1);
    const monthday = Number(body?.monthday ?? 1);
    const deviceIds = [...new Set((Array.isArray(body?.deviceIds) ? body.deviceIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    const groupIds = [...new Set((Array.isArray(body?.groupIds) ? body.groupIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    const emails = [...new Set((Array.isArray(body?.emails) ? body.emails : []).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))];

    if (!generator.TYPES[type]) throw new HttpError(400, 'Elige el tipo de reporte');
    if (!FORMATS.includes(format)) throw new HttpError(400, 'El formato debe ser PDF o Excel');
    if (!FREQUENCIES[frequency]) throw new HttpError(400, 'La frecuencia debe ser diaria, semanal o mensual');
    if (!allowedFrequencies().includes(frequency)) {
        throw new HttpError(400, `El historial de recorridos se guarda ${retentionDays()} días: no alcanza para un reporte ${FREQUENCIES[frequency].label.toLowerCase()}. Sube los días en Respaldos → Historial de recorridos o elige otra frecuencia.`);
    }
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new HttpError(400, 'La hora debe estar entre 0 y 23');
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) throw new HttpError(400, 'El día de la semana no es válido');
    if (!Number.isInteger(monthday) || monthday < 1 || monthday > 28) throw new HttpError(400, 'El día del mes debe estar entre 1 y 28');
    if (!deviceIds.length && !groupIds.length) throw new HttpError(400, 'Elige al menos un vehículo o un grupo');
    if (emails.length > MAX_EMAILS) throw new HttpError(400, `Máximo ${MAX_EMAILS} correos`);
    emails.forEach((e) => { if (!mailer.validEmail(e)) throw new HttpError(400, `Correo no válido: ${e}`); });

    // Solo vehículos que el dueño puede ver.
    const mine = await devicesOf(user.id, roles.isAdmin(user));
    const visible = new Set(mine.map((d) => d.id));
    const badDevice = deviceIds.find((id) => !visible.has(id));
    if (badDevice) throw new HttpError(403, 'Uno de los vehículos elegidos no es tuyo');
    if (resolveDevices(mine, deviceIds, groupIds).length === 0) throw new HttpError(400, 'Los vehículos o grupos elegidos no tienen vehículos activos');
    if (resolveDevices(mine, deviceIds, groupIds).length > MAX_DEVICES) throw new HttpError(400, `Máximo ${MAX_DEVICES} vehículos por reporte`);

    return {
        name: name || `${generator.TYPES[type].label} ${FREQUENCIES[frequency].label.toLowerCase()}`,
        type,
        format,
        frequency,
        hour,
        weekday,
        monthday,
        device_ids: JSON.stringify(deviceIds),
        group_ids: JSON.stringify(groupIds),
        emails: JSON.stringify(emails),
    };
}

// ---------- CRUD ----------
async function list(user) {
    assertCan(user);
    if (roles.isAdmin(user)) {
        const rows = q.all.all();
        const names = new Map();
        await Promise.all([...new Set(rows.map((r) => r.user_id))].map(async (id) => {
            const u = await traccar.getUser(id).catch(() => null);
            names.set(id, u ? { id: u.id, name: u.name || u.email, email: u.email } : { id, name: `Usuario ${id}` });
        }));
        return rows.map((r) => view(r, { owner: names.get(r.user_id) }));
    }
    return q.mine.all(user.id).map((r) => view(r));
}

async function create(body, user) {
    assertCan(user);
    if (q.countMine.get(user.id).n >= MAX_REPORTS) throw new HttpError(400, `Máximo ${MAX_REPORTS} reportes programados por persona`);
    const data = await clean(body, user);
    const info = q.insert.run({ ...data, user_id: user.id, manager_id: roles.isAdmin(user) ? null : membership.managerOf(user.id) || user.id });
    return view(q.byId.get(info.lastInsertRowid));
}

async function update(id, body, user) {
    assertCan(user);
    const row = own(user, q.byId.get(toId(id, 'reporte')));
    const owner = row.user_id === user.id ? user : await traccar.getUser(row.user_id);
    const data = await clean(body, owner);
    q.update.run({ ...data, id: row.id });
    return view(q.byId.get(row.id));
}

function toggle(id, enabled, user) {
    assertCan(user);
    const row = own(user, q.byId.get(toId(id, 'reporte')));
    q.toggle.run(enabled ? 1 : 0, row.id);
    return view(q.byId.get(row.id));
}

function remove(id, user) {
    assertCan(user);
    const row = own(user, q.byId.get(toId(id, 'reporte')));
    q.remove.run(row.id);
    return { deleted: true };
}

// ---------- Generar y entregar ----------
const safeName = (text) => String(text || 'reporte').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 40) || 'reporte';

function fileLink(token) {
    const base = config.publicApiUrl || `${templates.webUrl(null)}/platform-api`;
    return `${base.replace(/\/+$/, '')}/scheduled-reports/files/${token}`;
}

let busy = Promise.resolve();
// De a uno: dos reportes grandes a la vez pueden tumbar un servidor chico.
const serialize = (fn) => {
    const run = busy.then(fn, fn);
    busy = run.catch(() => {});
    return run;
};

async function runReport(row, { trigger = 'auto', now = new Date() } = {}) {
    return serialize(async () => {
        const owner = await traccar.getUser(row.user_id).catch(() => null);
        if (!owner || owner.disabled) throw new HttpError(409, 'El dueño del reporte ya no existe o está deshabilitado');
        const period = periodFor(row.frequency, now);
        const all = await devicesOf(owner.id, Boolean(owner.administrator));
        const devices = resolveDevices(all, parseList(row.device_ids), parseList(row.group_ids));
        const title = row.name;
        const stamp = partsIn(now, tz());
        const baseName = `${safeName(title)}-${stamp.date}-${crypto.randomBytes(3).toString('hex')}`;
        const token = crypto.randomBytes(20).toString('hex');
        const expires = new Date(now.getTime() + FILE_DAYS * 86400000).toISOString().slice(0, 19).replace('T', ' ');
        const base = {
            report_id: row.id, user_id: row.user_id, name: title, type: row.type, format: row.format,
            period_from: period.from.toISOString(), period_to: period.to.toISOString(), device_count: devices.length, rows: 0,
            file_name: null, file_path: null, file_size: 0, token, status: 'error', error: null, email_status: null, trigger_kind: trigger, expires_at: expires,
        };
        let result;
        try {
            if (!devices.length) throw new Error('No hay vehículos activos en este reporte');
            result = await generator.generate({
                type: row.type, format: row.format, title, from: period.from, to: period.to, devices,
                managerId: row.manager_id, dir: DIR, baseName,
            });
        } catch (error) {
            const info = q.insertRun.run({ ...base, error: String(error.message).slice(0, 300) });
            q.ran.run(stamp.date, 'error', row.id);
            console.error('[REPORTES PROGRAMADOS]', title, error.message);
            return runView(q.runById.get(info.lastInsertRowid));
        }

        const fileName = `${baseName}.${result.ext}`;
        const link = fileLink(token);
        const periodLabel = generator.periodText(period.from, period.to);
        const typeLabel = generator.TYPES[row.type].label;
        const sizeText = result.size > 1024 * 1024 ? `${(result.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(result.size / 1024))} KB`;

        // Centro de notificaciones (+ push al celular) con el botón de descarga.
        try {
            delivery.deliver({
                users: [owner],
                channels: ['web', 'push'],
                title: `Reporte listo: ${title}`,
                message: `${typeLabel} · ${periodLabel} · ${devices.length} vehículo${devices.length === 1 ? '' : 's'} · ${row.format === 'excel' ? 'Excel' : 'PDF'} (${sizeText})`,
                type: 'scheduledReport',
                createdBy: owner.id,
                link,
                linkText: row.format === 'excel' ? 'Descargar Excel' : 'Descargar PDF',
            });
        } catch (error) {
            console.error('[REPORTES PROGRAMADOS] Aviso:', error.message);
        }

        // Correo con el archivo adjunto y el botón de descarga.
        const emails = parseList(row.emails);
        const recipients = emails.length ? emails : [owner.email].filter(Boolean);
        let emailStatus = 'sin correo';
        if (recipients.length) {
            const vars = {
                user: owner.name || owner.email,
                date: generator.fmtDateTime(now),
                link,
                report: title,
                type: typeLabel,
                period: periodLabel,
                vehicles: devices.map((d) => d.name).join(', '),
                format: row.format === 'excel' ? 'Excel' : 'PDF',
                expires: `${FILE_DAYS} días`,
            };
            const sent = [];
            const failed = [];
            for (const to of recipients) {
                try {
                    // eslint-disable-next-line no-await-in-loop
                    await templates.sendTemplate('scheduledReport', to, vars, null, [{ filename: fileName, path: result.file }], row.manager_id);
                    sent.push(to);
                } catch (error) {
                    failed.push(`${to}: ${String(error.message).slice(0, 120)}`);
                }
            }
            emailStatus = failed.length ? `enviado a ${sent.length}, falló: ${failed.join('; ')}`.slice(0, 300) : `enviado a ${sent.join(', ')}`;
        }

        const info = q.insertRun.run({ ...base, rows: result.rows, file_name: fileName, file_path: result.file, file_size: result.size, status: 'ok', email_status: emailStatus });
        q.ran.run(stamp.date, 'ok', row.id);
        return runView(q.runById.get(info.lastInsertRowid));
    });
}

const manualRuns = new Map();
async function runNow(id, user) {
    assertCan(user);
    const row = own(user, q.byId.get(toId(id, 'reporte')));
    const last = manualRuns.get(user.id) || 0;
    if (Date.now() - last < 60_000) throw new HttpError(429, 'Espera un minuto antes de generar otro reporte a mano');
    manualRuns.set(user.id, Date.now());
    return runReport(row, { trigger: 'manual' });
}

function runs(user) {
    assertCan(user);
    return (roles.isAdmin(user) ? q.runsAll.all() : q.runsMine.all(user.id)).map(runView);
}

function removeRun(id, user) {
    assertCan(user);
    const row = q.runById.get(toId(id, 'reporte generado'));
    if (!row) throw new HttpError(404, 'Reporte generado no encontrado');
    if (!roles.isAdmin(user) && row.user_id !== user.id) throw new HttpError(403, 'Este reporte no es tuyo');
    unlink(row);
    q.removeRun.run(row.id);
    return { deleted: true };
}

const unlink = (row) => {
    try {
        if (row.file_path && fs.existsSync(row.file_path)) fs.unlinkSync(row.file_path);
    } catch {
        // ya no existe
    }
};

// Archivo para descargar: por enlace (token del correo) o por id (usuario con sesión).
function fileByToken(token) {
    const row = q.runByToken.get(String(token || ''));
    if (!row || row.status !== 'ok' || !row.file_path || !fs.existsSync(row.file_path)) throw new HttpError(404, 'El reporte ya no está disponible (los archivos se guardan 30 días)');
    return { path: row.file_path, name: row.file_name, format: row.format };
}
function fileById(id, user) {
    assertCan(user);
    const row = q.runById.get(toId(id, 'reporte generado'));
    if (!row) throw new HttpError(404, 'Reporte generado no encontrado');
    if (!roles.isAdmin(user) && row.user_id !== user.id) throw new HttpError(403, 'Este reporte no es tuyo');
    return fileByToken(row.token);
}

// ---------- Programador ----------
let ticking = false;
async function tick(now = new Date()) {
    if (ticking) return 0;
    ticking = true;
    let ran = 0;
    try {
        const p = partsIn(now, tz());
        for (const row of q.enabled.all()) {
            const dayOk = row.frequency === 'daily' || (row.frequency === 'weekly' && p.weekday === row.weekday) || (row.frequency === 'monthly' && p.day === row.monthday);
            if (dayOk && p.hour === row.hour && row.last_run_day !== p.date) {
                // eslint-disable-next-line no-await-in-loop
                await runReport(row, { trigger: 'auto', now }).catch((error) => console.error('[REPORTES PROGRAMADOS]', row.name, error.message));
                ran += 1;
            }
        }
        // Limpieza de archivos vencidos.
        q.expired.all().forEach((row) => { unlink(row); q.removeRun.run(row.id); });
    } finally {
        ticking = false;
    }
    return ran;
}

let timer = null;
function start() {
    clearInterval(timer);
    timer = setInterval(() => tick().catch((error) => console.error('[REPORTES PROGRAMADOS]', error.message)), 60_000);
    timer.unref();
}
const stop = () => clearInterval(timer);

module.exports = {
    options, list, create, update, toggle, remove, runNow, runs, removeRun, fileByToken, fileById, tick, start, stop,
    canSchedule, periodFor, allowedFrequencies, FILE_DAYS, MAX_REPORTS,
};
