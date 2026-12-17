const db = require('../../database/database');
const traccar = require('../../integrations/traccar');

// ===================================================================
// ÚLTIMO ACCESO
// ===================================================================
// Traccar no guarda cuándo entró cada usuario por última vez. La app
// (web o móvil) avisa aquí al abrirse, al volver a la ventana y cada pocos
// minutos mientras está abierta. Solo se guarda la fecha más reciente.
// ===================================================================

const CLIENTS = new Set(['web', 'mobile-web', 'app']);

const upsert = db.prepare(`
    INSERT INTO user_activity (user_id, last_seen_at, client, user_agent, ip)
    VALUES (@userId, @now, @client, @userAgent, @ip)
    ON CONFLICT(user_id) DO UPDATE SET
        last_seen_at = excluded.last_seen_at,
        client = excluded.client,
        user_agent = excluded.user_agent,
        ip = excluded.ip
`);

const selectAll = db.prepare('SELECT user_id, last_seen_at, client FROM user_activity');

function ping(user, { client, userAgent, ip }) {
    const row = {
        userId: user.id,
        now: new Date().toISOString(),
        client: CLIENTS.has(client) ? client : 'web',
        userAgent: String(userAgent || '').slice(0, 300),
        ip: String(ip || '').slice(0, 64),
    };
    upsert.run(row);
    return { lastSeenAt: row.now, client: row.client };
}

// { "<userId>": { lastSeenAt, client } } solo de los usuarios que el que
// pregunta puede ver: el administrador ve todos; un gerente, los suyos.
async function list(user, auth) {
    let allowed = null;
    if (!user.administrator) {
        const visible = await traccar.getVisibleUsers(auth);
        allowed = new Set((visible || []).map((u) => u.id));
        allowed.add(user.id);
    }
    const result = {};
    for (const row of selectAll.all()) {
        if (allowed && !allowed.has(row.user_id)) continue;
        result[row.user_id] = { lastSeenAt: row.last_seen_at, client: row.client };
    }
    return result;
}

module.exports = { ping, list };
