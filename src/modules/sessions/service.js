const crypto = require('crypto');
const config = require('../../config/env');
const traccar = require('../../integrations/traccar');
const xml = require('../../integrations/traccarXml');
const channels = require('../channels/service');
const { HttpError, toId } = require('../../utils/http');

// ===================================================================
// SESIONES
// ===================================================================
// Traccar guarda la sesión del navegador (cookie JSESSIONID) pero:
//  - no cierra las sesiones abiertas cuando cambia la contraseña,
//  - la cookie dura "web.sessionTimeout" segundos contados desde el inicio
//    de sesión (no se renueva con el uso).
// Aquí se resuelve sin tocar Traccar:
//  1) /auth/check: la web pregunta cada minuto si su sesión sigue válida
//     (usuario deshabilitado, cuenta vencida, contraseña cambiada) y, si
//     lo está, se renueva la fecha de vencimiento de la cookie. Así la
//     sesión solo termina después de N días SIN entrar.
//  2) Cada cambio de contraseña guarda la hora del cambio; las sesiones
//     iniciadas antes de esa hora se cierran en todos los dispositivos.
//  3) Ajustes de Traccar (traccar.xml): web.sessionTimeout y
//     web.persistSession (sesiones que sobreviven al reinicio de Traccar).
// ===================================================================

const db = () => require('../../database/database'); // eslint-disable-line global-require

const DAY = 86400;
const DEFAULT_DAYS = 30;

// ---------- Límites de uso (en memoria) ----------
function limiter(max, windowMs) {
    const hits = new Map();
    return (key) => {
        const now = Date.now();
        const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
        if (list.length >= max) {
            hits.set(key, list);
            return false;
        }
        list.push(now);
        hits.set(key, list);
        if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
        return true;
    };
}
const limits = {
    check: limiter(40, 60_000),
    changed: limiter(30, 60 * 60_000),
    resetDone: limiter(10, 15 * 60_000),
};
const ipOf = (req) => req.ip || req.socket?.remoteAddress || 'x';

// ---------- Cookie de sesión de Traccar ----------
const sessionCookie = (req) => {
    const part = String(req.headers.cookie || '')
        .split(';')
        .map((it) => it.trim())
        .find((it) => it.startsWith('JSESSIONID='));
    return part ? part.slice('JSESSIONID='.length) : '';
};

const authOf = (req) => {
    const value = sessionCookie(req);
    return { cookie: value ? `JSESSIONID=${value}` : '', authorization: req.headers.authorization || '' };
};

// Ajustes de traccar.xml (se leen como mucho una vez por minuto).
let xmlCache = { at: 0, entries: {} };
const xmlEntries = () => {
    if (Date.now() - xmlCache.at < 60_000) return xmlCache.entries;
    let entries = {};
    try {
        if (xml.status().readable) entries = xml.readEntries();
    } catch {
        entries = {};
    }
    xmlCache = { at: Date.now(), entries };
    return entries;
};
const invalidateXml = () => {
    xmlCache = { at: 0, entries: {} };
};

// Detrás de nginx (X-Forwarded-Proto) o con HTTPS directo.
const isHttps = (req) =>
    req.secure === true || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';

const addCookie = (res, value) => {
    const prev = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', prev ? [].concat(prev, value) : value);
};

const sameSiteOf = (entries) => {
    const value = String(entries['web.sameSiteCookie'] || '').trim().toLowerCase();
    return { lax: 'Lax', strict: 'Strict', none: 'None' }[value] || null;
};

// Vuelve a enviar la MISMA cookie con el vencimiento renovado (desde ahora).
// Solo cuando Traccar usa sesiones con vencimiento (web.sessionTimeout > 0).
function renewCookie(req, res) {
    const value = sessionCookie(req);
    if (!value || !/^[\w.\-~]+$/.test(value)) return false;
    const entries = xmlEntries();
    const timeout = Number(entries['web.sessionTimeout']) || 0;
    if (timeout <= 0) return false;
    const sameSite = sameSiteOf(entries);
    const parts = [
        `JSESSIONID=${value}`,
        'Path=/',
        `Max-Age=${timeout}`,
        `Expires=${new Date(Date.now() + timeout * 1000).toUTCString()}`,
        'HttpOnly',
    ];
    if (isHttps(req) || sameSite === 'None') parts.push('Secure');
    if (sameSite) parts.push(`SameSite=${sameSite}`);
    addCookie(res, parts.join('; '));
    return true;
}

// Borra la cookie en el navegador (la de un usuario deshabilitado ya no sirve).
function clearCookie(req, res) {
    if (!sessionCookie(req)) return;
    const parts = ['JSESSIONID=', 'Path=/', 'Max-Age=0', 'Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'HttpOnly'];
    if (isHttps(req)) parts.push('Secure');
    addCookie(res, parts.join('; '));
}

// ---------- Hora del último cambio de contraseña ----------
const getEpoch = (userId) =>
    db().prepare('SELECT password_changed_at AS at FROM user_session_epochs WHERE user_id = ?').get(userId)?.at || 0;

function bumpEpoch(userId, changedBy = null) {
    const at = Date.now();
    db()
        .prepare(`
            INSERT INTO user_session_epochs (user_id, password_changed_at, changed_by, updated_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(user_id) DO UPDATE SET password_changed_at = excluded.password_changed_at,
                changed_by = excluded.changed_by, updated_at = excluded.updated_at
        `)
        .run(userId, at, changedBy);
    return at;
}

const isExpired = (user) => {
    if (!user?.expirationTime) return false;
    const time = new Date(user.expirationTime).getTime();
    return Number.isFinite(time) && time < Date.now();
};

// ---------- GET /auth/check?since=<ms> ----------
// Respuesta mínima: { ok, reason?, userId?, now }. Nada más del usuario.
async function check(req, res) {
    const auth = authOf(req);
    const key = auth.cookie || auth.authorization
        ? crypto.createHash('sha256').update(`${auth.cookie}|${auth.authorization}`).digest('hex')
        : `ip:${ipOf(req)}`;
    if (!limits.check(key)) throw new HttpError(429, 'Demasiadas consultas. Espera un momento.');
    const now = Date.now();
    if (!auth.cookie && !auth.authorization) return { ok: false, reason: 'session', now };

    const user = await traccar.getSessionUser(auth);
    if (!user) {
        clearCookie(req, res);
        return { ok: false, reason: 'session', now };
    }
    if (user.disabled) {
        clearCookie(req, res);
        return { ok: false, reason: 'disabled', userId: user.id, now };
    }
    if (isExpired(user)) {
        clearCookie(req, res);
        return { ok: false, reason: 'expired', userId: user.id, now };
    }
    const since = Number(req.query.since);
    const epoch = getEpoch(user.id);
    if (Number.isFinite(since) && since > 0 && epoch > since) {
        return { ok: false, reason: 'password', userId: user.id, now };
    }
    renewCookie(req, res);
    return { ok: true, userId: user.id, now };
}

// ---------- POST /auth/password-changed { userId } ----------
// Puede avisarlo: el mismo usuario, el administrador o el gerente de ese
// usuario (Traccar decide a quién puede ver cada uno).
async function passwordChanged(caller, auth, body) {
    const target = toId(body?.userId, 'userId');
    if (!limits.changed(`u${caller.id}`)) throw new HttpError(429, 'Demasiados avisos. Espera un momento.');
    let allowed = caller.id === target || Boolean(caller.administrator);
    if (!allowed) {
        const visible = await traccar.getVisibleUsers(auth).catch(() => []);
        allowed = Array.isArray(visible) && visible.some((it) => Number(it?.id) === target);
    }
    if (!allowed) throw new HttpError(403, 'No puedes cerrar las sesiones de ese usuario');
    const at = bumpEpoch(target, caller.id);
    return { ok: true, at };
}

// ---------- POST /auth/password-reset-done { token } ----------
// Después de cambiar la contraseña con el enlace de Traccar (sin sesión).
// Con el mismo token se identifica al usuario y luego se anula el token
// (así el enlace del correo ya no sirve otra vez).
async function passwordResetDone(req, body) {
    if (!limits.resetDone(ipOf(req))) throw new HttpError(429, 'Demasiados intentos. Espera unos minutos.');
    const token = String(body?.token || '').trim();
    if (!token || token.length > 2000) throw new HttpError(400, 'Falta el token');
    let response;
    try {
        response = await fetch(`${config.traccar.url}/api/session?token=${encodeURIComponent(token)}`, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(config.traccar.timeoutMs),
        });
    } catch (error) {
        throw new HttpError(502, `No se pudo conectar con Traccar: ${error.message}`);
    }
    if (!response.ok) throw new HttpError(400, 'El enlace no es válido o ya venció');
    const user = await response.json().catch(() => null);
    if (!user?.id) throw new HttpError(400, 'El enlace no es válido o ya venció');
    bumpEpoch(Number(user.id), Number(user.id));
    await fetch(`${config.traccar.url}/api/session/token/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }),
        signal: AbortSignal.timeout(config.traccar.timeoutMs),
    }).catch(() => null);
    return { ok: true };
}

// ---------- Ajustes (traccar.xml) ----------
function settings() {
    const file = xml.status();
    let entries = {};
    let error = null;
    if (file.readable) {
        try {
            entries = xml.readEntries();
        } catch (e) {
            error = e.message;
        }
    }
    const timeout = Number(entries['web.sessionTimeout']) || 0;
    return {
        days: timeout > 0 ? Math.max(1, Math.round(timeout / DAY)) : 0,
        timeout,
        persistSession: String(entries['web.persistSession'] || '').trim() === 'true',
        defaults: { days: DEFAULT_DAYS, persistSession: true },
        file,
        error,
    };
}

function saveSettings(body, user) {
    const days = Number(body?.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
        throw new HttpError(400, 'Los días deben ser un número entero entre 1 y 365');
    }
    const changes = {
        'web.sessionTimeout': String(days * DAY),
        'web.persistSession': body?.persistSession === false ? null : 'true',
    };
    const state = channels.saveSettings(changes, user);
    invalidateXml();
    return { ...state, sessions: settings() };
}

module.exports = { check, passwordChanged, passwordResetDone, settings, saveSettings, bumpEpoch, getEpoch };
