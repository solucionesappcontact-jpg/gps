const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const { HttpError } = require('../../utils/http');

// ===================================================================
// ALERTAS ASIGNADAS (rutas y conducción)
// ===================================================================
// El administrador o el gerente configura la alerta en SU cuenta (canales,
// horario, rutas...) y se la asigna a sus usuarios en Usuario → Conexiones.
// El usuario asignado recibe esa alerta para SUS vehículos, en sus
// contactos (Telegram, WhatsApp, push, web). Los usuarios normales ya no
// ven la lista de alertas recomendadas: solo las asignadas y las suyas.
// ===================================================================

const KINDS = {
    route: ['routeStart', 'routeEnd', 'routeDeviation'],
    eco: ['harshAcceleration', 'harshBraking', 'harshCornering', 'ecoSpeeding'],
    eye: ['eyeRange', 'eyeDoor', 'eyeMovement', 'eyeBattery', 'eyeOffline'],
};
const TABLE = { route: 'route_alerts', eco: 'eco_alerts', eye: 'eye_alerts' };

const isAdmin = (user) => Boolean(user?.administrator);
const { isManager } = require('../../utils/roles');
const canAssign = (user) => isAdmin(user) || isManager(user);

let statements = null;
const st = () => {
    if (!statements) {
        statements = {
            all: db.prepare('SELECT owner_id, kind, type, user_id FROM alert_assignments'),
            ofUserByOwner: db.prepare('SELECT kind, type FROM alert_assignments WHERE owner_id = ? AND user_id = ?'),
            ofUser: db.prepare('SELECT owner_id, kind, type FROM alert_assignments WHERE user_id = ?'),
            clear: db.prepare('DELETE FROM alert_assignments WHERE owner_id = ? AND user_id = ?'),
            add: db.prepare('INSERT OR IGNORE INTO alert_assignments (owner_id, kind, type, user_id) VALUES (?, ?, ?, ?)'),
            ownRoute: db.prepare('SELECT type, enabled, channels FROM route_alerts WHERE user_id = ?'),
            ownEco: db.prepare('SELECT type, enabled, channels FROM eco_alerts WHERE user_id = ?'),
            ownEye: db.prepare('SELECT type, enabled, channels FROM eye_alerts WHERE user_id = ?'),
        };
    }
    return statements;
};

const parse = (text, fallback) => {
    try {
        return text ? JSON.parse(text) : fallback;
    } catch {
        return fallback;
    }
};

// Cambia cada vez que se guarda una asignación: los evaluadores vuelven a leer.
let version = 0;
const getVersion = () => version;

// Alertas encendidas del dueño que puede asignar.
function available(owner) {
    if (!canAssign(owner)) throw new HttpError(403, 'Solo el administrador o un gerente asignan alertas');
    const rows = [
        ...st().ownRoute.all(owner.id).map((row) => ({ kind: 'route', ...row })),
        ...st().ownEco.all(owner.id).map((row) => ({ kind: 'eco', ...row })),
        ...st().ownEye.all(owner.id).map((row) => ({ kind: 'eye', ...row })),
    ];
    return rows
        .filter((row) => row.enabled && KINDS[row.kind]?.includes(row.type))
        .map((row) => ({ kind: row.kind, type: row.type, channels: parse(row.channels, ['web']) }));
}

// ¿El dueño administra a este usuario? (admin: a todos; gerente: a los suyos)
async function assertManages(owner, userId) {
    if (!canAssign(owner)) throw new HttpError(403, 'Solo el administrador o un gerente asignan alertas');
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Usuario no válido');
    if (id === owner.id) throw new HttpError(400, 'Las alertas propias no se asignan a uno mismo');
    if (isAdmin(owner)) return id;
    const managed = (await traccar.getManagedUsers(owner.id).catch(() => [])) || [];
    if (!managed.some((u) => u.id === id)) throw new HttpError(403, 'Ese usuario no es tuyo');
    return id;
}

async function listFor(owner, userId) {
    const id = await assertManages(owner, userId);
    return { assigned: st().ofUserByOwner.all(owner.id, id), available: available(owner) };
}

async function saveFor(owner, userId, items) {
    const id = await assertManages(owner, userId);
    const own = available(owner);
    const wanted = (Array.isArray(items) ? items : [])
        .map((it) => ({ kind: String(it?.kind || ''), type: String(it?.type || '') }))
        .filter((it) => own.some((o) => o.kind === it.kind && o.type === it.type));
    db.transaction(() => {
        st().clear.run(owner.id, id);
        wanted.forEach((it) => st().add.run(owner.id, it.kind, it.type, id));
    })();
    version += 1;
    return listFor(owner, id);
}

// Lo que el usuario ve en Alertas → «Asignadas por tu administrador».
function mine(user) {
    return st()
        .ofUser.all(user.id)
        .filter((row) => KINDS[row.kind]?.includes(row.type))
        .map((row) => {
            const source = db
                .prepare(`SELECT enabled, channels FROM ${TABLE[row.kind]} WHERE user_id = ? AND type = ?`)
                .get(row.owner_id, row.type);
            return {
                kind: row.kind,
                type: row.type,
                ownerId: row.owner_id,
                active: Boolean(source?.enabled),
                channels: parse(source?.channels, ['web']),
            };
        });
}

// Copias "virtuales" de las alertas del dueño para cada usuario asignado.
// ownRows: alertas encendidas [{ userId, type, ... }] de un tipo (route|eco).
// No envían el comando (lo envía la alerta del dueño) para no repetirlo.
function expand(kind, ownRows) {
    const byOwner = new Map();
    ownRows.forEach((row) => byOwner.set(`${row.userId}:${row.type}`, row));
    const ownKeys = new Set(ownRows.map((row) => `${row.userId}:${row.type}`));
    const extra = [];
    st()
        .all.all()
        .filter((a) => a.kind === kind)
        .forEach((a) => {
            const source = byOwner.get(`${a.owner_id}:${a.type}`);
            // Si el usuario ya tiene su propia alerta de ese tipo, no se duplica.
            if (!source || ownKeys.has(`${a.user_id}:${a.type}`)) return;
            extra.push({ ...source, userId: a.user_id, assignedBy: a.owner_id, command: null });
        });
    return [...ownRows, ...extra];
}

module.exports = { KINDS, canAssign, assertManages, available, listFor, saveFor, mine, expand, getVersion };
