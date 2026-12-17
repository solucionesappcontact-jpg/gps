const db = require('../../database/database');
const { HttpError } = require('../../utils/http');
const gateway = require('../../integrations/whatsappGateway');

// ===================================================================
// CANALES PROPIOS DEL GERENTE
// ===================================================================
// Cada gerente puede tener su propio bot de Telegram, su API de WhatsApp
// y su correo (SMTP). Se usan para las alertas que envía platform-api a
// él y a sus usuarios (rutas, conducción, SOS, Parqueo Seguro, servicios,
// anuncios y correos). Si un canal propio no está activo o está
// incompleto, se usa el general del servidor.
// Push siempre usa la cuenta de Firebase general (la misma de las apps).
// Las alertas nativas de Traccar siguen saliendo por los canales del
// servidor: para gerentes y sus usuarios solo se ofrecen Web y Push.
// Las claves se guardan en la base de datos del servidor (nunca en el
// repositorio) y la web solo las ve enmascaradas.
// ===================================================================

const CHANNELS = {
    telegram: { botToken: { secret: true, max: 120 } },
    // WhatsApp: mismo formulario que el administrador (integrations/whatsappGateway.js).
    whatsapp: { gateway: true },
    email: {
        host: { max: 200 },
        port: { max: 6 },
        secure: { bool: true },
        starttls: { bool: true },
        user: { max: 200 },
        pass: { secret: true, max: 200 },
        from: { max: 254 },
        fromName: { max: 120 },
    },
};
const MASK = '••••••••';

let statements = null;
const st = () => {
    if (!statements) {
        statements = {
            all: db.prepare('SELECT channel, enabled, config, updated_at FROM tenant_channels WHERE manager_id = ?'),
            one: db.prepare('SELECT channel, enabled, config FROM tenant_channels WHERE manager_id = ? AND channel = ?'),
            put: db.prepare(`
                INSERT INTO tenant_channels (manager_id, channel, enabled, config, updated_at)
                VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(manager_id, channel) DO UPDATE SET enabled = excluded.enabled, config = excluded.config, updated_at = excluded.updated_at
            `),
            del: db.prepare('DELETE FROM tenant_channels WHERE manager_id = ? AND channel = ?'),
        };
    }
    return statements;
};

const parse = (text) => {
    try {
        const value = JSON.parse(text || '{}');
        return value && typeof value === 'object' ? value : {};
    } catch {
        return {};
    }
};
const has = (value) => value !== undefined && value !== null && String(value).trim() !== '';

// ¿Tiene los datos mínimos para enviar?
const complete = (channel, c) => {
    if (channel === 'telegram') return has(c.botToken);
    if (channel === 'whatsapp') return gateway.complete(c);
    if (channel === 'email') return has(c.host) && has(c.from);
    return false;
};

// Configuración lista para enviar (o null → usar la general).
function active(managerId, channel) {
    if (!managerId || !CHANNELS[channel]) return null;
    const row = st().one.get(Number(managerId), channel);
    if (!row || !row.enabled) return null;
    const config = parse(row.config);
    return complete(channel, config) ? config : null;
}

// Para la web: sin mostrar las claves.
function view(managerId) {
    const rows = st().all.all(Number(managerId));
    return Object.fromEntries(
        Object.entries(CHANNELS).map(([channel, fields]) => {
            const row = rows.find((r) => r.channel === channel);
            const config = parse(row?.config);
            const masked = fields.gateway ? (has(config.url) ? gateway.view(config) : gateway.view({ method: 'POST', encoding: 'json', url: '' })) : Object.fromEntries(
                Object.entries(fields).map(([key, spec]) => {
                    if (spec.secret) return [key, has(config[key]) ? MASK : ''];
                    if (spec.bool) return [key, Boolean(config[key])];
                    return [key, config[key] ?? ''];
                }),
            );
            return [channel, {
                enabled: Boolean(row?.enabled),
                configured: complete(channel, config),
                active: Boolean(row?.enabled) && complete(channel, config),
                updatedAt: row?.updated_at || null,
                config: masked,
            }];
        }),
    );
}

function save(managerId, channel, body = {}) {
    const fields = CHANNELS[channel];
    if (!fields) throw new HttpError(404, 'Canal desconocido');
    const previous = parse(st().one.get(Number(managerId), channel)?.config);
    const input = body.config && typeof body.config === 'object' ? body.config : {};
    const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
    if (fields.gateway) {
        // Apagado y sin URL: se guarda vacío (solo para recordar que está apagado).
        const config = !enabled && !has(input.url) ? {} : gateway.clean(input, has(previous.url) ? previous : null);
        st().put.run(Number(managerId), channel, enabled ? 1 : 0, JSON.stringify(config));
        return view(managerId);
    }
    const config = {};
    Object.entries(fields).forEach(([key, spec]) => {
        const value = input[key];
        if (spec.bool) config[key] = Boolean(value);
        // Clave enmascarada o vacía sin tocar: se conserva la guardada.
        else if (spec.secret && (value === undefined || value === MASK)) config[key] = previous[key] || '';
        else config[key] = String(value ?? '').trim().slice(0, spec.max);
    });
    if (channel === 'email') {
        const port = Number(config.port || 0);
        if (config.port && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new HttpError(400, 'Puerto SMTP no válido');
    }
    if (channel === 'whatsapp' && config.url && !/^https?:\/\//i.test(config.url)) {
        throw new HttpError(400, 'La dirección de la API de WhatsApp debe empezar con http:// o https://');
    }
    if (enabled && !complete(channel, config)) throw new HttpError(400, 'Faltan datos para activar este canal');
    st().put.run(Number(managerId), channel, enabled ? 1 : 0, JSON.stringify(config));
    return view(managerId);
}

function remove(managerId, channel) {
    if (!CHANNELS[channel]) throw new HttpError(404, 'Canal desconocido');
    st().del.run(Number(managerId), channel);
    return view(managerId);
}

module.exports = { CHANNELS, active, view, save, remove, MASK };
