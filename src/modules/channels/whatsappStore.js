const db = require('../../database/database');

// Formulario de WhatsApp del administrador (método, URL con variables…)
// guardado en la tabla settings, junto con lo que se escribió en traccar.xml
// para saber si alguien lo cambió a mano después.
const KEY = 'channels.whatsapp.gateway';

let statements = null;
const st = () => {
    if (!statements) {
        statements = {
            get: db.prepare('SELECT value FROM settings WHERE key = ?'),
            put: db.prepare(`
                INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, CURRENT_TIMESTAMP, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
            `),
        };
    }
    return statements;
};

function get() {
    try {
        return JSON.parse(st().get.get(KEY)?.value || 'null');
    } catch {
        return null;
    }
}

const set = (value, userId) => st().put.run(KEY, JSON.stringify(value), userId ?? null);

module.exports = { get, set };
