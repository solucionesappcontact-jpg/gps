const traccar = require('../../integrations/traccar');
const tenants = require('../tenants/service');
const { HttpError } = require('../../utils/http');
const { isManager } = require('../../utils/roles');

// ===================================================================
// MÓDULOS POR USUARIO
// ===================================================================
// El administrador apaga módulos a cualquier usuario (también a los
// gerentes) con atributos de Traccar «ui.disable…». Lo que se le apaga a
// un gerente también queda apagado para todos sus usuarios.
// El administrador nunca tiene módulos apagados.
// ===================================================================

const MODULES = {
    dashboard: 'ui.disableDashboard',
    events: 'ui.disableEvents',
    alerts: 'ui.disableAlerts',
    video: 'ui.disableVideo',
    driving: 'ui.disableEcodriving',
    replay: 'ui.disableReplay',
    geofences: 'ui.disableGeofences',
    routes: 'ui.disableRoutes',
    drivers: 'ui.disableDrivers',
    // Botón Configurar de la ficha (celular y 3 puntos de la computadora).
    odometer: 'ui.disableOdometer',
    deviceIcon: 'ui.disableDeviceIcon',
    addService: 'ui.disableAddService',
    pinGps: 'ui.disablePinGps',
    scheduledReports: 'ui.disableScheduledReports',
    manual: 'ui.disableManual',
    fuel: 'ui.disableFuel',
    assistant: 'ui.disableAssistant',
};

const truthy = (value) => value === true || value === 'true';

const flagsOf = (user) => {
    const out = {};
    Object.entries(MODULES).forEach(([id, key]) => {
        if (truthy(user?.attributes?.[key])) out[id] = true;
    });
    if (user?.disableReports) out.reports = true;
    return out;
};

// Atributos del gerente (se recuerdan 1 minuto): módulos apagados y su
// bandera (vz.flag), que heredan todos sus usuarios.
const FLAG_ATTRIBUTE = 'vz.flag';
const managerCache = new Map();
async function managerInfo(userId) {
    const managerId = await tenants.managerOf(userId).catch(() => null);
    if (!managerId) return { flags: {}, flag: null };
    const hit = managerCache.get(managerId);
    if (hit && hit.expires > Date.now()) return hit;
    const manager = await traccar.getUser(managerId).catch(() => null);
    const info = { flags: flagsOf(manager), flag: manager?.attributes?.[FLAG_ATTRIBUTE] || null, expires: Date.now() + 60_000 };
    managerCache.set(managerId, info);
    return info;
}

// Módulos apagados para este usuario: los suyos + los de su gerente.
async function disabledFor(user) {
    if (!user || user.administrator) return {};
    return { ...(await managerInfo(user.id)).flags, ...flagsOf(user) };
}

// Bandera (y por tanto moneda) que hereda el usuario de su gerente.
// El administrador y el gerente eligen la suya; null = usar la del servidor.
async function inheritedFlag(user) {
    if (!user || user.administrator || isManager(user)) return null;
    return (await managerInfo(user.id)).flag;
}

// Middleware: corta la petición si el módulo está apagado para el usuario.
const requireModule = (id) => async (req, res, next) => {
    try {
        const disabled = await disabledFor(req.user);
        if (disabled[id]) throw new HttpError(403, 'Este módulo no está habilitado para tu usuario');
        next();
    } catch (error) {
        next(error);
    }
};

const invalidate = () => managerCache.clear();

module.exports = { MODULES, flagsOf, disabledFor, inheritedFlag, requireModule, invalidate };
