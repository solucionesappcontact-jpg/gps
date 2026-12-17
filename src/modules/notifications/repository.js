const db = require('../../database/database');

const insertNotificationStatement = db.prepare(`
    INSERT INTO notifications (title, message, urgent, type, created_by, link, link_text)
    VALUES (?, ?, ?, ?, ?, ?, ?)
`);

const insertRecipientStatement = db.prepare(`
    INSERT OR IGNORE INTO notification_recipients (notification_id, user_id)
    VALUES (?, ?)
`);

// Crea la notificación y sus destinatarios en una sola transacción:
// o se guarda todo, o nada.
const createWithRecipients = db.transaction((data, userIds) => {
    const result = insertNotificationStatement.run(
        data.title,
        data.message,
        data.urgent ? 1 : 0,
        data.type || 'announcement',
        data.createdBy,
        data.link || null,
        data.linkText || null,
    );
    const notificationId = Number(result.lastInsertRowid);
    for (const userId of userIds) {
        insertRecipientStatement.run(notificationId, userId);
    }
    return notificationId;
});

// La campana muestra los avisos de los últimos 7 días; como mucho los
// MAX_LIST más nuevos (un usuario con miles de avisos no traba la web).
const MAX_LIST = 500;

const byUserStatement = db.prepare(`
    SELECT
        n.id,
        n.title,
        n.message,
        n.urgent,
        n.type,
        n.link,
        n.link_text,
        n.created_at,
        r.read_at
    FROM notifications n
    INNER JOIN notification_recipients r ON r.notification_id = n.id
    WHERE r.user_id = ?
      AND n.created_at >= datetime('now', '-7 day')
    ORDER BY n.created_at DESC, n.id DESC
    LIMIT ${MAX_LIST}
`);

const markAsReadStatement = db.prepare(`
    UPDATE notification_recipients
    SET read_at = CURRENT_TIMESTAMP
    WHERE notification_id = ? AND user_id = ? AND read_at IS NULL
`);

module.exports = {
    createWithRecipients,
    getByUser: (userId) => byUserStatement.all(userId),
    markAsRead: (notificationId, userId) => markAsReadStatement.run(notificationId, userId).changes,
};
