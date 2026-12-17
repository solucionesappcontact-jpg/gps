// Canales de envío de la API. Todos leen su configuración de
// Servidor → Canales (traccar.xml), ver integrations/channelConfig.js.
//   outbox.enqueue('telegram', chatId, { text, button })
//   outbox.enqueue('whatsapp', phone,  { text })
//   outbox.enqueue('push',     token,  { title, body })
//   outbox.enqueue('webhook',  url,    { secret, event, body })
// La cola se encarga de los reintentos; el canal solo envía UN mensaje.

module.exports = {
    telegram: require('./telegram'),
    whatsapp: require('./whatsapp'),
    push: require('./push'),
    webhook: require('./webhook'),
};
