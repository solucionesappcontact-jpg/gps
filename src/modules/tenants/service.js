const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const { HttpError } = require('../../utils/http');

// ===================================================================
// GERENTES (cuentas de empresa)
// ===================================================================
// Un gerente es un usuario de Traccar con "límite de usuarios" distinto de
// 0. Traccar ya se encarga de que solo vea sus vehículos y sus usuarios.
// Aquí guardamos lo que Traccar no tiene:
//   - slug:   su enlace bajo el dominio principal  → https://tu-dominio/e/<slug>
//   - domain: su dominio propio (opcional)        → https://rastreo.empresa.com
// Con eso la API sabe qué marca mostrar (ver branding/routes.js).
// ===================================================================

const RESERVED = new Set([
    'api', 'platform-api', 'admin', 'login', 'register', 'settings', 'e', 'www', 'app',
    'assets', 'static', 'reports', 'replay', 'geofences', 'uploads',
]);

const { isManager } = require('../../utils/roles');

const slugify = (text) =>
    String(text || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/@.*$/, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);

const cleanSlug = (value) => {
    const slug = slugify(value);
    if (slug.length < 3) throw new HttpError(400, 'El enlace debe tener al menos 3 letras o números');
    if (RESERVED.has(slug)) throw new HttpError(400, `«${slug}» está reservado, elige otro enlace`);
    return slug;
};

// "https://Rastreo.Empresa.com:443/login" -> "rastreo.empresa.com"
const cleanDomain = (value) => {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const host = String(value)
        .trim()
        .toLowerCase()
        .replace(/^[a-z]+:\/\//, '')
        .replace(/[/?#].*$/, '')
        .replace(/:\d+$/, '')
        .replace(/\.$/, '');
    const label = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
    if (host.length > 253 || !new RegExp(`^(${label}\\.)+[a-z]{2,63}$`).test(host)) {
        throw new HttpError(400, 'Dominio no válido. Ejemplo: rastreo.empresa.com');
    }
    return host;
};

const hostOf = (req) =>
    String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0]
        .trim()
        .toLowerCase()
        .replace(/:\d+$/, '');

const toTenant = (row) =>
    row && {
        managerId: row.manager_id,
        slug: row.slug,
        domain: row.domain || null,
        linkPath: `/e/${row.slug}`,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };

const q = {
    all: db.prepare('SELECT * FROM tenants ORDER BY created_at'),
    byManager: db.prepare('SELECT * FROM tenants WHERE manager_id = ?'),
    bySlug: db.prepare('SELECT * FROM tenants WHERE slug = ?'),
    byDomain: db.prepare('SELECT * FROM tenants WHERE domain = ?'),
    insert: db.prepare('INSERT INTO tenants (manager_id, slug, domain) VALUES (?, ?, ?)'),
    update: db.prepare('UPDATE tenants SET slug = ?, domain = ?, updated_at = CURRENT_TIMESTAMP WHERE manager_id = ?'),
    remove: db.prepare('DELETE FROM tenants WHERE manager_id = ?'),
};

const list = () => q.all.all().map(toTenant);
const getByManager = (id) => toTenant(q.byManager.get(Number(id)));
const getBySlug = (slug) => toTenant(q.bySlug.get(slugify(slug)));
const getByDomain = (host) => (host ? toTenant(q.byDomain.get(host)) : null);

// ---------- ¿A qué gerente pertenece cada usuario? ----------
// Traccar no tiene esa consulta "al revés", así que se arma un mapa con el
// usuario de servicio y se guarda 1 minuto.
let membership = { map: new Map(), expires: 0, pending: null };

const invalidate = () => {
    membership = { map: new Map(), expires: 0, pending: null };
};

async function buildMembership() {
    const map = new Map();
    for (const tenant of list()) {
        try {
            const users = await traccar.getManagedUsers(tenant.managerId);
            (users || []).forEach((u) => {
                if (u.id !== tenant.managerId && !map.has(u.id)) map.set(u.id, tenant.managerId);
            });
        } catch (error) {
            console.warn(`[GERENTES] No se pudieron leer los usuarios del gerente ${tenant.managerId}: ${error.message}`);
        }
    }
    return map;
}

async function managerOf(userId) {
    if (membership.expires < Date.now()) {
        if (!membership.pending) {
            membership.pending = buildMembership()
                .then((map) => {
                    membership = { map, expires: Date.now() + 60_000, pending: null };
                })
                .catch(() => {
                    membership.pending = null;
                });
        }
        await membership.pending;
    }
    return membership.map.get(Number(userId)) || null;
}

// ---------- Crear / cambiar ----------

const uniqueSlug = (base, managerId) => {
    let slug = base.length >= 3 ? base : `${base}-gps`.replace(/^-/, '');
    if (RESERVED.has(slug)) slug = `${slug}-gps`;
    let candidate = slug;
    for (let i = 2; ; i += 1) {
        const taken = q.bySlug.get(candidate);
        if (!taken || taken.manager_id === managerId) return candidate;
        candidate = `${slug}-${i}`;
    }
};

function save(managerId, { slug, domain }, fallbackName) {
    const id = Number(managerId);
    const current = q.byManager.get(id);
    const finalSlug =
        slug !== undefined && String(slug).trim() !== ''
            ? cleanSlug(slug)
            : current?.slug || uniqueSlug(slugify(fallbackName) || `empresa-${id}`, id);
    const finalDomain = domain === undefined ? current?.domain || null : cleanDomain(domain);

    const slugOwner = q.bySlug.get(finalSlug);
    if (slugOwner && slugOwner.manager_id !== id) throw new HttpError(409, `El enlace «${finalSlug}» ya lo usa otro gerente`);
    if (finalDomain) {
        const domainOwner = q.byDomain.get(finalDomain);
        if (domainOwner && domainOwner.manager_id !== id) {
            throw new HttpError(409, `El dominio ${finalDomain} ya lo usa otro gerente`);
        }
    }

    if (current) q.update.run(finalSlug, finalDomain, id);
    else q.insert.run(id, finalSlug, finalDomain);
    invalidate();
    return getByManager(id);
}

// El administrador crea o cambia el enlace/dominio de un gerente.
async function adminSave(managerId, body) {
    const user = await traccar.getUser(Number(managerId)).catch(() => null);
    if (!user) throw new HttpError(404, 'Ese usuario no existe');
    if (!isManager(user)) {
        throw new HttpError(400, 'Ese usuario no es gerente: dale un límite de usuarios distinto de 0');
    }
    return save(user.id, body || {}, user.name || user.email);
}

// Un gerente antiguo (creado antes de esto) recibe su enlace al entrar.
function ensureFor(user) {
    return getByManager(user.id) || save(user.id, {}, user.name || user.email);
}

function remove(managerId) {
    q.remove.run(Number(managerId));
    invalidate();
}

// ¿De qué gerente es la marca que corresponde a esta petición?
//  1) Con sesión: el gerente mismo, o el gerente del usuario.
//  2) Sin sesión: por el dominio propio, o por el enlace (?t=slug).
async function resolve(req, user) {
    if (user) {
        if (user.administrator) return null;
        if (isManager(user)) return ensureFor(user);
        const managerId = await managerOf(user.id);
        if (managerId) return getByManager(managerId);
    }
    const byDomain = getByDomain(hostOf(req));
    if (byDomain) return byDomain;
    if (req.query?.t) return getBySlug(String(req.query.t));
    return null;
}

module.exports = {
    isManager,
    list,
    getByManager,
    adminSave,
    ensureFor,
    remove,
    resolve,
    managerOf,
    invalidate,
    cleanDomain,
    slugify,
};
