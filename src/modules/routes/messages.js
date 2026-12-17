const templates = require('../templates/messages');

// Alertas de rutas (inicio, fin y desvío). El texto se edita en
// Configuración → Plantillas → Alertas de rutas; la plantilla de fábrica es
// la misma que se usaba antes (templates/defaults.js → ROUTE).

const TITLES = {
    routeStart: { emoji: '🟢', title: 'INICIO DE RUTA', web: 'Inicio de ruta' },
    routeEnd: { emoji: '🏁', title: 'FIN DE RUTA', web: 'Fin de ruta' },
    routeDeviation: { emoji: '⚠️', title: 'DESVÍO DE RUTA', web: 'Desvío de ruta' },
};

const duration = (from, to = new Date()) => {
    const minutes = Math.max(0, Math.round((new Date(to) - new Date(from)) / 60000));
    if (!Number.isFinite(minutes)) return null;
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return h ? `${h} h ${m} min` : `${m} min`;
};

function routeMessage({ type, vehicleName, routeName, address, position, startedAt, distance, managerId = null }) {
    return templates.build('route', type, {
        vehicle: vehicleName,
        route: routeName,
        address: address || 'Ubicación actual del vehículo',
        duration: type === 'routeEnd' && startedAt ? duration(startedAt, position?.fixTime) : '',
        distance: type === 'routeDeviation' && distance ? `${Math.round(distance)} m` : '',
    }, position, managerId);
}

module.exports = { routeMessage, TITLES };
