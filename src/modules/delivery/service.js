const channelConfig = require('../../integrations/channelConfig');
const notifications = require('../notifications/service');
const membership = require('../tenants/membership');
const { parseChatIds } = require('../../utils/format');

// ===================================================================
// ENVÍO DE ALERTAS DE LA API A LOS USUARIOS
// ===================================================================
// Cada alerta sale por los canales que el usuario eligió Y que están
// activos en Servidor → Canales. Datos de contacto (los mismos de Traccar):
//   Telegram: atributo telegramChatId
//   WhatsApp: teléfono del usuario
//   Push:     atributo notificationTokens (lo guarda la app del celular)
// ===================================================================

const ALL = ['web', 'telegram', 'whatsapp', 'push'];

const phonesOf = (...values) =>
    [...new Set(values
        .flatMap((value) => String(value ?? '').split(','))
        .map((phone) => phone.replace(/[^\d+]/g, ''))
        .filter((phone) => phone.replace(/\D/g, '').length >= 7))];

const tokensOf = (user) =>
    String(user?.attributes?.notificationTokens || '')
        .split(',')
        .map((token) => token.trim())
        .filter(Boolean);

const contactsOf = (users) => {
    const list = (users || []).filter(Boolean);
    return {
        chatIds: parseChatIds(...list.map((u) => u.attributes?.telegramChatId)),
        phones: phonesOf(...list.map((u) => u.phone)),
        tokens: [...new Set(list.flatMap(tokensOf))],
    };
};

// HTML de Telegram → texto simple (WhatsApp / Push)
const htmlToText = (html) =>
    String(html || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

/**
 * users:     usuarios de Traccar que reciben (objetos con attributes y phone)
 * channels:  canales pedidos (por defecto todos); se cruzan con los activos
 * telegram:  { text (HTML), button }  · extraChatIds / extraPhones: contactos de emergencia
 */
function deliverGroup({ users, channels, title, message, type, urgent, createdBy, telegram, extraChatIds, extraPhones, tenant, link, linkText }) {
    const enabled = channelConfig.enabledChannels(tenant);
    const wants = (channel) => channels.includes(channel) && enabled[channel];
    const contacts = contactsOf(users);
    const plain = telegram?.text ? htmlToText(telegram.text) : `${title}\n\n${message}`;
    const buttonLink = telegram?.button?.url ? `\n\n${telegram.button.text || 'Ver'}: ${telegram.button.url}` : '';

    const chatIds = parseChatIds(...contacts.chatIds, ...extraChatIds);
    const phones = phonesOf(...contacts.phones, ...extraPhones);

    return notifications.create({
        title,
        message,
        users: (users || []).filter(Boolean).map((u) => u.id),
        urgent,
        type,
        createdBy,
        center: channels.includes('web'),
        telegram: wants('telegram') && chatIds.length ? { chatIds, text: telegram?.text || `<b>${title}</b>\n\n${message}`, button: telegram?.button } : null,
        whatsapp: wants('whatsapp') && phones.length ? { phones, text: `${plain}${buttonLink}` } : null,
        push: wants('push') && contacts.tokens.length ? { tokens: contacts.tokens, title, body: message } : null,
        tenant,
        link,
        linkText,
    });
}

/**
 * users:     usuarios de Traccar que reciben (objetos con attributes y phone)
 * channels:  canales pedidos (por defecto todos); se cruzan con los activos
 * telegram:  { text (HTML), button }  · extraChatIds / extraPhones: contactos de emergencia
 * tenant:    gerente de los contactos extra (por defecto, el del primer usuario)
 * Los usuarios de cada gerente reciben por los canales propios del gerente
 * (si los tiene activos); los demás, por los canales generales.
 */
function deliver({
    users,
    channels = ALL,
    title,
    message,
    type,
    urgent = false,
    createdBy = 0,
    telegram,
    extraChatIds = [],
    extraPhones = [],
    tenant,
    link = null,
    linkText = null,
}) {
    const list = (users || []).filter(Boolean);
    const groups = new Map();
    list.forEach((user) => {
        const key = membership.managerOf(user.id);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(user);
    });
    // Los contactos de emergencia van con el gerente indicado (o el del primer usuario).
    const extraTenant = tenant !== undefined ? tenant : list.length ? membership.managerOf(list[0].id) : null;
    if ((extraChatIds.length || extraPhones.length) && !groups.has(extraTenant)) groups.set(extraTenant, []);
    if (!groups.size) groups.set(null, []);

    const total = { notificationId: null, recipients: 0, telegramQueued: 0, whatsappQueued: 0, pushQueued: 0 };
    groups.forEach((groupUsers, groupTenant) => {
        const withExtras = groupTenant === extraTenant;
        const result = deliverGroup({
            users: groupUsers,
            channels,
            title,
            message,
            type,
            urgent,
            createdBy,
            telegram,
            extraChatIds: withExtras ? extraChatIds : [],
            extraPhones: withExtras ? extraPhones : [],
            tenant: groupTenant,
            link,
            linkText,
        });
        total.notificationId = total.notificationId ?? result.notificationId;
        total.recipients += result.recipients;
        total.telegramQueued += result.telegramQueued;
        total.whatsappQueued += result.whatsappQueued;
        total.pushQueued += result.pushQueued;
    });
    return total;
}

module.exports = { deliver, contactsOf, htmlToText, phonesOf, ALL };
