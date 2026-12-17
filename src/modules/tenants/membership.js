const traccar = require('../../integrations/traccar');

// ===================================================================
// ¿DE QUÉ GERENTE ES CADA USUARIO?
// ===================================================================
// Para enviar con los canales y plantillas propios del gerente hay que
// saber a quién pertenece cada destinatario. Se arma un mapa
// usuario → gerente con los usuarios que administra cada gerente en
// Traccar, y se refresca solo cada pocos minutos (en segundo plano, así
// el envío de alertas nunca espera).
//   managerOf(userId) → id del gerente, el propio id si es gerente, o null
//   (usuarios del administrador y el administrador: canales generales).
// ===================================================================

const TTL_MS = 5 * 60_000;
const { isManager } = require('../../utils/roles');

let map = new Map();
let loadedAt = 0;
let loading = null;

async function refresh() {
    if (loading) return loading;
    loading = (async () => {
        try {
            const users = (await traccar.asService('/api/users')) || [];
            const next = new Map();
            const managers = users.filter(isManager);
            managers.forEach((m) => next.set(m.id, m.id));
            for (const manager of managers) {
                // eslint-disable-next-line no-await-in-loop
                const managed = (await traccar.getManagedUsers(manager.id).catch(() => [])) || [];
                managed.forEach((u) => {
                    if (u.id !== manager.id && !next.has(u.id)) next.set(u.id, manager.id);
                });
            }
            map = next;
            loadedAt = Date.now();
        } catch (error) {
            console.warn('[GERENTES] No se pudo leer qué usuarios tiene cada gerente:', error.message);
            loadedAt = Date.now() - TTL_MS + 30_000; // reintenta en 30 s
        } finally {
            loading = null;
        }
        return map;
    })();
    return loading;
}

// Sin esperar: usa lo que ya se sabe y, si está viejo, refresca de fondo.
function managerOf(userId) {
    if (Date.now() - loadedAt > TTL_MS) refresh();
    const id = Number(userId);
    return map.get(id) ?? null;
}

// Igual, pero espera a tener el mapa (para pantallas y pruebas).
async function managerOfAsync(userId) {
    if (Date.now() - loadedAt > TTL_MS) await refresh();
    return map.get(Number(userId)) ?? null;
}

// Para guardar un usuario nuevo de un gerente sin esperar al refresco.
const remember = (userId, managerId) => {
    if (userId && managerId) map.set(Number(userId), Number(managerId));
};

module.exports = { managerOf, managerOfAsync, refresh, remember, isManager };
