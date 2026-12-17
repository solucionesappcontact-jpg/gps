const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');
const userPhotos = require('../userPhotos/service');
const access = require('../access/service');
const assistantSettings = require('../assistant/settings');
const bot = require('../assistant/bot');
const roles = require('../../utils/roles');

// ===================================================================
// MENSAJES ENTRE USUARIOS (chat interno)
// Quién puede escribir a quién (según los permisos de Traccar):
//   Administrador -> a cualquier usuario
//   Gerente       -> a sus usuarios y a los administradores
//   Usuario       -> a los administradores y a sus gerentes
// Además siempre se puede responder a quien ya te escribió.
// El «Asistente» (bot, id 0) es el primer contacto de todos. Los usuarios
// normales solo lo ven a él (y a quien ya les escribió): para llegar a una
// persona pasan por el bot, que los conecta con su gerente o un administrador.
// Los mensajes se guardan aquí (SQLite); Traccar no se modifica.
// ===================================================================

const { BOT_ID } = bot;

const MAX_BODY = 2000;
const DIRECTORY_TTL = 60 * 1000;

// Tipo de usuario con la misma regla que el resto de la plataforma:
//   admin · manager (gerente) · user (operador) · client (usuario final)
const roleOf = (user) => {
    if (roles.isAdmin(user)) return 'admin';
    if (roles.isManager(user)) return 'manager';
    if (roles.isEndClient(user)) return 'client';
    return 'user';
};
// Quien puede crear usuarios (gerente u operador con límite ≠ 0) tiene «subcuentas».
const hasSubaccounts = (user) => Boolean(user) && !user.administrator && Number(user.userLimit || 0) !== 0;

// Solo cuentas de personas: sin deshabilitadas, temporales ni sin nombre/correo
// (cuentas técnicas o compartidas que no son un usuario real).
const isPerson = (user) => Boolean(user)
    && !user.disabled
    && !user.temporary
    && Boolean(String(user.name || '').trim() || String(user.email || '').trim());

// Vista previa de un mensaje (sin las ** de negrita del asistente).
const preview = (text) => String(text || '').replace(/\*\*/g, '');

const publicUser = (user, photos) => ({
    id: user.id,
    name: user.name || user.email || `Usuario ${user.id}`,
    email: user.email || '',
    role: roleOf(user),
    photo: photos ? photos.get(user.id) || null : userPhotos.photoOf(user.id),
});

// Directorio de usuarios y gerentes (con caché corta).
let directory = { at: 0, users: new Map(), managed: new Map() };
let loading = null;

async function loadDirectory() {
    if (Date.now() - directory.at < DIRECTORY_TTL) return directory;
    if (loading) return loading;
    loading = (async () => {
        const list = await traccar.asService('/api/users?excludeAttributes=true');
        const users = new Map();
        (Array.isArray(list) ? list : []).filter(isPerson).forEach((u) => users.set(u.id, u));
        const managed = new Map();
        const managers = [...users.values()].filter(hasSubaccounts);
        await Promise.all(managers.map(async (manager) => {
            try {
                const items = await traccar.getManagedUsers(manager.id);
                managed.set(manager.id, new Set((items || []).map((u) => u.id).filter((id) => id !== manager.id)));
            } catch {
                managed.set(manager.id, new Set());
            }
        }));
        directory = { at: Date.now(), users, managed };
        return directory;
    })();
    try {
        return await loading;
    } finally {
        loading = null;
    }
}

const partnersFromHistory = db.prepare(`
    SELECT DISTINCT CASE WHEN from_user = @me THEN to_user ELSE from_user END AS other
    FROM messages WHERE from_user = @me OR to_user = @me
`);

// Conversaciones abiertas con una persona: las que abrió el asistente (derivación)
// o que la otra persona empezó, con algún mensaje en los últimos OPEN_DAYS días.
const OPEN_DAYS = 7;
const openConversations = db.prepare(`
    SELECT CASE WHEN from_user = @me THEN to_user ELSE from_user END AS other
    FROM messages
    WHERE (from_user = @me OR to_user = @me) AND from_user <> @bot AND to_user <> @bot
    GROUP BY other
    HAVING MAX(CASE WHEN from_user <> @me OR meta LIKE '%"handoff":true%' THEN 1 ELSE 0 END) = 1
       AND MAX(created_at) >= datetime('now', '-${OPEN_DAYS} days')
`);

// Con quién puede chatear cada uno:
//   administrador → todas las personas.
//   gerente       → administradores, su gente y los gerentes que lo administran.
//   operador      → el asistente y sus subcuentas.
//   usuario final → solo el asistente.
// Operador y usuario ven además a la persona con la que el asistente los
// conectó (o que les escribió) mientras esa conversación siga abierta.
// Sin asistente (apagado o módulo quitado) vuelven a ver a sus superiores.
async function allowedIds(me) {
    const dir = await loadDirectory();
    const ids = new Set();
    const role = roleOf(me);
    const withBot = await botAvailable(me);
    const mine = dir.managed.get(me.id) || new Set();
    if (role === 'admin') {
        dir.users.forEach((_, id) => ids.add(id));
    } else if (role === 'manager' || !withBot) {
        dir.users.forEach((u, id) => { if (roleOf(u) === 'admin') ids.add(id); });
        mine.forEach((id) => ids.add(id));
        // gerentes (u operadores) que administran a este usuario
        dir.managed.forEach((set, managerId) => { if (set.has(me.id)) ids.add(managerId); });
        partnersFromHistory.all({ me: me.id }).forEach((row) => { if (dir.users.has(row.other)) ids.add(row.other); });
    } else {
        if (role === 'user') mine.forEach((id) => ids.add(id));
        openConversations.all({ me: me.id, bot: BOT_ID }).forEach((row) => { if (dir.users.has(row.other)) ids.add(row.other); });
    }
    ids.delete(me.id);
    return { ids, dir };
}

const lastWith = db.prepare(`
    SELECT id, from_user, to_user, body, created_at FROM messages
    WHERE (from_user = @me AND to_user = @other) OR (from_user = @other AND to_user = @me)
    ORDER BY id DESC LIMIT 1
`);
const unreadFrom = db.prepare(`
    SELECT from_user AS other, COUNT(*) AS n FROM messages
    WHERE to_user = ? AND read_at IS NULL GROUP BY from_user
`);

// ---------- El asistente ----------
async function botAvailable(me) {
    if (!assistantSettings.get().enabled) return false;
    const disabled = await access.disabledFor(me).catch(() => ({}));
    return !disabled.assistant;
}

const botContact = (me, unread = 0) => {
    const s = assistantSettings.get();
    const last = lastWith.get({ me: me.id, other: BOT_ID });
    return {
        id: BOT_ID,
        name: s.name,
        email: '',
        role: 'bot',
        photo: null,
        unread,
        last: last ? { body: preview(last.body), createdAt: last.created_at, mine: last.from_user === me.id } : null,
    };
};

async function contacts(me) {
    const { ids, dir } = await allowedIds(me);
    const unread = new Map(unreadFrom.all(me.id).map((row) => [row.other, row.n]));
    const photos = userPhotos.photoMap();
    const withBot = await botAvailable(me);
    const list = [...ids].map((id) => {
        const user = dir.users.get(id);
        if (!user) return null;
        const last = lastWith.get({ me: me.id, other: id });
        return {
            ...publicUser(user, photos),
            unread: unread.get(id) || 0,
            last: last ? { body: preview(last.body), createdAt: last.created_at, mine: last.from_user === me.id } : null,
        };
    }).filter(Boolean);
    list.sort((a, b) => {
        if (a.last && b.last) return a.last.createdAt < b.last.createdAt ? 1 : -1;
        if (a.last) return -1;
        if (b.last) return 1;
        const order = { admin: 0, manager: 1, user: 2, client: 3 };
        return order[a.role] - order[b.role] || a.name.localeCompare(b.name, 'es');
    });
    return withBot ? [botContact(me, unread.get(BOT_ID) || 0), ...list] : list;
}

const threadRows = db.prepare(`
    SELECT id, from_user, to_user, body, meta, created_at, read_at FROM messages
    WHERE ((from_user = @me AND to_user = @other) OR (from_user = @other AND to_user = @me)) AND id > @after
    ORDER BY id DESC LIMIT @limit
`);
const markRead = db.prepare(`
    UPDATE messages SET read_at = CURRENT_TIMESTAMP
    WHERE to_user = ? AND from_user = ? AND read_at IS NULL
`);

const parseMeta = (text) => {
    try {
        return text ? JSON.parse(text) : null;
    } catch {
        return null;
    }
};

const toMessage = (row, me) => ({
    id: row.id,
    from: row.from_user,
    to: row.to_user,
    body: row.body,
    meta: parseMeta(row.meta),
    createdAt: row.created_at,
    readAt: row.read_at,
    mine: row.from_user === me,
});

const insertWithMeta = db.prepare('INSERT INTO messages (from_user, to_user, body, meta) VALUES (?, ?, ?, ?)');

// Guarda las respuestas del bot y las devuelve como mensajes.
const storeReplies = (me, replies) => replies.map((r) => {
    const info = insertWithMeta.run(BOT_ID, me.id, r.body, r.meta ? JSON.stringify(r.meta) : null);
    return toMessage(byId.get(info.lastInsertRowid), me.id);
});

async function assistantThread(me, auth, after) {
    if (!(await botAvailable(me))) throw new HttpError(403, 'El asistente no está disponible para tu usuario');
    let rows = threadRows.all({ me: me.id, other: BOT_ID, after: Number(after) || 0, limit: 300 }).reverse();
    if (!rows.length && !(Number(after) > 0)) {
        // Primera vez: el bot saluda con el menú.
        const devices = await traccar.asUser(auth, '/api/devices').catch(() => []);
        storeReplies(me, [bot.welcome(assistantSettings.get(), me, Array.isArray(devices) ? devices : [])]);
        rows = threadRows.all({ me: me.id, other: BOT_ID, after: 0, limit: 300 }).reverse();
    }
    markRead.run(me.id, BOT_ID);
    return { contact: botContact(me), messages: rows.map((row) => toMessage(row, me.id)) };
}

async function assistantSend(me, auth, body, option, notify) {
    if (!(await botAvailable(me))) throw new HttpError(403, 'El asistente no está disponible para tu usuario');
    const text = String(body || '').replace(/\r\n/g, '\n').trim().slice(0, MAX_BODY);
    if (!text && !option) throw new HttpError(400, 'Escribe un mensaje');
    const info = insertWithMeta.run(me.id, BOT_ID, text || String(option), option ? JSON.stringify({ option }) : null);
    const message = toMessage(byId.get(info.lastInsertRowid), me.id);
    const history = threadRows.all({ me: me.id, other: BOT_ID, after: 0, limit: 10 }).reverse().map((row) => toMessage(row, me.id));
    let devicesPromise = null;
    const ctx = {
        user: me,
        auth,
        settings: assistantSettings.get(),
        history,
        devices: () => {
            if (!devicesPromise) devicesPromise = traccar.asUser(auth, '/api/devices').then((l) => (Array.isArray(l) ? l : []).filter((d) => !d.disabled)).catch(() => []);
            return devicesPromise;
        },
        directory: async () => (await loadDirectory()).users,
        // Mensaje más tarde (p. ej. «¿volvió a reportar?»): se guarda y la web lo ve al consultar.
        later: (ms, fn) => {
            setTimeout(() => {
                Promise.resolve()
                    .then(fn)
                    .then((replies) => { if (Array.isArray(replies) && replies.length) storeReplies(me, replies); })
                    .catch((error) => console.error('[ASISTENTE] Aviso posterior:', error.message));
            }, ms).unref();
        },
        // Conectar con una persona: el usuario «le escribe» y se le avisa.
        handoff: (targetId, note) => {
            insertWithMeta.run(me.id, targetId, note, JSON.stringify({ handoff: true }));
            if (notify) notify(targetId, me, note);
        },
    };
    let replies;
    try {
        replies = await bot.handle(ctx, { text, option: option ? String(option).slice(0, 80) : null });
    } catch (error) {
        console.error('[ASISTENTE] Error en el bot:', error.message);
        replies = [{ body: 'Ups, algo falló de mi lado 😓. Intenta de nuevo o habla con una persona.', meta: { options: [{ id: 'menu', label: '↩️ Menú' }, { id: 'human', label: '🧑‍💼 Hablar con una persona' }] } }];
    }
    return { message, replies: storeReplies(me, replies), typingMs: bot.typingMs(replies) };
}

async function thread(me, otherId, after = 0, auth = null) {
    if (String(otherId) === String(BOT_ID)) return assistantThread(me, auth, after);
    const other = toId(otherId, 'usuario');
    const { ids, dir } = await allowedIds(me);
    if (!ids.has(other)) throw new HttpError(403, 'No puedes escribir a este usuario');
    const rows = threadRows.all({ me: me.id, other, after: Number(after) || 0, limit: 300 }).reverse();
    markRead.run(me.id, other);
    return { contact: publicUser(dir.users.get(other)), messages: rows.map((row) => toMessage(row, me.id)) };
}

const insert = db.prepare('INSERT INTO messages (from_user, to_user, body) VALUES (?, ?, ?)');
const byId = db.prepare('SELECT * FROM messages WHERE id = ?');

async function send(me, otherId, body, notify, { option = null, auth = null } = {}) {
    if (String(otherId) === String(BOT_ID)) return assistantSend(me, auth, body, option, notify);
    const other = toId(otherId, 'usuario');
    const text = String(body || '').replace(/\r\n/g, '\n').trim();
    if (!text) throw new HttpError(400, 'Escribe un mensaje');
    if (text.length > MAX_BODY) throw new HttpError(400, `El mensaje es muy largo (máximo ${MAX_BODY} caracteres)`);
    const { ids } = await allowedIds(me);
    if (!ids.has(other)) throw new HttpError(403, 'No puedes escribir a este usuario');
    const info = insert.run(me.id, other, text);
    const message = toMessage(byId.get(info.lastInsertRowid), me.id);
    if (notify) notify(other, me, text);
    return message;
}

const unreadTotal = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE to_user = ? AND read_at IS NULL');
const unreadLatest = db.prepare(`
    SELECT id, from_user, body, created_at FROM messages
    WHERE to_user = ? AND read_at IS NULL ORDER BY id DESC LIMIT 20
`);

async function unread(me) {
    const rows = unreadLatest.all(me.id);
    let names = new Map();
    if (rows.length) {
        const dir = await loadDirectory();
        names = new Map(rows.map((row) => [row.from_user, dir.users.get(row.from_user)]));
    }
    return {
        count: unreadTotal.get(me.id).n,
        latest: rows.map((row) => ({
            id: row.id,
            from: row.from_user,
            fromName: row.from_user === BOT_ID ? assistantSettings.get().name : names.get(row.from_user)?.name || `Usuario ${row.from_user}`,
            fromRole: row.from_user === BOT_ID ? 'bot' : roleOf(names.get(row.from_user)),
            fromPhoto: userPhotos.photoOf(row.from_user),
            body: preview(row.body),
            createdAt: row.created_at,
        })),
    };
}

// Solo para pruebas
const resetDirectory = () => { directory = { at: 0, users: new Map(), managed: new Map() }; };

module.exports = { contacts, thread, send, unread, roleOf, isPerson, resetDirectory, BOT_ID };
