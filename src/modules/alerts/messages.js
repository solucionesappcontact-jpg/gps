const templates = require('../templates/messages');
const { formatDateTime } = require('../../utils/format');

// Mensajes de SOS y Parqueo Seguro (Telegram en HTML, WhatsApp, Push y web).
// El texto se edita en Configuración → Plantillas → Mensajes de comandos;
// la plantilla de fábrica es la misma que se usaba antes (templates/defaults.js).
// Los datos (vehículo, usuario, dirección) siempre se escapan para Telegram.

// Devuelve { text, button, title, message }: text/button para Telegram y
// WhatsApp; title/message para el aviso web y Push.
// managerId: plantilla y marca del gerente del usuario (si tiene).
// at: momento del aviso ({{time}}). Por defecto, ahora: la hora en que se
// envía, no la del último reporte del GPS (que puede ser de hace horas).
// Se muestra en la zona horaria del servidor (utils/serverTime).
function sosMessage({ vehicleName, userName, address, position, source = 'app', managerId = null, at = new Date() }) {
    const msg = templates.build('command', source === 'device' ? 'sosDevice' : 'sosApp', {
        vehicle: vehicleName || 'Vehículo no identificado',
        user: userName || 'Usuario',
        address: address || 'Ubicación actual del vehículo',
        time: formatDateTime(at),
    }, position, managerId);
    return { ...msg.telegram, title: msg.title, message: msg.message };
}

function parkSafeMessage({ vehicleName, userName, address, position, managerId = null, at = new Date() }) {
    const msg = templates.build('command', 'parkSafe', {
        vehicle: vehicleName || 'Vehículo no identificado',
        user: userName || 'Usuario',
        address: address || 'Dirección no disponible',
        time: formatDateTime(at),
    }, position, managerId);
    return { ...msg.telegram, title: msg.title, message: msg.message };
}

const vehicleNameOf = (device) =>
    device?.name || device?.uniqueId || `Dispositivo ${device?.id ?? ''}`.trim();

module.exports = { sosMessage, parkSafeMessage, vehicleNameOf };
