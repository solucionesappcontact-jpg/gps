const config = require('../config/env');

// ===================================================================
// ZONA HORARIA DE LA PLATAFORMA
// ===================================================================
// La misma que ve la web: Configuración → Servidor → Preferencias → Zona
// horaria (atributo «timezone» del servidor de Traccar). Si no está puesta,
// se usa TIMEZONE del .env. Se lee de Traccar cada 5 minutos como máximo.
// ===================================================================

const REFRESH_MS = 5 * 60 * 1000;
let cached = { tz: null, at: 0, pending: null };

const validTimeZone = (tz) => {
    if (!tz) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
};

const fallback = () => (validTimeZone(config.timeZone) ? config.timeZone : 'UTC');

function refresh() {
    if (cached.pending || Date.now() - cached.at < REFRESH_MS) return cached.pending;
    // require aquí dentro: traccar.js también usa la configuración (evita ciclos).
    const traccar = require('../integrations/traccar');
    cached.pending = traccar.asService('/api/server')
        .then((server) => {
            const tz = server?.attributes?.timezone;
            cached.tz = validTimeZone(tz) ? tz : null;
        })
        .catch(() => {})
        .finally(() => {
            cached.at = Date.now();
            cached.pending = null;
        });
    return cached.pending;
}

// Zona horaria actual (sin esperar). Pide a Traccar la nueva en segundo plano.
function serverTimeZone() {
    refresh();
    return cached.tz || fallback();
}

// Igual, pero espera a tener la de Traccar (para mensajes que salen ya).
async function loadServerTimeZone() {
    await refresh();
    return cached.tz || fallback();
}

module.exports = { serverTimeZone, loadServerTimeZone, validTimeZone, _reset: () => { cached = { tz: null, at: 0, pending: null }; } };
