const repository = require('./repository');
const outbox = require('../../outbox/outbox');
const { HttpError } = require('../../utils/http');
const { escapeHtml, parseChatIds } = require('../../utils/format');

const cleanUserIds = (users) => {
    if (!Array.isArray(users)) return [];
    return [...new Set(users.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
};

// Uso interno (SOS, Parqueo Seguro, Rutas) y para los anuncios del administrador.
// Guarda en el Centro de Notificaciones (web) y encola los demás canales:
//   telegram: { chatIds, text, button }   (HTML)
//   whatsapp: { phones, text }             (texto simple)
//   push:     { tokens, title, body }
// center=false: no se guarda en la web (el usuario apagó el canal Web).
function create({
    title,
    message,
    users,
    urgent = false,
    type = 'announcement',
    createdBy,
    telegram = null,
    whatsapp = null,
    push = null,
    center = true,
    // Gerente cuyos canales propios (Telegram / WhatsApp) se usan, si los tiene.
    tenant = null,
    // Botón del aviso (p. ej. descargar un reporte): enlace y texto.
    link = null,
    linkText = null,
}) {
    const userIds = cleanUserIds(users);
    const notificationId = repository.createWithRecipients(
        { title, message, urgent, type, createdBy, link, linkText },
        center ? userIds : [],
    );
    const reference = `notification:${notificationId}`;

    let telegramQueued = 0;
    if (telegram?.chatIds?.length) {
        telegramQueued = outbox.enqueueMany(
            'telegram',
            telegram.chatIds,
            { text: telegram.text, button: telegram.button || null, ...(tenant ? { tenant } : {}) },
            reference,
        ).length;
    }

    let whatsappQueued = 0;
    if (whatsapp?.phones?.length) {
        whatsappQueued = outbox.enqueueMany('whatsapp', whatsapp.phones, { text: whatsapp.text, ...(tenant ? { tenant } : {}) }, reference).length;
    }

    let pushQueued = 0;
    if (push?.tokens?.length) {
        pushQueued = outbox.enqueueMany('push', push.tokens, { title: push.title || title, body: push.body || message, data: { type, ...(link ? { link } : {}) } }, reference).length;
    }

    return { notificationId, recipients: center ? userIds.length : 0, telegramQueued, whatsappQueued, pushQueued };
}

// POST /notifications (solo administrador)
function createAnnouncement(body, admin) {
    const title = String(body?.title || '').trim();
    const message = String(body?.message || '').trim();
    const users = cleanUserIds(body?.users);
    const chatIds = parseChatIds(body?.telegramChatIds, body?.telegramChatId);

    if (!title || !message) {
        throw new HttpError(400, 'El título y el mensaje son obligatorios');
    }
    if (!users.length && !chatIds.length) {
        throw new HttpError(400, 'Selecciona al menos un usuario');
    }

    return create({
        title,
        message,
        users,
        urgent: Boolean(body?.urgent),
        type: 'announcement',
        createdBy: admin.id,
        telegram: chatIds.length
            ? {
                chatIds,
                // Escapado: antes un "<" en el título hacía que Telegram rechazara el mensaje.
                text: `<b>${escapeHtml(title)}</b>\n\n${escapeHtml(message)}`,
            }
            : null,
    });
}

const listForUser = (userId) => repository.getByUser(userId);

function markAsRead(notificationId, userId) {
    const changed = repository.markAsRead(notificationId, userId);
    return { updated: changed > 0, message: 'Notificación marcada como leída' };
}

module.exports = { create, createAnnouncement, listForUser, markAsRead };
