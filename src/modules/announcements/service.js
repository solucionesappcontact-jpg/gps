const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const channelConfig = require('../../integrations/channelConfig');
const delivery = require('../delivery/service');
const mailer = require('../templates/mailer');
const { escapeHtml } = require('../../utils/format');
const { HttpError } = require('../../utils/http');

// ===================================================================
// ANUNCIOS (Configuración → Mostrar anuncio, solo administrador)
// ===================================================================
// El administrador elige destinatarios (algunos o todos), canales y el
// mensaje. Cada canal usa los datos de contacto del usuario:
//   Centro de notificaciones → la campana de la web y la app
//   Telegram → telegramChatId · WhatsApp → teléfono · Push → app del celular
//   Correo → email del usuario (SMTP de Servidor → Canales)
// Un canal que no está configurado en el servidor se ignora.
// ===================================================================

const CHANNELS = [...delivery.ALL, 'email'];
const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;

const availableChannels = () => ({ ...channelConfig.enabledChannels(), email: mailer.status().smtpConfigured });

// Destinatarios. El administrador puede enviar a cualquiera; el gerente
// solo a los usuarios que administra (Traccar: /api/users?userId=gerente).
async function resolveUsers({ all, users }, sender) {
    const manager = sender && !sender.administrator;
    if (all) {
        const list = manager ? await traccar.getManagedUsers(sender.id) : await traccar.asService('/api/users');
        return (Array.isArray(list) ? list : []).filter((u) => u && !u.disabled && !u.temporary && !(manager && u.id === sender.id));
    }
    const ids = [...new Set((Array.isArray(users) ? users : []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
    if (manager) {
        const managed = await traccar.getManagedUsers(sender.id);
        const allowed = new Set((Array.isArray(managed) ? managed : []).map((u) => u.id));
        const outside = ids.filter((id) => !allowed.has(id));
        if (outside.length) throw new HttpError(403, 'Solo puedes enviar anuncios a tus propios usuarios');
    }
    const found = await Promise.all(ids.map((id) => traccar.getUser(id).catch(() => null)));
    return found.filter((u) => u && !u.disabled);
}

// ---------- Bitácora (reporte «Avisos enviados») ----------
const insertLog = db.prepare(`
    INSERT INTO announcement_log (created_by, created_by_name, title, message, channels, urgent, all_users, recipients, recipient_names, result, created_at)
    VALUES (@createdBy, @createdByName, @title, @message, @channels, @urgent, @allUsers, @recipients, @recipientNames, @result, @createdAt)
`);
const selectLog = db.prepare('SELECT * FROM announcement_log WHERE created_at >= @from AND created_at <= @to ORDER BY created_at DESC LIMIT 2000');

const parseJson = (text, fallback) => {
    try {
        return JSON.parse(text);
    } catch {
        return fallback;
    }
};

function log(user, query = {}) {
    const from = query.from ? new Date(query.from) : new Date(Date.now() - 30 * 86_400_000);
    const to = query.to ? new Date(query.to) : new Date();
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new HttpError(400, 'Fechas no válidas');
    return selectLog
        .all({ from: from.toISOString(), to: to.toISOString() })
        .filter((row) => user.administrator || row.created_by === user.id)
        .map((row) => ({
            id: row.id,
            createdBy: row.created_by,
            createdByName: row.created_by_name || '',
            title: row.title,
            message: row.message,
            channels: parseJson(row.channels, []),
            urgent: Boolean(row.urgent),
            allUsers: Boolean(row.all_users),
            recipients: row.recipients,
            recipientNames: parseJson(row.recipient_names, []),
            result: parseJson(row.result, {}),
            createdAt: row.created_at,
        }));
}

async function send(body, admin) {
    const title = String(body?.title || '').trim();
    const message = String(body?.message || '').trim();
    if (!title || !message) throw new HttpError(400, 'El asunto y el mensaje son obligatorios');
    if (title.length > 150 || message.length > 4000) throw new HttpError(400, 'El asunto o el mensaje son demasiado largos');

    const channels = [...new Set((Array.isArray(body?.channels) ? body.channels : []).filter((c) => CHANNELS.includes(c)))];
    if (!channels.length) throw new HttpError(400, 'Elige al menos un canal');

    const users = await resolveUsers({ all: Boolean(body?.all), users: body?.users }, admin);
    if (!users.length) throw new HttpError(400, 'Elige al menos un destinatario');

    const enabled = availableChannels();
    const result = { recipients: users.length, center: 0, telegramQueued: 0, whatsappQueued: 0, pushQueued: 0, emailsSent: 0, skipped: [] };
    channels.filter((c) => !enabled[c]).forEach((c) => result.skipped.push(c));

    const pushable = channels.filter((c) => c !== 'email');
    if (pushable.length) {
        const sent = delivery.deliver({
            users,
            channels: pushable,
            title,
            message,
            type: 'announcement',
            urgent: Boolean(body?.urgent),
            createdBy: admin.id,
            telegram: { text: `📢 <b>${escapeHtml(title)}</b>\n\n${escapeHtml(message)}` },
        });
        result.center = sent.recipients;
        result.telegramQueued = sent.telegramQueued;
        result.whatsappQueued = sent.whatsappQueued;
        result.pushQueued = sent.pushQueued;
    }

    if (channels.includes('email') && enabled.email) {
        const emails = [...new Set(users.map((u) => String(u.email || '').trim()).filter((e) => EMAIL_RE.test(e)))];
        const html = `<h2>${escapeHtml(title)}</h2><p>${escapeHtml(message).replace(/\n/g, '<br>')}</p>`;
        const outcomes = await Promise.all(emails.map((to) =>
            mailer.send({ to, subject: title, text: message, html }).then(() => true).catch(() => false)));
        result.emailsSent = outcomes.filter(Boolean).length;
    }
    insertLog.run({
        createdBy: admin.id,
        createdByName: String(admin.name || admin.email || '').slice(0, 120),
        title,
        message,
        channels: JSON.stringify(channels),
        urgent: body?.urgent ? 1 : 0,
        allUsers: body?.all ? 1 : 0,
        recipients: users.length,
        recipientNames: JSON.stringify(users.map((u) => u.name || u.email).slice(0, 200)),
        result: JSON.stringify(result),
        createdAt: new Date().toISOString(),
    });
    return result;
}

module.exports = { send, availableChannels, log };
