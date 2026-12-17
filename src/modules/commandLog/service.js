const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');

// ===================================================================
// REGISTRO DE COMANDOS ENVIADOS
// ===================================================================
// La web avisa aquí cada vez que una persona manda un comando (tarjeta de
// controles, comando personalizado, guardado, desde Configuración o
// desde el video). Se guarda quién, a qué vehículo, qué comando, desde qué
// aparato (computadora o celular), con qué IP y a qué hora.
// Reporte «Comandos enviados»:
//   · administrador: todos; puede filtrar por usuario.
//   · gerente: él y sus usuarios.
//   · cliente final: él y sus subusuarios.
//   · usuario normal: solo lo suyo.
// ===================================================================

const SOURCES = new Set(['control', 'custom', 'saved', 'settings', 'video', 'assistant', 'other']);
const CLIENTS = new Set(['web', 'mobile-web', 'app']);

const insert = db.prepare(`
    INSERT INTO command_log (user_id, user_name, device_id, device_name, type, description, source, client, ip, user_agent, created_at)
    VALUES (@userId, @userName, @deviceId, @deviceName, @type, @description, @source, @client, @ip, @userAgent, @createdAt)
`);
const select = db.prepare(`
    SELECT * FROM command_log
    WHERE created_at >= @from AND created_at <= @to
    ORDER BY created_at DESC
    LIMIT 5000
`);

const view = (row) => ({
    id: row.id,
    userId: row.user_id,
    userName: row.user_name || '',
    deviceId: row.device_id,
    deviceName: row.device_name || '',
    type: row.type,
    description: row.description || '',
    source: row.source,
    client: row.client,
    ip: row.ip || '',
    userAgent: row.user_agent || '',
    createdAt: row.created_at,
});

async function record(user, auth, body, { ip, userAgent }) {
    const deviceId = toId(body?.deviceId);
    const type = String(body?.type || '').trim().slice(0, 80);
    if (!type) throw new HttpError(400, 'Falta el tipo de comando');
    const device = await traccar.getDeviceForUser(auth, deviceId);
    if (!device) throw new HttpError(404, 'No tienes acceso a ese vehículo');
    const row = {
        userId: user.id,
        userName: String(user.name || user.email || '').slice(0, 120),
        deviceId,
        deviceName: String(device.name || device.uniqueId || '').slice(0, 120),
        type,
        description: String(body?.description || '').slice(0, 300),
        source: SOURCES.has(body?.source) ? body.source : 'other',
        client: CLIENTS.has(body?.client) ? body.client : 'web',
        ip: String(ip || '').slice(0, 64),
        userAgent: String(userAgent || '').slice(0, 300),
        createdAt: new Date().toISOString(),
    };
    const info = insert.run(row);
    return { id: info.lastInsertRowid, ...row };
}

// Usuarios cuyos comandos puede ver quien pregunta (null = todos).
async function allowedUsers(user, auth) {
    if (user.administrator) return null;
    const ids = new Set([user.id]);
    try {
        const visible = await traccar.getVisibleUsers(auth);
        (Array.isArray(visible) ? visible : []).forEach((u) => ids.add(u.id));
    } catch {
        // un usuario normal no puede listar usuarios: solo él
    }
    return ids;
}

// Lista de usuarios para el filtro del reporte.
async function users(user, auth) {
    if (user.administrator) {
        const all = await traccar.asService('/api/users?excludeAttributes=true');
        return (Array.isArray(all) ? all : []).map((u) => ({ id: u.id, name: u.name || u.email }));
    }
    const out = new Map([[user.id, { id: user.id, name: user.name || user.email }]]);
    try {
        const visible = await traccar.getVisibleUsers(auth);
        (Array.isArray(visible) ? visible : []).forEach((u) => out.set(u.id, { id: u.id, name: u.name || u.email }));
    } catch {
        // solo él
    }
    return [...out.values()];
}

async function list(user, auth, query = {}) {
    const from = query.from ? new Date(query.from) : new Date(Date.now() - 7 * 86_400_000);
    const to = query.to ? new Date(query.to) : new Date();
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new HttpError(400, 'Fechas no válidas');
    const allowed = await allowedUsers(user, auth);
    const wanted = query.userId ? toId(query.userId) : null;
    if (wanted && allowed && !allowed.has(wanted)) throw new HttpError(403, 'No puedes ver los comandos de ese usuario');
    const deviceId = query.deviceId ? toId(query.deviceId) : null;
    return select
        .all({ from: from.toISOString(), to: to.toISOString() })
        .filter((row) => (!allowed || allowed.has(row.user_id)) && (!wanted || row.user_id === wanted) && (!deviceId || row.device_id === deviceId))
        .map(view);
}

module.exports = { record, list, users, SOURCES };
