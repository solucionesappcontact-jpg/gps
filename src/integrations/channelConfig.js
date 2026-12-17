const config = require('../config/env');
const xml = require('./traccarXml');
const gateway = require('./whatsappGateway');

// Canales propios del gerente (tenant): si los tiene activos se usan en
// vez de los generales para sus alertas. Se carga al usarse (evita ciclos).
const tenantChannel = (tenant, channel) => {
    if (!tenant) return null;
    // eslint-disable-next-line global-require
    return require('../modules/tenants/channels').active(tenant, channel);
};

// ===================================================================
// CONFIGURACIÓN DE CANALES (una sola, para Traccar y para esta API)
// ===================================================================
// Los canales se configuran UNA vez en la web (Servidor → Canales) y se
// guardan en traccar.xml. Esta API lee ese mismo archivo para enviar sus
// propias alertas (Parqueo Seguro, SOS, Rutas), así no hay que repetir
// tokens ni claves en .env. Un canal está activo para la API cuando está
// encendido en Canales y tiene sus datos completos.
// Telegram: si traccar.xml no tiene bot, se usa el de .env (como antes).
// ===================================================================

const TTL_MS = 15_000;
let cache = { at: 0, value: null };

const has = (value) => value !== undefined && value !== null && String(value).trim() !== '';

function load() {
    if (cache.value && Date.now() - cache.at < TTL_MS) return cache.value;
    let entries = null;
    try {
        if (xml.status().readable) entries = xml.readEntries();
    } catch {
        entries = null;
    }
    const types = String(entries?.['notificator.types'] || 'web')
        .split(',')
        .map((it) => it.trim())
        .filter(Boolean);
    cache = { at: Date.now(), value: { readable: Boolean(entries), entries: entries || {}, types } };
    return cache.value;
}

// Después de guardar en Canales: leer de nuevo.
const invalidate = () => {
    cache = { at: 0, value: null };
};

function telegram(tenant = null) {
    const own = tenantChannel(tenant, 'telegram');
    if (own) return { enabled: true, token: own.botToken, apiUrl: config.telegram.apiUrl, source: 'gerente' };
    const { entries, types } = load();
    const key = entries['notificator.telegram.key'];
    if (has(key)) return { enabled: types.includes('telegram'), token: String(key).trim(), apiUrl: config.telegram.apiUrl, source: 'traccar.xml' };
    return { enabled: config.telegram.enabled && has(config.telegram.botToken), token: config.telegram.botToken, apiUrl: config.telegram.apiUrl, source: '.env' };
}

// Configuración de WhatsApp del administrador: la que se guardó con el
// formulario (si traccar.xml no se cambió a mano después) o la de traccar.xml.
function adminWhatsapp(entries) {
    // eslint-disable-next-line global-require
    const stored = require('../modules/channels/whatsappStore').get();
    if (stored?.config && stored.traccar?.url === entries['sms.http.url'] && stored.traccar?.template === entries['sms.http.template']) {
        return stored.config;
    }
    return {
        url: entries['sms.http.url'],
        template: entries['sms.http.template'],
        authorization: entries['sms.http.authorization'] || '',
        user: entries['sms.http.user'] || '',
        password: entries['sms.http.password'] || '',
    };
}

// { enabled, config } — config se usa con whatsappGateway.buildRequest().
function whatsapp(tenant = null) {
    const own = tenantChannel(tenant, 'whatsapp');
    if (own) return { enabled: true, config: own, source: 'gerente' };
    const { entries, types } = load();
    const cfg = adminWhatsapp(entries);
    return { enabled: types.includes('sms') && gateway.complete(cfg), config: cfg };
}

function push() {
    const { entries, types } = load();
    let account = null;
    try {
        account = JSON.parse(entries['notificator.firebase.serviceAccount'] || 'null');
    } catch {
        account = null;
    }
    return { enabled: types.includes('firebase') && Boolean(account?.private_key && account?.client_email), account };
}

// Canales que la API puede usar ahora mismo (tenant: id del gerente, opcional).
const enabledChannels = (tenant = null) => ({
    web: true,
    telegram: telegram(tenant).enabled,
    whatsapp: whatsapp(tenant).enabled,
    push: push().enabled,
});

module.exports = { telegram, whatsapp, adminWhatsapp, load, push, enabledChannels, invalidate };
