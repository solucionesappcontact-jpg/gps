const traccar = require('../../integrations/traccar');
const delivery = require('../delivery/service');
const { HttpError } = require('../../utils/http');
const { parseChatIds } = require('../../utils/format');
const { loadServerTimeZone } = require('../../utils/serverTime');
const { sosMessage, vehicleNameOf } = require('./messages');
const membership = require('../tenants/membership');

// Evita alertas repetidas por doble toque o por el GPS enviando la alarma
// varias veces seguidas.
const recent = new Map();
const THROTTLE_MS = 30_000;

function throttled(key) {
    const now = Date.now();
    const last = recent.get(key);
    if (last && now - last < THROTTLE_MS) {
        return true;
    }
    recent.set(key, now);
    if (recent.size > 5000) {
        for (const [k, t] of recent) if (now - t > THROTTLE_MS) recent.delete(k);
    }
    return false;
}

// Contactos de emergencia del usuario (atributos de Traccar):
//   telegramEmergencyIds: "123456,-987654"  (lista separada por comas)
//   telegramChatId:       "123456"          (su propio chat, como respaldo)
const emergencyChatIds = (user) =>
    parseChatIds(user?.attributes?.telegramEmergencyIds, user?.attributes?.telegramChatId);

// ---------------------------------------------------------------
// SOS desde el botón de la app
// ---------------------------------------------------------------
async function sosFromApp({ user, auth, deviceId }) {
    const device = await traccar.getDeviceForUser(auth, deviceId);
    if (!device) {
        throw new HttpError(404, 'No tienes acceso a ese vehículo');
    }

    // Contactos de emergencia: Telegram (telegramEmergencyIds) y/o
    // WhatsApp (whatsappEmergencyPhones), en los atributos del usuario.
    const chatIds = parseChatIds(user?.attributes?.telegramEmergencyIds);
    const phones = delivery.phonesOf(user?.attributes?.whatsappEmergencyPhones);
    if (!chatIds.length && !phones.length) {
        throw new HttpError(
            422,
            'No tienes contactos de emergencia configurados. Agrégalos en tu cuenta → Contacto y notificaciones (IDs Telegram emergencia o WhatsApp de emergencia).',
        );
    }

    const throttleKey = `sos:app:${user.id}:${device.id}`;
    if (throttled(throttleKey)) {
        throw new HttpError(429, 'La alerta SOS ya fue enviada hace unos segundos');
    }

    let result;
    try {
        const position = await traccar.getLatestPosition(device.id).catch(() => null);
        const address = await traccar.geocode(position);
        await loadServerTimeZone();
        const telegram = sosMessage({
            vehicleName: vehicleNameOf(device),
            userName: user.name,
            address,
            position,
            source: 'app',
            managerId: membership.managerOf(user.id),
        });

        // A los contactos de emergencia (no a sus propios chats) + aviso
        // push / web al mismo usuario.
        result = delivery.deliver({
            users: [{ id: user.id, attributes: { notificationTokens: user.attributes?.notificationTokens } }],
            title: telegram.title,
            message: telegram.message,
            urgent: true,
            type: 'sos',
            createdBy: user.id,
            telegram,
            extraChatIds: chatIds,
            extraPhones: phones,
        });
    } catch (error) {
        recent.delete(throttleKey); // si falló, que pueda intentarlo de nuevo
        throw error;
    }

    console.log('[SOS] Alerta desde la app', {
        deviceId: device.id,
        userId: user.id,
        telegram: result.telegramQueued,
    });

    return { queued: result.telegramQueued, notificationId: result.notificationId };
}

// ---------------------------------------------------------------
// SOS enviado por el propio GPS (evento "alarm" con alarm = "sos")
// Llega por el reenvío de eventos de Traccar.
// ---------------------------------------------------------------
async function sosFromDevice({ device, position, event }) {
    if (!device?.id || throttled(`sos:device:${device.id}`)) {
        return null;
    }

    const users = (await traccar.getDeviceUsers(device.id)) || [];
    const activeUsers = users.filter((user) => !user.disabled);
    const chatIds = parseChatIds(...activeUsers.map(emergencyChatIds));
    const phones = delivery.phonesOf(...activeUsers.map((u) => u.attributes?.whatsappEmergencyPhones));
    const address = await traccar.geocode(position);
    await loadServerTimeZone();

    const telegram = sosMessage({
        vehicleName: vehicleNameOf(device),
        userName: activeUsers.map((user) => user.name).filter(Boolean).join(', '),
        address,
        position,
        source: 'device',
        // Hora de la alarma en el GPS (llega en tiempo real); si no, ahora.
        at: event?.eventTime || new Date(),
        managerId: activeUsers.length ? membership.managerOf(activeUsers[0].id) : null,
    });

    const result = delivery.deliver({
        // chats propios + de emergencia (Telegram) ya van en chatIds
        users: activeUsers.map((u) => ({ ...u, attributes: { ...u.attributes, telegramChatId: '' } })),
        title: telegram.title,
        message: telegram.message,
        urgent: true,
        type: 'sos',
        createdBy: 0,
        telegram,
        extraChatIds: chatIds,
        extraPhones: phones,
    });

    console.log('[SOS] Alarma del GPS', {
        deviceId: device.id,
        users: activeUsers.length,
        telegram: result.telegramQueued,
    });

    return result;
}

module.exports = { sosFromApp, sosFromDevice };
