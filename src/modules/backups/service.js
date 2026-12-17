const fs = require('fs');
const { exec } = require('child_process');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const db = require('../../database/database');
const config = require('../../config/env');
const { HttpError } = require('../../utils/http');
const traccarDb = require('./traccarDb');
const traccar = require('../../integrations/traccar');
const drive = require('./drive');

// ===================================================================
// RESPALDOS (Servidor › Respaldos)
// ===================================================================
// 1) Historial: borra cada día las posiciones y eventos más antiguos que N
//    días (de ahí salen recorridos, paradas, eventos y alertas). La última
//    posición de cada vehículo nunca se borra. Lo hace la API por lotes
//    pequeños para no frenar a Traccar (Traccar 5/6 no trae esta opción).
// 2) Copias de seguridad de la base de Traccar y de la base de esta API,
//    manuales o automáticas, comprimidas en <api>/backups.
// 3) Google Drive (opcional): cada copia se sube también a una carpeta de
//    tu Drive. Las claves nunca se devuelven al navegador.
// 4) Restaurar: primero se crea una copia del estado actual; luego se carga
//    la base de Traccar (y se reinicia Traccar) y/o la de la plataforma (la
//    API se reinicia y la cambia al arrancar). Subir: un respaldo de otro
//    servidor llega en partes de 8 MB (para no chocar con el límite del proxy).
// ===================================================================

const FILE_RE = /^(traccar|platform-api)-(\d{8}-\d{4}(?:-\d{1,3})?)\.(sql|mv\.db|h2\.db|db)\.gz$/;
const PERIODS = [1, 2, 3, 7];

const DEFAULTS = {
    retention: { enabled: false, days: 90 },
    schedule: { type: 'manual', periodDays: 1, hour: 0, keep: 7 },
    drive: {
        clientId: '',
        clientSecret: '',
        refreshToken: '',
        accessToken: '',
        accessExpires: 0,
        email: '',
        folderId: '',
        upload: false,
        connectedAt: null,
        lastUpload: null,
    },
    state: { lastAutoBackup: null, lastAutoCleanup: null },
    oauth: null,
};

// ---------- Ajustes guardados en SQLite ----------
const readSetting = db.prepare('SELECT value FROM backup_settings WHERE key = ?');
const writeSetting = db.prepare(`
    INSERT INTO backup_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`);

function get(key) {
    const base = DEFAULTS[key];
    try {
        const value = JSON.parse(readSetting.get(key)?.value || 'null');
        if (value && base && typeof base === 'object') return { ...base, ...value };
        return value ?? (base && typeof base === 'object' ? { ...base } : base);
    } catch {
        return base && typeof base === 'object' ? { ...base } : base;
    }
}
const set = (key, value) => writeSetting.run(key, JSON.stringify(value));

// ---------- Registro de ejecuciones ----------
const insertRun = db.prepare("INSERT INTO backup_runs (kind, trigger, status, step, started_by) VALUES (?, ?, 'running', ?, ?)");
const updateStep = db.prepare('UPDATE backup_runs SET step = ? WHERE id = ?');
const finishRun = db.prepare('UPDATE backup_runs SET status = ?, step = NULL, message = ?, files = ?, details = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?');
const selectRun = db.prepare('SELECT * FROM backup_runs WHERE id = ?');
const lastRun = db.prepare('SELECT * FROM backup_runs WHERE kind = ? AND status != ? ORDER BY id DESC LIMIT 1');

const utc = (value) => (value && !/[zZ]|[+-]\d\d:\d\d$/.test(value) ? `${value.replace(' ', 'T')}Z` : value);
const parseJson = (value) => {
    try {
        return value ? JSON.parse(value) : null;
    } catch {
        return null;
    }
};
const runView = (row) =>
    row && {
        id: row.id,
        kind: row.kind,
        trigger: row.trigger,
        status: row.status,
        step: row.step,
        message: row.message,
        files: parseJson(row.files) || [],
        // Copias: resultado de la subida a Drive. Limpieza: filas borradas.
        ...(row.kind === 'backup' ? { drive: parseJson(row.details) } : { result: parseJson(row.details) }),
        startedAt: utc(row.started_at),
        finishedAt: utc(row.finished_at),
    };

// ---------- Hora del servidor (zona de TIMEZONE) ----------
const timeZone = () => {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: config.timeZone });
        return config.timeZone;
    } catch {
        return 'UTC';
    }
};

function zoned(date = new Date()) {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-GB', {
            timeZone: timeZone(),
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
        })
            .formatToParts(date)
            .map((p) => [p.type, p.value]),
    );
    const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    const offset = Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
    const sign = offset >= 0 ? '+' : '-';
    const abs = Math.abs(offset);
    return {
        ...parts,
        hourNumber: Number(parts.hour),
        day: `${parts.year}-${parts.month}-${parts.day}`,
        stamp: `${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}`,
        local: `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`,
        offset: `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`,
    };
}

// ---------- Archivos ----------
const dir = () => config.backups.dir;
const ensureDir = () => fs.mkdirSync(dir(), { recursive: true });

function listFiles() {
    let names = [];
    try {
        names = fs.readdirSync(dir());
    } catch {
        return [];
    }
    return names
        .map((name) => {
            const match = FILE_RE.exec(name);
            if (!match) return null;
            try {
                const stat = fs.statSync(path.join(dir(), name));
                return { name, kind: match[1], group: match[2], size: stat.size, createdAt: stat.mtime.toISOString(), mtime: stat.mtimeMs };
            } catch {
                return null;
            }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime)
        .map(({ mtime, ...file }) => file);
}

// Valida el nombre (evita "../" y cualquier archivo que no sea un respaldo).
function filePath(name) {
    const clean = String(name || '');
    if (!FILE_RE.test(clean) || clean !== path.basename(clean)) throw new HttpError(400, 'Nombre de archivo no válido');
    const full = path.join(dir(), clean);
    if (path.dirname(full) !== path.resolve(dir())) throw new HttpError(400, 'Nombre de archivo no válido');
    if (!fs.existsSync(full)) throw new HttpError(404, 'Ese respaldo ya no existe');
    return full;
}

function deleteFile(name) {
    fs.rmSync(filePath(name), { force: true });
    return { deleted: true, files: listFiles() };
}

// Grupos (una ejecución = un grupo de archivos con la misma fecha).
const groupsOf = (files, groupKey, timeKey) => {
    const groups = new Map();
    files.forEach((file) => {
        const key = groupKey(file);
        const time = timeKey(file);
        const entry = groups.get(key) || { key, time: 0, files: [] };
        entry.files.push(file);
        entry.time = Math.max(entry.time, time);
        groups.set(key, entry);
    });
    return [...groups.values()].sort((a, b) => b.time - a.time);
};

function pruneLocal(keep) {
    const files = listFiles();
    const old = groupsOf(files, (f) => f.group, (f) => Date.parse(f.createdAt)).slice(keep);
    old.forEach((group) => group.files.forEach((file) => fs.rmSync(path.join(dir(), file.name), { force: true })));
    return old.reduce((sum, group) => sum + group.files.length, 0);
}

function uniqueStamp() {
    const base = zoned().stamp;
    const taken = new Set(listFiles().map((f) => f.group));
    if (!taken.has(base)) return base;
    for (let i = 2; i < 1000; i += 1) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
    return `${base}-${crypto.randomInt(1000)}`;
}

// ---------- Información de la base (con caché corta) ----------
let dbCache = null;
async function databaseInfo(refresh = false) {
    if (!refresh && dbCache && dbCache.expires > Date.now()) return dbCache.info;
    let info;
    try {
        info = await traccarDb.inspect(traccarDb.connection());
    } catch (error) {
        info = { type: null, reachable: false, canQuery: false, error: error.message };
    }
    dbCache = { info, expires: Date.now() + 60_000 };
    return info;
}

// ---------- Trabajos (uno a la vez) ----------
let current = null;

const busyMessage = () => {
    if (current?.kind === 'restore') return 'Se está restaurando un respaldo; espera a que termine';
    if (current?.kind === 'backup') return 'Ya hay un respaldo en curso; espera a que termine';
    return 'Se está limpiando el historial; espera a que termine';
};

function startJob(kind, trigger, userId, task) {
    if (current) {
        throw new HttpError(409, busyMessage());
    }
    const id = Number(insertRun.run(kind, trigger, kind === 'backup' ? 'Preparando…' : 'Buscando datos antiguos…', userId ?? null).lastInsertRowid);
    current = { id, kind };
    const step = (text) => updateStep.run(text, id);
    const promise = (async () => {
        try {
            const result = await task(step);
            finishRun.run(result.status || 'ok', result.message || null, JSON.stringify(result.files || []), result.details ? JSON.stringify(result.details) : null, id);
        } catch (error) {
            console.error(`[Respaldos] ${kind} #${id}:`, error.message);
            finishRun.run('error', error.message, '[]', null, id);
        } finally {
            current = null;
        }
        return runView(selectRun.get(id));
    })();
    return { id, promise };
}

// ---------- Copia de seguridad ----------
async function gzipFile(source, target) {
    await pipeline(fs.createReadStream(source), zlib.createGzip({ level: 6 }), fs.createWriteStream(target));
}

async function backupTask(step, { prune = true } = {}) {
    ensureDir();
    const stamp = uniqueStamp();
    const files = [];
    const errors = [];

    // 1. Base de esta API (SQLite, copia consistente en caliente).
    step('Copiando la base de la API…');
    const tmp = path.join(dir(), `.platform-api-${stamp}.db.tmp`);
    const apiName = `platform-api-${stamp}.db.gz`;
    try {
        if (typeof db.backup === 'function') {
            await db.backup(tmp); // copia en caliente sin bloquear la API
        } else {
            db.prepare('VACUUM INTO ?').run(tmp);
        }
        await gzipFile(tmp, path.join(dir(), `${apiName}.part`));
        fs.renameSync(path.join(dir(), `${apiName}.part`), path.join(dir(), apiName));
        files.push(apiName);
    } catch (error) {
        errors.push(`Base de la API: ${error.message}`);
        fs.rmSync(path.join(dir(), `${apiName}.part`), { force: true });
    } finally {
        fs.rmSync(tmp, { force: true });
    }

    // 2. Base de Traccar.
    step('Copiando la base de Traccar…');
    const part = path.join(dir(), `traccar-${stamp}.part`);
    try {
        const conn = traccarDb.connection();
        if (!conn.type) throw new HttpError(503, conn.error || 'traccar.xml no tiene database.url');
        const ext = await traccarDb.dump(conn, part);
        const name = `traccar-${stamp}${ext}`;
        fs.renameSync(part, path.join(dir(), name));
        files.push(name);
    } catch (error) {
        errors.push(`Base de Traccar: ${error.message}`);
        fs.rmSync(part, { force: true });
    }

    const schedule = get('schedule');
    let pruned = 0;
    if (files.length && prune) pruned = pruneLocal(schedule.keep);

    // 3. Google Drive.
    let driveResult = null;
    const settings = get('drive');
    if (files.length && settings.upload && settings.refreshToken) {
        step('Subiendo a Google Drive…');
        driveResult = await uploadToDrive(files, schedule.keep);
    }

    const sizes = files.map((name) => fs.statSync(path.join(dir(), name)).size).reduce((a, b) => a + b, 0);
    const parts = [];
    if (files.length) parts.push(`${files.length} archivo(s), ${formatBytes(sizes)}`);
    if (pruned) parts.push(`se borraron ${pruned} archivo(s) antiguos`);
    if (errors.length) parts.push(errors.join(' · '));
    return {
        status: errors.length ? 'error' : 'ok',
        message: parts.join('. ') || null,
        files,
        details: driveResult,
    };
}

const formatBytes = (bytes) => {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
};

function runBackup(user, trigger = 'manual') {
    const job = startJob('backup', trigger, user?.id, backupTask);
    return { job: runView(selectRun.get(job.id)), promise: job.promise };
}

// ---------- Limpieza del historial ----------
async function cleanupTask(step) {
    const retention = get('retention');
    const conn = traccarDb.connection();
    const result = await traccarDb.cleanup(conn, retention.days, {
        onProgress: ({ events, positions, table }) =>
            step(`Borrando ${table === 'events' ? 'eventos' : 'posiciones'}… (${positions.toLocaleString('es')} posiciones, ${events.toLocaleString('es')} eventos)`),
    });
    dbCache = null;
    return {
        status: 'ok',
        message: `Se borraron ${result.positions.toLocaleString('es')} posiciones y ${result.events.toLocaleString('es')} eventos anteriores a ${result.cutoff}.`,
        files: [],
        details: { positions: result.positions, events: result.events, cutoff: result.cutoff },
    };
}

function runCleanup(user, trigger = 'manual') {
    const retention = get('retention');
    if (trigger === 'manual' && !retention.enabled) throw new HttpError(400, 'Primero activa y guarda la limpieza automática del historial');
    const job = startJob('cleanup', trigger, user?.id, cleanupTask);
    return { job: runView(selectRun.get(job.id)), promise: job.promise };
}

// ---------- Google Drive ----------
async function driveToken() {
    const settings = get('drive');
    if (!settings.refreshToken) throw new HttpError(400, 'Google Drive no está conectado');
    if (settings.accessToken && settings.accessExpires > Date.now() + 60_000) return settings.accessToken;
    const token = await drive.refresh({ clientId: settings.clientId, clientSecret: settings.clientSecret, refreshToken: settings.refreshToken });
    set('drive', { ...get('drive'), accessToken: token.access_token, accessExpires: Date.now() + (Number(token.expires_in) || 3600) * 1000 });
    return token.access_token;
}

const folderName = () => `${config.companyName} respaldos`;

async function uploadToDrive(files, keep) {
    const result = { at: new Date().toISOString(), ok: false, uploaded: [], message: null };
    try {
        const token = await driveToken();
        const settings = get('drive');
        const folderId = await drive.ensureFolder(token, settings.folderId, folderName());
        if (folderId !== settings.folderId) set('drive', { ...get('drive'), folderId });
        for (const name of files) {
            await drive.upload(token, folderId, path.join(dir(), name), name);
            result.uploaded.push(name);
        }
        // Se guardan en Drive las mismas N últimas copias que en el servidor.
        const remote = (await drive.listFolder(token, folderId)).filter((f) => FILE_RE.test(f.name));
        const old = groupsOf(remote, (f) => FILE_RE.exec(f.name)[2], (f) => Date.parse(f.createdTime) || 0).slice(keep);
        for (const group of old) for (const file of group.files) await drive.remove(token, file.id).catch(() => null);
        result.ok = true;
        result.removed = old.reduce((sum, group) => sum + group.files.length, 0);
        result.message = `Subidos ${result.uploaded.length} archivo(s) a «${folderName()}»`;
    } catch (error) {
        result.message = error.message;
    }
    set('drive', { ...get('drive'), lastUpload: result });
    return result;
}

function callbackUrl(req, base) {
    if (config.publicApiUrl) return `${config.publicApiUrl}/backups/drive/callback`;
    if (base) {
        try {
            const url = new URL(String(base));
            if (['http:', 'https:'].includes(url.protocol) && url.host === req.get('host')) {
                return `${url.origin}${url.pathname.replace(/\/+$/, '')}/backups/drive/callback`;
            }
        } catch {
            // se ignora: se calcula abajo
        }
    }
    const prefix = String(req.get('x-forwarded-prefix') || (req.originalUrl.startsWith('/platform-api/') ? '/platform-api' : '')).replace(/\/+$/, '');
    return `${req.protocol || 'http'}://${req.get('host')}${prefix}/backups/drive/callback`;
}

function driveView(req, base) {
    const settings = get('drive');
    return {
        clientId: settings.clientId,
        hasSecret: Boolean(settings.clientSecret),
        connected: Boolean(settings.refreshToken),
        email: settings.email || '',
        connectedAt: settings.connectedAt,
        upload: Boolean(settings.upload),
        lastUpload: settings.lastUpload,
        folderName: folderName(),
        redirectUri: callbackUrl(req, base),
        scope: drive.SCOPE,
    };
}

function saveDrive(body = {}) {
    const settings = get('drive');
    const next = { ...settings };
    if ('clientId' in body) {
        const clientId = String(body.clientId || '').trim();
        if (clientId && !/^[A-Za-z0-9._-]{10,200}$/.test(clientId)) throw new HttpError(400, 'El ID de cliente no es válido (termina en .apps.googleusercontent.com)');
        if (clientId !== settings.clientId) {
            // Otra app de Google: la conexión anterior ya no sirve.
            Object.assign(next, { refreshToken: '', accessToken: '', accessExpires: 0, email: '', connectedAt: null });
        }
        next.clientId = clientId;
    }
    if (typeof body.clientSecret === 'string' && body.clientSecret.trim()) {
        const secret = body.clientSecret.trim();
        if (!/^[A-Za-z0-9._-]{8,200}$/.test(secret)) throw new HttpError(400, 'El secreto del cliente no es válido');
        next.clientSecret = secret;
    }
    if ('upload' in body) next.upload = Boolean(body.upload);
    set('drive', next);
}

function driveAuth(req, base) {
    const settings = get('drive');
    if (!settings.clientId || !settings.clientSecret) throw new HttpError(400, 'Primero guarda el ID de cliente y el secreto de Google');
    const redirectUri = callbackUrl(req, base);
    const state = crypto.randomBytes(24).toString('hex');
    set('oauth', { state, redirectUri, expires: Date.now() + 15 * 60_000, userId: req.user?.id ?? null });
    return { url: drive.authUrl({ clientId: settings.clientId, redirectUri, state }), redirectUri };
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const callbackPage = (ok, message) => `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Google Drive</title></head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0">
<div style="max-width:420px;padding:32px;text-align:center">
<div style="width:56px;height:56px;margin:0 auto 16px;border-radius:50%;display:grid;place-items:center;font-size:28px;font-weight:700;background:${ok ? '#16a34a' : '#dc2626'}">${ok ? '&#10003;' : '!'}</div>
<h2 style="margin:0 0 8px">${ok ? 'Google Drive conectado' : 'No se pudo conectar Google Drive'}</h2>
<p style="margin:0;color:#94a3b8">${escapeHtml(message)}</p>
</div>
<script>try{if(window.opener){window.opener.postMessage({type:'vz-drive',ok:${ok ? 'true' : 'false'}},'*')}}catch(e){}${ok ? 'setTimeout(function(){window.close()},1800);' : ''}</script>
</body></html>`;

async function driveCallback(query) {
    const saved = get('oauth');
    const state = String(query.state || '');
    const valid =
        saved?.state &&
        state.length === saved.state.length &&
        crypto.timingSafeEqual(Buffer.from(state), Buffer.from(saved.state)) &&
        saved.expires > Date.now();
    if (!valid) return { status: 400, html: callbackPage(false, 'El enlace caducó o no es válido. Vuelve a tocar «Conectar con Google Drive».') };
    set('oauth', null);
    if (query.error) return { status: 400, html: callbackPage(false, query.error === 'access_denied' ? 'No diste permiso. Puedes intentarlo de nuevo.' : `Google respondió: ${query.error}`) };
    if (!query.code) return { status: 400, html: callbackPage(false, 'Google no envió el código de autorización.') };
    const settings = get('drive');
    try {
        const token = await drive.exchangeCode({ clientId: settings.clientId, clientSecret: settings.clientSecret, redirectUri: saved.redirectUri, code: String(query.code) });
        const refreshToken = token.refresh_token || settings.refreshToken;
        if (!refreshToken) throw new HttpError(502, 'Google no entregó un token de actualización. Quita el acceso de la app en tu cuenta de Google y vuelve a conectar.');
        const email = await drive.accountEmail(token.access_token).catch(() => '');
        const folderId = await drive.ensureFolder(token.access_token, settings.email === email ? settings.folderId : '', folderName());
        set('drive', {
            ...get('drive'),
            refreshToken,
            accessToken: token.access_token,
            accessExpires: Date.now() + (Number(token.expires_in) || 3600) * 1000,
            email,
            folderId,
            connectedAt: new Date().toISOString(),
        });
        return { status: 200, html: callbackPage(true, `Cuenta ${email || 'de Google'} conectada. Los respaldos se guardan en la carpeta «${folderName()}». Ya puedes cerrar esta ventana.`) };
    } catch (error) {
        return { status: 502, html: callbackPage(false, error.message) };
    }
}

async function driveDisconnect() {
    const settings = get('drive');
    await drive.revoke(settings.refreshToken || settings.accessToken);
    set('drive', { ...settings, refreshToken: '', accessToken: '', accessExpires: 0, email: '', connectedAt: null, upload: false });
}

// ---------- Restaurar ----------
// El estado vive en un archivo (no en la base): sobrevive al reinicio de la
// API y a que se cambie la base de la plataforma.
const statusFile = () => path.join(dir(), '.restauracion.json');
const CONFIRM_WORD = 'RESTAURAR';

function restoreStatus() {
    try {
        return JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
    } catch {
        return null;
    }
}

function saveRestore(state) {
    ensureDir();
    const tmp = `${statusFile()}.nuevo`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, statusFile());
    return state;
}

const extOf = (name) => FILE_RE.exec(name)?.[3];

// Revisa lo que se va a restaurar antes de tocar nada.
async function restorePlan(names) {
    const list = [...new Set((Array.isArray(names) ? names : [names]).map(String).filter(Boolean))];
    if (!list.length || list.length > 2) throw new HttpError(400, 'Elige qué restaurar: la base de Traccar, la de la plataforma o las dos');
    const plan = {};
    for (const name of list) {
        const full = filePath(name);
        const kind = FILE_RE.exec(name)[1];
        if (plan[kind]) throw new HttpError(400, 'Elige un solo archivo de cada tipo');
        if (kind === 'traccar') {
            const conn = traccarDb.connection();
            if (!conn.type) throw new HttpError(503, conn.error || 'traccar.xml no tiene database.url');
            if (conn.type === 'h2') {
                throw new HttpError(400, 'Tu Traccar usa la base H2: no se puede restaurar con Traccar encendido. Restáurala copiando el archivo con Traccar apagado (pídeselo a tu técnico).');
            }
            if (conn.type !== 'mysql' && conn.type !== 'postgresql') throw new HttpError(400, 'Tu base de Traccar no es compatible con la restauración (usa MySQL, MariaDB o PostgreSQL).');
            if (extOf(name) !== 'sql') throw new HttpError(400, 'Ese respaldo de Traccar es de una base H2: no se puede cargar en MySQL ni PostgreSQL.');
            const content = traccarDb.detectContent(await traccarDb.headOf(full));
            if (!content) throw new HttpError(400, 'El archivo no parece un respaldo de Traccar (no es un volcado de MySQL ni de PostgreSQL).');
            if (content !== conn.type) {
                const label = { mysql: 'MySQL/MariaDB', postgresql: 'PostgreSQL' };
                throw new HttpError(400, `Ese respaldo es de ${label[content]} y tu Traccar usa ${label[conn.type]}.`);
            }
            plan.traccar = { name, full, conn };
        } else {
            if (extOf(name) !== 'db' || traccarDb.detectContent(await traccarDb.headOf(full)) !== 'sqlite') {
                throw new HttpError(400, 'El archivo no parece un respaldo de la plataforma.');
            }
            plan.platform = { name, full };
        }
    }
    return plan;
}

const runCommand = (command) =>
    new Promise((resolve) => {
        exec(command, { timeout: 60_000 }, (error, stdout, stderr) => {
            resolve({ ok: !error, output: String(stderr || stdout || error?.message || '').trim().slice(0, 500) });
        });
    });

async function restartTraccar() {
    const { restartCommand, restartTimeout } = config.traccarConfig;
    const restarted = await runCommand(restartCommand);
    if (!restarted.ok) return `No se pudo reiniciar Traccar (${restarted.output}); reinícialo a mano.`;
    await new Promise((r) => setTimeout(r, 3000));
    const until = Date.now() + restartTimeout * 1000;
    while (Date.now() < until) {
        if (await traccar.ping().catch(() => false)) return null;
        await new Promise((r) => setTimeout(r, 3000));
    }
    return 'Traccar todavía no responde: revisa el servidor.';
}

// body: { files: [nombres], confirm: 'RESTAURAR' }
async function runRestore(user, body = {}) {
    if (String(body.confirm || '').trim().toUpperCase() !== CONFIRM_WORD) throw new HttpError(400, 'Escribe RESTAURAR para confirmar');
    if (current) throw new HttpError(409, busyMessage());
    const plan = await restorePlan(body.files);
    if (current) throw new HttpError(409, busyMessage());
    current = { id: 'restore', kind: 'restore' };
    const files = [plan.traccar?.name, plan.platform?.name].filter(Boolean);
    let state = saveRestore({
        id: crypto.randomBytes(6).toString('hex'),
        status: 'running',
        step: 'Preparando…',
        files,
        safety: [],
        message: null,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        by: user?.id ?? null,
    });
    const update = (changes) => {
        state = saveRestore({ ...state, ...changes });
        return state;
    };
    // Copias de trabajo: la copia previa podría borrar el archivo elegido
    // (si se guardan pocas copias).
    const work = [];
    const workCopy = (full) => {
        const target = path.join(dir(), `.restaurar-${path.basename(full)}`);
        fs.copyFileSync(full, target);
        work.push(target);
        return target;
    };

    (async () => {
        let exiting = false;
        try {
            const traccarWork = plan.traccar ? workCopy(plan.traccar.full) : null;
            const platformWork = plan.platform ? workCopy(plan.platform.full) : null;

            // 1. Copia del estado actual (por si hay que volver atrás).
            const safety = await backupTask((text) => update({ step: `Respaldo previo: ${text}` }), { prune: false });
            const missing = [plan.traccar && !safety.files.some((n) => n.startsWith('traccar-')) && 'Traccar', plan.platform && !safety.files.some((n) => n.startsWith('platform-api-')) && 'la plataforma'].filter(Boolean);
            if (missing.length) throw new HttpError(500, `No se pudo crear el respaldo previo de ${missing.join(' y ')} (${safety.message || 'sin detalle'}). No se restauró nada.`);
            update({ safety: safety.files });

            const notes = [];
            // 2. Base de Traccar.
            if (plan.traccar) {
                update({ step: 'Restaurando la base de Traccar… 0 %' });
                await traccarDb.load(plan.traccar.conn, traccarWork, { onProgress: (p) => update({ step: `Restaurando la base de Traccar… ${p} %` }) });
                dbCache = null;
                update({ step: 'Reiniciando Traccar…' });
                const problem = await restartTraccar();
                if (problem) notes.push(problem);
            }

            // 3. Base de la plataforma: se deja lista y la API se reinicia.
            if (plan.platform) {
                update({ step: 'Preparando la base de la plataforma…' });
                const pending = `${config.databaseFile}.restaurar`;
                await pipeline(fs.createReadStream(platformWork), zlib.createGunzip(), fs.createWriteStream(`${pending}.part`));
                fs.renameSync(`${pending}.part`, pending);
                if (config.backups.restoreExit) {
                    update({ status: 'restarting', step: 'Reiniciando la plataforma con la base restaurada…', message: notes.join(' ') || null });
                    exiting = true;
                    console.log('[Respaldos] Restauración lista: la API se reinicia para usar la base restaurada.');
                    setTimeout(() => process.exit(0), 1500);
                    return;
                }
            }
            update({
                status: 'ok',
                step: null,
                finishedAt: new Date().toISOString(),
                message: ['Restauración terminada.', ...notes].join(' '),
            });
        } catch (error) {
            console.error('[Respaldos] restaurar:', error.message);
            update({ status: 'error', step: null, finishedAt: new Date().toISOString(), message: error.message });
        } finally {
            work.forEach((file) => fs.rmSync(file, { force: true }));
            if (!exiting) current = null;
        }
    })();
    return state;
}

// Al arrancar: termina de informar una restauración que reinició la API.
function finishPendingRestore() {
    const state = restoreStatus();
    if (!state || !['running', 'restarting'].includes(state.status)) return;
    const done = { ...state, step: null, finishedAt: new Date().toISOString() };
    if (state.status === 'restarting' && db.vzRestored === 'ok') {
        saveRestore({ ...done, status: 'ok', message: ['Restauración terminada.', state.message].filter(Boolean).join(' ') });
    } else if (state.status === 'restarting') {
        saveRestore({ ...done, status: 'error', message: `La base de la plataforma no se pudo cambiar al reiniciar${db.vzRestored ? ` (${db.vzRestored})` : ''}.` });
    } else {
        saveRestore({ ...done, status: 'error', message: `Interrumpido: la API se reinició durante la restauración. El respaldo previo es: ${(state.safety || []).join(', ') || 'no se llegó a crear'}.` });
    }
    // Restos de una restauración cortada.
    fs.rmSync(`${config.databaseFile}.restaurar.part`, { force: true });
}

// Quita el aviso de la última restauración (botón «Cerrar» de la pantalla).
function dismissRestore() {
    const state = restoreStatus();
    if (state && !['running', 'restarting'].includes(state.status)) fs.rmSync(statusFile(), { force: true });
    return { ok: true };
}

// ---------- Subir un respaldo (por partes) ----------
const UPLOAD_RE = /^(traccar|platform-api)-[A-Za-z0-9._-]*?\.(sql|mv\.db|h2\.db|db)\.gz$/;
const uploads = new Map(); // id -> { name, total, next, bytes, file, at }

function forgetUpload(id) {
    const entry = uploads.get(id);
    if (entry) fs.rmSync(entry.file, { force: true });
    uploads.delete(id);
}

async function uploadChunk(query = {}, buffer) {
    const id = String(query.id || '');
    const name = path.basename(String(query.name || ''));
    const index = Number(query.index);
    const total = Number(query.total);
    if (!/^[a-f0-9]{16,64}$/.test(id)) throw new HttpError(400, 'Subida no válida');
    if (!UPLOAD_RE.test(name)) {
        throw new HttpError(400, 'El archivo debe ser un respaldo de esta plataforma: su nombre empieza con «traccar-» o «platform-api-» y termina en .gz (como se descarga).');
    }
    if (!Number.isInteger(total) || total < 1 || total > 100_000 || !Number.isInteger(index) || index < 0 || index >= total) throw new HttpError(400, 'Subida no válida');
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new HttpError(400, 'La parte llegó vacía; vuelve a intentarlo');
    if (current?.kind === 'restore') throw new HttpError(409, busyMessage());

    // Subidas abandonadas (más de 1 hora sin partes nuevas).
    for (const [key, entry] of uploads) if (Date.now() - entry.at > 3_600_000) forgetUpload(key);

    let entry = uploads.get(id);
    if (!entry) {
        if (index !== 0) throw new HttpError(409, 'Se cortó la subida; vuelve a subir el archivo');
        ensureDir();
        entry = { name, total, next: 0, bytes: 0, file: path.join(dir(), `.subida-${id}.part`), at: Date.now() };
        fs.rmSync(entry.file, { force: true });
        uploads.set(id, entry);
    }
    if (entry.name !== name || entry.total !== total) throw new HttpError(400, 'Subida no válida');
    if (index < entry.next) return { received: entry.next, total }; // reintento de una parte ya recibida
    if (index > entry.next) throw new HttpError(409, 'Falta una parte del archivo; vuelve a subirlo');
    if (entry.bytes + buffer.length > config.backups.uploadMaxBytes) {
        forgetUpload(id);
        throw new HttpError(413, `El archivo es demasiado grande (máximo ${formatBytes(config.backups.uploadMaxBytes)}).`);
    }
    await fs.promises.appendFile(entry.file, buffer);
    entry.bytes += buffer.length;
    entry.next += 1;
    entry.at = Date.now();
    if (entry.next < total) return { received: entry.next, total };

    // Última parte: se revisa y se guarda con un nombre de respaldo.
    uploads.delete(id);
    try {
        const head = await traccarDb.headOf(entry.file);
        const content = traccarDb.detectContent(head);
        const kind = FILE_RE.exec(name)?.[1] || UPLOAD_RE.exec(name)[1];
        const ext = UPLOAD_RE.exec(name)[2];
        if (kind === 'platform-api' && content !== 'sqlite') throw new HttpError(400, 'El archivo no parece un respaldo de la plataforma.');
        if (kind === 'traccar' && ext === 'sql' && !['mysql', 'postgresql'].includes(content)) throw new HttpError(400, 'El archivo no parece un respaldo de Traccar.');
        let finalName = FILE_RE.test(name) ? name : `${kind}-${uniqueStamp()}.${ext}.gz`;
        if (fs.existsSync(path.join(dir(), finalName))) {
            if (FILE_RE.test(name)) throw new HttpError(409, 'Ese respaldo ya está en el servidor (tiene el mismo nombre).');
            finalName = `${kind}-${uniqueStamp()}.${ext}.gz`;
        }
        fs.renameSync(entry.file, path.join(dir(), finalName));
        return { done: true, name: finalName, files: listFiles() };
    } catch (error) {
        fs.rmSync(entry.file, { force: true });
        throw error;
    }
}

// ---------- Ajustes ----------
async function saveSettings(body = {}) {
    if (body.retention) {
        const current = get('retention');
        const days = body.retention.days === undefined ? current.days : Number(body.retention.days);
        if (!Number.isInteger(days) || days < 7 || days > 3650) throw new HttpError(400, 'Los días deben ser un número entre 7 y 3650');
        const enabled = body.retention.enabled === undefined ? current.enabled : Boolean(body.retention.enabled);
        if (enabled) {
            const info = await databaseInfo(true);
            if (!info.canQuery) {
                throw new HttpError(
                    400,
                    info.type === 'h2'
                        ? 'Tu Traccar usa la base H2 (la de prueba): no se puede limpiar mientras Traccar está encendido. Pasa a MySQL o PostgreSQL para usar esta función.'
                        : `La API no puede conectarse a la base de Traccar: ${info.error || 'revisa database.url en traccar.xml'}`,
                );
            }
        }
        set('retention', { enabled, days });
    }
    if (body.schedule) {
        const current = get('schedule');
        const next = { ...current };
        const s = body.schedule;
        if (s.type !== undefined) {
            if (!['manual', 'auto'].includes(s.type)) throw new HttpError(400, 'Tipo no válido (manual o auto)');
            next.type = s.type;
        }
        if (s.periodDays !== undefined) {
            if (!PERIODS.includes(Number(s.periodDays))) throw new HttpError(400, 'Periodo no válido (1, 2, 3 o 7 días)');
            next.periodDays = Number(s.periodDays);
        }
        if (s.hour !== undefined) {
            const hour = Number(s.hour);
            if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new HttpError(400, 'Hora no válida (0 a 23)');
            next.hour = hour;
        }
        if (s.keep !== undefined) {
            const keep = Number(s.keep);
            if (!Number.isInteger(keep) || keep < 1 || keep > 100) throw new HttpError(400, 'Las copias que se guardan deben ser entre 1 y 100');
            next.keep = keep;
        }
        set('schedule', next);
        if (next.keep < current.keep) pruneLocal(next.keep);
    }
}

async function view(req, { refresh = false, base } = {}) {
    const now = new Date();
    const z = zoned(now);
    return {
        settings: { retention: get('retention'), schedule: get('schedule') },
        server: { now: now.toISOString(), local: z.local, timeZone: timeZone(), utcOffset: z.offset },
        database: await databaseInfo(refresh),
        files: listFiles(),
        dir: dir(),
        running: current && current.kind !== 'restore' ? runView(selectRun.get(current.id)) : null,
        restore: restoreStatus(),
        lastBackup: runView(lastRun.get('backup', 'running')),
        lastCleanup: runView(lastRun.get('cleanup', 'running')),
        drive: driveView(req, base),
    };
}

const job = (id) => {
    const row = selectRun.get(Number(id));
    if (!row) throw new HttpError(404, 'Trabajo no encontrado');
    return runView(row);
};

// ---------- Programador (cada minuto) ----------
// Copia automática: a la hora elegida, cada "periodo" días.
// Limpieza del historial: una vez al día a esa misma hora, después de la copia
// (así la copia todavía contiene los datos que se van a borrar).
function tick(now = new Date()) {
    if (current) return null;
    const schedule = get('schedule');
    const retention = get('retention');
    const state = get('state');
    const z = zoned(now);
    if (z.hourNumber !== schedule.hour) return null;
    const last = Date.parse(state.lastAutoBackup || '') || 0;
    const backupDue = schedule.type === 'auto' && now.getTime() - last >= schedule.periodDays * 86_400_000 - 2 * 3_600_000;
    const cleanupDue = retention.enabled && state.lastAutoCleanup !== z.day;
    if (!backupDue && !cleanupDue) return null;
    set('state', { ...state, ...(backupDue ? { lastAutoBackup: now.toISOString() } : {}), ...(cleanupDue ? { lastAutoCleanup: z.day } : {}) });
    const chain = async () => {
        if (backupDue) await runBackup(null, 'auto').promise;
        if (cleanupDue) await runCleanup(null, 'auto').promise;
    };
    return chain().catch((error) => console.error('[Respaldos] programador:', error.message));
}

let timer = null;
function startScheduler() {
    finishPendingRestore();
    // Lo que quedó a medias si la API se apagó durante un respaldo.
    db.prepare("UPDATE backup_runs SET status = 'error', step = NULL, message = 'Interrumpido: la API se reinició', finished_at = CURRENT_TIMESTAMP WHERE status = 'running'").run();
    try {
        fs.readdirSync(dir())
            .filter((name) => name.endsWith('.part') || name.endsWith('.tmp') || name.startsWith('.restaurar-'))
            .forEach((name) => fs.rmSync(path.join(dir(), name), { force: true }));
    } catch {
        // la carpeta aún no existe
    }
    clearInterval(timer);
    timer = setInterval(() => tick(), 60_000);
    timer.unref();
}

const stopScheduler = () => clearInterval(timer);

module.exports = {
    view,
    getRetention: () => get('retention'),
    saveSettings,
    runBackup,
    runCleanup,
    job,
    filePath,
    deleteFile,
    listFiles,
    saveDrive,
    driveAuth,
    driveCallback,
    driveDisconnect,
    driveView,
    runRestore,
    restoreStatus,
    dismissRestore,
    uploadChunk,
    tick,
    startScheduler,
    stopScheduler,
    FILE_RE,
};
