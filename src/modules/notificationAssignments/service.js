const traccar = require('../../integrations/traccar');
const { HttpError } = require('../../utils/http');
const { assertManages } = require('../alertAssignments/service');

// ===================================================================
// ASIGNAR ALERTAS DE TRACCAR A UN USUARIO (Usuario → Conexiones → Alertas)
// ===================================================================
// Asignar = darle al usuario SU PROPIA COPIA de la alerta (recomendada o
// personalizada, encendida o apagada). Así cada usuario decide en su copia
// los vehículos, canales, horario, webhook y si está encendida, sin tocar
// la del administrador ni la de otros usuarios.
// La copia lleva attributes.assignedFrom = 'preset:<clave>' o
// 'notification:<id>' para saber de dónde salió.
// Se crea con el usuario de servicio (puede hacerlo para cualquier
// usuario) y queda vinculada SOLO al usuario asignado.
// ===================================================================

const PAUSED_TYPE = 'vzPaused';
const KEY = /^(preset:[A-Za-z]{2,40}|notification:\d{1,12})$/;
const realType = (n) => (n?.type === PAUSED_TYPE ? n.attributes?.vzType : n?.type) || '';
const split = (v) => String(v || '').split(/[,\s]+/).filter(Boolean);

let serviceUserId = null;
async function serviceId() {
    if (!serviceUserId) serviceUserId = (await traccar.asService('/api/session'))?.id || null;
    return serviceUserId;
}

const keyOf = (n) => (n.attributes?.preset ? `preset:${n.attributes.preset}` : `notification:${n.id}`);

async function listFor(owner, auth, userId) {
    const id = await assertManages(owner, userId);
    const [theirs, mine] = await Promise.all([
        traccar.asService(`/api/notifications?userId=${id}`),
        traccar.asUser(auth, '/api/notifications'),
    ]);
    const mineIds = new Set((mine || []).map((n) => n.id));
    const assigned = [];
    (theirs || []).forEach((n) => {
        if (n.attributes?.assignedFrom) {
            assigned.push({ key: n.attributes.assignedFrom, notificationId: n.id, paused: realType(n) !== n.type, copy: true });
        } else if (mineIds.has(n.id)) {
            // asignada a la antigua (la misma alerta compartida)
            assigned.push({ key: keyOf(n), notificationId: n.id, paused: n.type === PAUSED_TYPE, copy: false });
        }
    });
    return { assigned };
}

// Copia limpia de la alerta de origen (o de una recomendada nueva).
function buildCopy(source, key, owner) {
    const attributes = { ...(source.attributes || {}) };
    ['vzOff', 'vzType', 'assignedFrom', 'assignedBy', 'geofenceIds'].forEach((k) => delete attributes[k]);
    const channels = split(source.notificators).filter((c) => c !== 'command');
    return {
        type: realType(source),
        description: String(source.description || '').slice(0, 128),
        always: true,
        calendarId: 0,
        commandId: 0,
        notificators: (channels.length ? channels : ['web']).join(','),
        attributes: { ...attributes, assignedFrom: key, assignedBy: owner.id },
    };
}

async function assign(owner, auth, userId, body = {}) {
    const id = await assertManages(owner, userId);
    const key = String(body.key || '');
    if (!KEY.test(key)) throw new HttpError(400, 'Alerta no válida');
    const { assigned } = await listFor(owner, auth, id);
    if (assigned.some((a) => a.key === key)) throw new HttpError(409, 'Ese usuario ya tiene esta alerta');

    const mine = (await traccar.asUser(auth, '/api/notifications')) || [];
    let source = mine.find((n) => !n.attributes?.assignedFrom && keyOf(n) === key);
    if (!source) {
        if (!key.startsWith('preset:')) throw new HttpError(404, 'Esa alerta ya no existe en tu cuenta');
        // Recomendada que nunca encendiste: se copia con lo básico.
        const template = body.template || {};
        const type = String(template.type || '').slice(0, 64);
        if (!/^[A-Za-z]{2,64}$/.test(type)) throw new HttpError(400, 'Falta el tipo de la alerta');
        source = {
            type,
            description: String(template.description || '').slice(0, 128),
            notificators: 'web',
            attributes: {
                preset: key.slice(7),
                ...(template.alarms ? { alarms: String(template.alarms).slice(0, 200) } : {}),
            },
        };
    }

    const created = await traccar.asService('/api/notifications', { method: 'POST', json: buildCopy(source, key, owner) });
    await traccar.asService('/api/permissions', { method: 'POST', json: { userId: id, notificationId: created.id } });
    const svc = await serviceId();
    if (svc && svc !== id) {
        await traccar
            .asService('/api/permissions', { method: 'DELETE', json: { userId: svc, notificationId: created.id } })
            .catch(() => {});
    }
    return { key, notificationId: created.id, copy: true, paused: false };
}

async function unassign(owner, auth, userId, notificationId) {
    const id = await assertManages(owner, userId);
    const nid = Number(notificationId);
    const theirs = (await traccar.asService(`/api/notifications?userId=${id}`)) || [];
    const target = theirs.find((n) => n.id === nid);
    if (!target) throw new HttpError(404, 'Ese usuario no tiene esa alerta');
    if (target.attributes?.assignedFrom) {
        await traccar.asService(`/api/notifications/${nid}`, { method: 'DELETE' });
    } else {
        const mine = (await traccar.asUser(auth, '/api/notifications')) || [];
        if (!mine.some((n) => n.id === nid)) throw new HttpError(403, 'Esa alerta es del usuario, no tuya');
        await traccar.asService('/api/permissions', { method: 'DELETE', json: { userId: id, notificationId: nid } });
    }
    return { ok: true };
}

module.exports = { listFor, assign, unassign, buildCopy };
