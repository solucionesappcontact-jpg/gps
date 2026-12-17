const config = require('../../config/env');
const { formatDateTime, mapsUrl } = require('../../utils/format');
const store = require('./store');
const render = require('./render');

// ===================================================================
// MENSAJES DE COMANDOS Y RUTAS (editables en Configuración → Plantillas)
// ===================================================================
// SOS, Parqueo Seguro y las alertas de rutas leen aquí su plantilla.
// Si el administrador no la cambió, se usa la de fábrica (defaults.js),
// que es el mismo texto que la API enviaba antes.
// ===================================================================

// Nombre de la empresa: el de la marca (Configuración → Marca) o COMPANY_NAME.
// managerId: el de la marca del gerente (Mi empresa), si tiene.
function companyName(managerId = null) {
    try {
        // eslint-disable-next-line global-require
        const name = require('../branding/service').effective(managerId || null)?.appName;
        if (name && String(name).trim()) return String(name).trim();
    } catch {
        // la marca aún no está disponible
    }
    return config.companyName;
}

/**
 * kind: 'command' | 'route'.  vars: valores ya listos (texto).
 * position: para la hora, el enlace de Google Maps y el botón.
 * managerId: usa la plantilla y la marca del gerente (si las tiene).
 * Devuelve { title, message, telegram: { text, button } }.
 */
function build(kind, id, vars, position, managerId = null) {
    const template = store.get(kind, id, managerId);
    const url = mapsUrl(position);
    const all = {
        company: companyName(managerId),
        time: formatDateTime(position?.fixTime),
        mapUrl: url || '',
        ...vars,
    };
    return {
        title: render.renderPlain(template.title, all),
        message: render.renderPlain(template.message, all),
        telegram: {
            text: render.renderTelegram(template.body, all),
            button: url ? { text: '📍 VER UBICACIÓN', url } : null,
        },
    };
}

module.exports = { build, companyName };
