const crypto = require('crypto');
const roles = require('../utils/roles');
const config = require('../config/env');
const traccar = require('../integrations/traccar');
const { HttpError } = require('../utils/http');

// La API NO tiene usuarios propios: usa la misma sesión de Traccar.
// El navegador envía la cookie de Traccar (mismo dominio) y aquí le
// preguntamos a Traccar quién es ese usuario. El resultado se guarda unos
// segundos para no consultar a Traccar en cada petición.

const cache = new Map();

const cacheKey = (auth) =>
    crypto.createHash('sha256').update(`${auth.cookie || ''}|${auth.authorization || ''}`).digest('hex');

setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of cache) {
        if (entry.expires < now) cache.delete(key);
    }
}, 60_000).unref();

const readAuth = (req) => {
    // Preferimos reenviar a Traccar solo su cookie de sesión (JSESSIONID).
    const all = req.headers.cookie || '';
    const session = all
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part.startsWith('JSESSIONID='))
        .join('; ');
    const cookie = session || all;
    return {
        cookie,
        authorization: req.headers.authorization || '',
    };
};

// Usuario de la sesión, o null si no hay sesión válida (sin lanzar error).
async function sessionUser(req) {
    const auth = readAuth(req);
    if (!auth.cookie && !auth.authorization) return null;
    const key = cacheKey(auth);
    const cached = cache.get(key);
    let user = cached && cached.expires > Date.now() ? cached.user : undefined;
    if (user === undefined) {
        user = await traccar.getSessionUser(auth);
        cache.set(key, { user, expires: Date.now() + config.sessionCacheSeconds * 1000 });
    }
    req.traccarAuth = auth;
    return user && !user.disabled ? user : null;
}

async function requireSession(req, res, next) {
    const auth = readAuth(req);
    if (!auth.cookie && !auth.authorization) {
        throw new HttpError(401, 'Debes iniciar sesión');
    }

    const key = cacheKey(auth);
    const cached = cache.get(key);
    let user = cached && cached.expires > Date.now() ? cached.user : undefined;

    if (user === undefined) {
        user = await traccar.getSessionUser(auth);
        cache.set(key, { user, expires: Date.now() + config.sessionCacheSeconds * 1000 });
    }

    if (!user) {
        throw new HttpError(401, 'Sesión no válida o expirada');
    }
    if (user.disabled) {
        throw new HttpError(403, 'Usuario deshabilitado');
    }

    req.user = user;
    req.traccarAuth = auth;
    next();
}

function requireAdmin(req, res, next) {
    if (!req.user?.administrator) {
        throw new HttpError(403, 'Solo el administrador puede hacer esto');
    }
    next();
}

// Administrador o gerente (usuario con límite de usuarios distinto de 0).
function requireManager(req, res, next) {
    const u = req.user;
    if (!roles.isAdmin(u) && !roles.isManager(u)) {
        throw new HttpError(403, 'Solo el administrador o un gerente puede hacer esto');
    }
    next();
}

// Para las rutas que llama Traccar (reenvío de posiciones/eventos).
function requireForwardSecret(req, res, next) {
    const expected = config.forwardSecret;
    if (!expected) {
        throw new HttpError(503, 'FORWARD_SECRET no está configurado en .env');
    }
    const received = String(req.query.secret || req.headers['x-forward-secret'] || '');
    const a = Buffer.from(received);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new HttpError(401, 'Clave de reenvío incorrecta');
    }
    next();
}

module.exports = { requireSession, requireAdmin, requireManager, requireForwardSecret, sessionUser };
