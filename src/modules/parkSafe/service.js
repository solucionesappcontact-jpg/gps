const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const delivery = require('../delivery/service');
const { HttpError } = require('../../utils/http');
const { escapeHtml, mapsUrl } = require('../../utils/format');
const { loadServerTimeZone } = require('../../utils/serverTime');
const { parkSafeMessage, vehicleNameOf } = require('../alerts/messages');
const membership = require('../tenants/membership');

// ===================================================================
// PARQUEO SEGURO (se ejecuta en el servidor)
// ===================================================================
// Atributos del dispositivo en Traccar:
//   parkSafe        true/false  -> activado por el usuario
//   parkSafeUserId  número      -> quién lo activó (recibe la alerta)
//   engineBlocked   true/false  -> estado del bloqueo que muestra la app
//   parkSafeCommand (opcional)  -> tipo de comando, por defecto "engineStop"
//
// Regla:
//   Parqueo Seguro activo + motor sin bloquear + ignición encendida
//     - a baja velocidad (≤ PARK_SAFE_MAX_SPEED_KMH, 20 por defecto)
//       => bloquear motor al instante y avisar.
//     - más rápido (el GPS reportó tarde y ya va andando) => avisar YA
//       («encendido no autorizado en movimiento») y bloquear en cuanto baje
//       de esa velocidad: cortar el motor en plena marcha es peligroso.
//
// Para funcionar necesita (ver status()): que Traccar reenvíe las posiciones
// a la API (forward.url en traccar.xml), que el GPS reporte la ignición y que
// acepte el comando de bloqueo.
// ===================================================================

const LOCK_SECONDS = 120;
const KNOTS_TO_KMH = 1.852;
const maxSpeedKmh = () => {
    const value = Number(process.env.PARK_SAFE_MAX_SPEED_KMH);
    return Number.isFinite(value) && value >= 0 ? value : 20;
};
const speedKmh = (position) => Number(position?.speed || 0) * KNOTS_TO_KMH;

// Marca el vehículo como "en proceso" de forma atómica. Si ya se disparó hace
// menos de LOCK_SECONDS, devuelve false y no se repite el bloqueo.
const claimStatement = db.prepare(`
    INSERT INTO park_safe_triggers (device_id, triggered_at, status)
    VALUES (?, CURRENT_TIMESTAMP, 'processing')
    ON CONFLICT(device_id) DO UPDATE SET
        triggered_at = CURRENT_TIMESTAMP,
        status = 'processing',
        detail = NULL
    WHERE park_safe_triggers.status = 'moving'
       OR park_safe_triggers.triggered_at <= datetime('now', ?)
`);

// Encendido en movimiento: se avisa UNA vez (hasta que se apague o se bloquee).
const movingStatement = db.prepare(`
    INSERT INTO park_safe_triggers (device_id, triggered_at, status)
    VALUES (?, CURRENT_TIMESTAMP, 'moving')
    ON CONFLICT(device_id) DO UPDATE SET
        triggered_at = CURRENT_TIMESTAMP,
        status = 'moving',
        detail = NULL
    WHERE park_safe_triggers.status NOT IN ('moving', 'processing')
      AND park_safe_triggers.triggered_at <= datetime('now', ?)
`);

const resetMovingStatement = db.prepare("DELETE FROM park_safe_triggers WHERE device_id = ? AND status = 'moving'");

const finishStatement = db.prepare(`
    UPDATE park_safe_triggers SET status = ?, detail = ? WHERE device_id = ?
`);

const releaseStatement = db.prepare('DELETE FROM park_safe_triggers WHERE device_id = ?');

const claim = (deviceId) => claimStatement.run(deviceId, `-${LOCK_SECONDS} seconds`).changes > 0;

const armed = (device) => device?.attributes?.parkSafe === true && device?.attributes?.engineBlocked !== true;
const ignitionOn = (position) => position?.attributes?.ignition === true;
const slowEnough = (position) => speedKmh(position) <= maxSpeedKmh();

function shouldTrigger(device, position) {
    return armed(device) && ignitionOn(position) && slowEnough(position);
}

// Última posición que Traccar reenvió de cada vehículo (para el diagnóstico).
const forwarded = new Map();
let lastForwardAt = 0;
const startedAt = Date.now();
// Vehículos que no reportan en un día se olvidan (borrados, dados de baja…).
setInterval(() => {
    const limit = Date.now() - 24 * 3600 * 1000;
    forwarded.forEach((at, id) => {
        if (at < limit) forwarded.delete(id);
    });
}, 3600 * 1000).unref();

async function notifyOwner(device, position, { moving = false } = {}) {
    const userId = Number(device.attributes?.parkSafeUserId);
    if (!Number.isInteger(userId) || userId <= 0) {
        console.warn('[PARQUEO SEGURO] Sin parkSafeUserId, no se notifica', { deviceId: device.id });
        return null;
    }

    const user = await traccar.getUser(userId).catch(() => null);
    const address = await traccar.geocode(position);
    await loadServerTimeZone();
    let telegram;
    if (moving) {
        const vehicle = vehicleNameOf(device);
        const speed = Math.round(speedKmh(position));
        const title = '🚨 PARQUEO SEGURO: encendido no autorizado';
        const message = `${vehicle} se encendió y va a ${speed} km/h. Se bloqueará en cuanto baje de ${maxSpeedKmh()} km/h.`;
        const url = mapsUrl(position);
        telegram = {
            title,
            message,
            text: `<b>${escapeHtml(title)}</b>\n\n${escapeHtml(message)}${address ? `\n📍 ${escapeHtml(address)}` : ''}`,
            button: url ? { text: '📍 VER UBICACIÓN', url } : null,
        };
    } else {
        telegram = parkSafeMessage({
            vehicleName: vehicleNameOf(device),
            userName: user?.name,
            address,
            position,
            managerId: membership.managerOf(userId),
        });
    }

    // Telegram, WhatsApp, Push y web: los que estén activos en Servidor → Canales.
    return delivery.deliver({
        users: [user || { id: userId }],
        title: telegram.title,
        message: telegram.message,
        urgent: true,
        type: 'parkSafe',
        createdBy: 0,
        telegram,
    });
}

// Se llama con cada posición que reenvía Traccar.
async function evaluatePosition({ device, position }) {
    if (device?.id) {
        forwarded.set(device.id, Date.now());
        lastForwardAt = Date.now();
    }
    if (!device?.id || !armed(device)) {
        return { triggered: false };
    }
    if (!ignitionOn(position)) {
        // Se apagó sin llegar a bloquearse: el próximo encendido avisa de nuevo.
        resetMovingStatement.run(device.id);
        return { triggered: false };
    }
    if (!slowEnough(position)) {
        if (movingStatement.run(device.id, `-${LOCK_SECONDS} seconds`).changes > 0) {
            const fresh = await traccar.getDevice(device.id).catch(() => null);
            if (fresh && armed(fresh)) {
                console.log('[PARQUEO SEGURO] Encendido no autorizado en movimiento', { deviceId: device.id, kmh: Math.round(speedKmh(position)) });
                await notifyOwner(fresh, position, { moving: true }).catch((error) => console.error('[PARQUEO SEGURO] Error notificando:', error.message));
                return { triggered: false, reason: 'en movimiento', notified: true };
            }
            resetMovingStatement.run(device.id);
        }
        return { triggered: false, reason: 'en movimiento' };
    }
    if (!claim(device.id)) {
        return { triggered: false, reason: 'en proceso' };
    }

    try {
        // Volvemos a leer el dispositivo: el que viene en el reenvío puede
        // estar desactualizado (por ejemplo, si el usuario acaba de desactivarlo).
        const fresh = await traccar.getDevice(device.id);
        if (!fresh || !shouldTrigger(fresh, position)) {
            releaseStatement.run(device.id);
            return { triggered: false, reason: 'condiciones ya no se cumplen' };
        }

        // 1. Bloquear motor
        await traccar.sendCommand({
            deviceId: fresh.id,
            type: fresh.attributes?.parkSafeCommand || 'engineStop',
        });
        console.log('[PARQUEO SEGURO] Comando de bloqueo enviado', { deviceId: fresh.id });

        // 2. Guardar engineBlocked = true (la app lo recibe por WebSocket)
        await traccar.updateDevice({
            ...fresh,
            attributes: { ...fresh.attributes, engineBlocked: true },
        });

        // 3. Avisar SOLO al usuario que activó Parqueo Seguro.
        //    Si esto falla, el motor ya quedó bloqueado: no se repite el comando.
        let notified = null;
        try {
            notified = await notifyOwner(fresh, position);
        } catch (error) {
            console.error('[PARQUEO SEGURO] Error notificando:', error.message);
        }

        finishStatement.run('blocked', null, fresh.id);
        return { triggered: true, notified };
    } catch (error) {
        finishStatement.run('error', String(error.message).slice(0, 500), device.id);
        console.error('[PARQUEO SEGURO] Error bloqueando motor:', error.message);
        throw error;
    }
}

// El vehículo como lo ve el usuario de servicio. Si no lo ve, la API no puede
// bloquearlo: se explica en vez de fallar con «Error interno».
async function serviceDevice(deviceId) {
    const device = await traccar.getDevice(deviceId);
    if (!device) {
        throw new HttpError(
            503,
            'La API no puede ver este vehículo con su usuario de servicio (el de TRACCAR_SERVICE_TOKEN). Hazlo administrador o, en Configuración → Usuarios → ese usuario → Conexiones → Dispositivos, enciende «Todos los dispositivos».',
        );
    }
    return device;
}

async function visibleDevice(auth, deviceId) {
    const visible = await traccar.getDeviceForUser(auth, deviceId);
    if (!visible) {
        throw new HttpError(404, 'No tienes acceso a ese vehículo');
    }
    return visible;
}

// Activar / desactivar desde la app.
async function toggle({ user, auth, deviceId, enabled }) {
    if (user.readonly || user.limitCommands) {
        throw new HttpError(403, 'Tu usuario no tiene permiso para usar Parqueo Seguro');
    }
    await visibleDevice(auth, deviceId);
    const device = await serviceDevice(deviceId);

    if (enabled) {
        const position = await traccar.getLatestPosition(deviceId).catch(() => null);
        if (ignitionOn(position)) {
            throw new HttpError(
                409,
                'El vehículo está encendido. Apágalo y vuelve a activar Parque Seguro (si no, se bloquearía en ese mismo momento).',
            );
        }
    }

    const attributes = { ...device.attributes, parkSafe: Boolean(enabled) };
    if (enabled) {
        attributes.parkSafeUserId = user.id;
    } else {
        delete attributes.parkSafeUserId;
    }
    // Cada activación empieza de cero (sin avisos ni bloqueos anteriores).
    releaseStatement.run(deviceId);

    const updated = await traccar.updateDevice({ ...device, attributes });
    console.log('[PARQUEO SEGURO]', enabled ? 'Activado' : 'Desactivado', {
        deviceId,
        userId: user.id,
    });
    return updated || { ...device, attributes };
}

// ===================================================================
// DIAGNÓSTICO: ¿puede funcionar Parque Seguro en este vehículo?
// ===================================================================
// Devuelve { ready, checks: [{ id, level: 'ok' | 'info' | 'warning' | 'error', text }] }.
// 'error' = así no puede bloquear; 'warning' = puede fallar.
const RECENT_MS = 10 * 60 * 1000;

async function status({ auth, deviceId }) {
    await visibleDevice(auth, deviceId);
    const device = await serviceDevice(deviceId);
    const checks = [];
    const add = (id, level, text) => checks.push({ id, level, text });

    const position = await traccar.getLatestPosition(deviceId).catch(() => null);
    if (!position) {
        add('position', 'warning', 'El equipo todavía no ha enviado ninguna posición a la plataforma.');
    } else if (typeof position.attributes?.ignition !== 'boolean') {
        add('ignition', 'error', 'Tu GPS no reporta el encendido (ignición/ACC). Sin ese dato Parque Seguro no puede saber cuándo encienden el vehículo: conecta el cable de ignición del GPS o revisa su configuración.');
    } else {
        add('ignition', 'ok', `El GPS reporta la ignición (ahora: ${position.attributes.ignition ? 'encendido' : 'apagado'}).`);
    }

    const command = device.attributes?.parkSafeCommand || 'engineStop';
    const types = await traccar.asService(`/api/commands/types?deviceId=${deviceId}`).catch(() => null);
    if (Array.isArray(types)) {
        if (types.some((t) => t.type === command)) {
            add('command', 'ok', 'El equipo acepta el comando de bloqueo de motor.');
        } else {
            add('command', 'error', `Este equipo no acepta el comando de bloqueo «${command}» en Traccar. Revisa el protocolo del GPS o pon en el dispositivo el atributo parkSafeCommand con el comando correcto.`);
        }
    }

    const uptime = Date.now() - startedAt;
    const lastUpdate = new Date(device.lastUpdate || 0).getTime();
    const reportingNow = Date.now() - lastUpdate < RECENT_MS;
    if (uptime > RECENT_MS && !lastForwardAt) {
        add('forward', 'error', 'La API no está recibiendo las posiciones de Traccar. Revisa en traccar.xml las líneas forward.enable, forward.url y forward.json (guía de instalación) y reinicia Traccar.');
    } else if (uptime > RECENT_MS && reportingNow && !forwarded.has(device.id)) {
        add('forward', 'warning', 'Traccar no ha reenviado a la API las posiciones de este vehículo. Revisa el reenvío (forward.url) en traccar.xml.');
    } else if (forwarded.has(device.id)) {
        add('forward', 'ok', 'La API recibe las posiciones de este vehículo.');
    }

    if (device.status !== 'online') {
        add('online', 'info', 'El equipo está sin conexión: Parque Seguro actuará cuando vuelva a reportar.');
    }
    if (device.attributes?.engineBlocked === true) {
        add('blocked', 'info', 'El motor figura como bloqueado: Parque Seguro vigila de nuevo cuando lo desbloquees.');
    }

    return { ready: !checks.some((c) => c.level === 'error'), active: device.attributes?.parkSafe === true, maxSpeedKmh: maxSpeedKmh(), checks };
}

module.exports = { evaluatePosition, toggle, status, shouldTrigger };
