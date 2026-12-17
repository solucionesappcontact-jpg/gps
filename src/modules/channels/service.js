const { exec } = require('child_process');
const db = require('../../database/database');
const config = require('../../config/env');
const xml = require('../../integrations/traccarXml');
const channelConfig = require('../../integrations/channelConfig');
const traccar = require('../../integrations/traccar');
const { HttpError } = require('../../utils/http');
const gateway = require('../../integrations/whatsappGateway');
const whatsappStore = require('./whatsappStore');

// ===================================================================
// CANALES DE NOTIFICACIÓN (se guardan en traccar.xml)
// ===================================================================
// Cada canal de la web corresponde a un "notificador" de Traccar:
//   WhatsApp → sms      (Traccar llama por HTTP a tu API de WhatsApp)
//   Email    → mail     (servidor SMTP)
//   Push     → firebase (cuenta de servicio de tu proyecto Firebase)
//   Telegram → telegram (bot)
// Traccar lee traccar.xml solo al arrancar: después de guardar hay que
// aplicar (reiniciar Traccar). Si no vuelve a arrancar, se restaura la copia.
// Las claves y contraseñas nunca se devuelven al navegador.
// ===================================================================

const SETTINGS_KEY = 'channels.restart';

const read = db.prepare('SELECT value FROM settings WHERE key = ?');
const upsert = db.prepare(`
    INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, CURRENT_TIMESTAMP, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
`);

const getState = () => {
    try {
        return JSON.parse(read.get(SETTINGS_KEY)?.value || '{}');
    } catch {
        return {};
    }
};
const setState = (state, userId) => upsert.run(SETTINGS_KEY, JSON.stringify(state), userId ?? null);

const types = (entries) =>
    String(entries['notificator.types'] || 'web')
        .split(',')
        .map((it) => it.trim())
        .filter(Boolean);

const has = (value) => value !== undefined && value !== null && String(value).trim() !== '';

// ---------- Definición de cada canal ----------
const CHANNELS = {
    whatsapp: {
        notificator: 'sms',
        label: 'WhatsApp',
        // Formulario tipo «Gateway SMS» (ver integrations/whatsappGateway.js).
        view(entries) {
            return {
                ...gateway.view(channelConfig.adminWhatsapp(entries)),
                configured: has(entries['sms.http.url']),
            };
        },
        changes(body, entries) {
            const config = gateway.clean(body, has(entries['sms.http.url']) ? channelConfig.adminWhatsapp(entries) : null);
            const changes = gateway.toTraccar(config);
            whatsappStore.set({ config, traccar: { url: changes['sms.http.url'], template: changes['sms.http.template'] } });
            return changes;
        },
    },
    email: {
        notificator: 'mail',
        label: 'Email',
        view(entries) {
            const ssl = entries['mail.smtp.ssl.enable'] === 'true';
            const tls = entries['mail.smtp.starttls.enable'] === 'true';
            return {
                host: entries['mail.smtp.host'] || '',
                port: entries['mail.smtp.port'] || '',
                security: ssl ? 'ssl' : tls ? 'starttls' : 'none',
                username: entries['mail.smtp.username'] || '',
                from: entries['mail.smtp.from'] || '',
                fromName: entries['mail.smtp.fromName'] || '',
                passwordSet: has(entries['mail.smtp.password']),
                configured: has(entries['mail.smtp.host']),
            };
        },
        changes(body, entries) {
            const host = String(body.host ?? entries['mail.smtp.host'] ?? '').trim();
            if (!/^[a-z0-9.-]+$/i.test(host)) throw new HttpError(400, 'Servidor SMTP no válido (ej. smtp.gmail.com)');
            const port = Number(body.port ?? entries['mail.smtp.port'] ?? 587);
            if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Puerto no válido');
            const from = String(body.from ?? entries['mail.smtp.from'] ?? '').trim();
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) throw new HttpError(400, 'El remitente debe ser un email');
            const security = body.security || (port === 465 ? 'ssl' : 'starttls');
            const changes = {
                'mail.smtp.host': host,
                'mail.smtp.port': String(port),
                'mail.smtp.ssl.enable': security === 'ssl' ? 'true' : null,
                'mail.smtp.starttls.enable': security === 'starttls' ? 'true' : null,
                'mail.smtp.from': from,
                'mail.smtp.fromName': has(body.fromName) ? String(body.fromName).trim() : body.fromName === '' ? null : undefined,
                'mail.smtp.username': has(body.username) ? String(body.username).trim() : body.username === '' ? null : undefined,
            };
            if (has(body.password)) changes['mail.smtp.password'] = String(body.password);
            Object.keys(changes).forEach((key) => changes[key] === undefined && delete changes[key]);
            return changes;
        },
    },
    push: {
        notificator: 'firebase',
        label: 'Push (app)',
        view(entries) {
            let account = null;
            try {
                account = JSON.parse(entries['notificator.firebase.serviceAccount'] || 'null');
            } catch {
                account = null;
            }
            return {
                projectId: account?.project_id || '',
                clientEmail: account?.client_email || '',
                configured: Boolean(account?.private_key),
            };
        },
        changes(body) {
            if (!has(body.serviceAccount)) return {};
            let account;
            try {
                account = typeof body.serviceAccount === 'string' ? JSON.parse(body.serviceAccount) : body.serviceAccount;
            } catch {
                throw new HttpError(400, 'El archivo no es un JSON válido');
            }
            if (account?.type !== 'service_account' || !account.private_key || !account.client_email || !account.project_id) {
                throw new HttpError(400, 'Ese JSON no es una cuenta de servicio de Firebase (Configuración del proyecto → Cuentas de servicio → Generar clave privada)');
            }
            return { 'notificator.firebase.serviceAccount': JSON.stringify(account) };
        },
    },
    telegram: {
        notificator: 'telegram',
        label: 'Telegram',
        view(entries) {
            return {
                chatId: entries['notificator.telegram.chatId'] || '',
                sendLocation: entries['notificator.telegram.sendLocation'] === 'true',
                keySet: has(entries['notificator.telegram.key']),
                configured: has(entries['notificator.telegram.key']),
            };
        },
        changes(body, entries) {
            const changes = {};
            if (has(body.key)) {
                if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(String(body.key).trim())) throw new HttpError(400, 'El token del bot no es válido (ej. 123456:ABC-…)');
                changes['notificator.telegram.key'] = String(body.key).trim();
            } else if (!has(entries['notificator.telegram.key'])) {
                throw new HttpError(400, 'Falta el token del bot de Telegram');
            }
            if ('chatId' in body) changes['notificator.telegram.chatId'] = has(body.chatId) ? String(body.chatId).trim() : null;
            if ('sendLocation' in body) changes['notificator.telegram.sendLocation'] = body.sendLocation ? 'true' : null;
            return changes;
        },
    },
};

function view() {
    const fileState = xml.status();
    let entries = {};
    let error = null;
    if (fileState.readable) {
        try {
            entries = xml.readEntries();
        } catch (e) {
            error = e.message;
        }
    }
    const enabled = types(entries);
    const channels = {};
    Object.entries(CHANNELS).forEach(([id, spec]) => {
        channels[id] = { id, label: spec.label, notificator: spec.notificator, enabled: enabled.includes(spec.notificator), ...spec.view(entries) };
    });
    const state = getState();
    // Canales que la API (Parqueo Seguro, SOS, Rutas) ya puede usar.
    return { file: fileState, error, channels, restart: state, api: channelConfig.enabledChannels() };
}

function save(id, body, user) {
    const spec = CHANNELS[id];
    if (!spec) throw new HttpError(404, 'Canal desconocido');
    const entries = xml.readEntries();
    const changes = body?.enabled === false && !body?.configure ? {} : spec.changes(body || {}, entries);
    const list = types(entries);
    if (!list.includes('web')) list.unshift('web');
    const on = body?.enabled !== false;
    const nextTypes = on ? [...new Set([...list, spec.notificator])] : list.filter((it) => it !== spec.notificator);
    changes['notificator.types'] = nextTypes.join(',');
    const copy = xml.write(changes);
    channelConfig.invalidate(); // la API usa la misma configuración
    if (copy) {
        const state = getState();
        // La copia a restaurar es la de ANTES del primer cambio sin aplicar.
        setState({ ...state, pending: true, backup: state.pending ? state.backup : copy, changedAt: new Date().toISOString(), status: 'pending' }, user.id);
    }
    return view();
}

// Ajustes de traccar.xml que necesitan las alertas (ver profiles).
function saveSettings(changes, user) {
    const copy = xml.write(changes);
    channelConfig.invalidate(); // la API usa la misma configuración
    if (copy) {
        const state = getState();
        setState({ ...state, pending: true, backup: state.pending ? state.backup : copy, changedAt: new Date().toISOString(), status: 'pending' }, user.id);
    }
    return view();
}

const run = (command) =>
    new Promise((resolve) => {
        exec(command, { timeout: 60_000 }, (error, stdout, stderr) => {
            resolve({ ok: !error, output: String(stderr || stdout || error?.message || '').trim().slice(0, 500) });
        });
    });

const waitForTraccar = async (seconds) => {
    // Espera un momento a que se detenga antes de preguntar.
    await new Promise((r) => setTimeout(r, 3000));
    const until = Date.now() + seconds * 1000;
    while (Date.now() < until) {
        if (await traccar.ping().catch(() => false)) return true;
        await new Promise((r) => setTimeout(r, 3000));
    }
    return false;
};

let applying = false;

// Reinicia Traccar en segundo plano. El navegador consulta GET /channels.
function apply(user) {
    if (applying) throw new HttpError(409, 'Ya se está aplicando, espera un momento');
    const state = getState();
    applying = true;
    setState({ ...state, status: 'restarting', startedAt: new Date().toISOString(), message: null }, user.id);
    (async () => {
        const { restartCommand, restartTimeout } = config.traccarConfig;
        const restarted = await run(restartCommand);
        const up = restarted.ok && (await waitForTraccar(restartTimeout));
        if (up) {
            setState({ pending: false, backup: null, status: 'ok', finishedAt: new Date().toISOString(), message: 'Traccar reinició con la nueva configuración' }, user.id);
            return;
        }
        // No arrancó: se vuelve a la copia anterior.
        xml.restore(state.backup);
        channelConfig.invalidate();
        await run(restartCommand);
        const back = await waitForTraccar(restartTimeout);
        setState(
            {
                pending: false,
                backup: null,
                status: 'rolledBack',
                finishedAt: new Date().toISOString(),
                message: restarted.ok
                    ? `Traccar no volvió a responder con la nueva configuración; se restauró la anterior${back ? ' y ya está funcionando' : ' (revisa el servidor)'}.`
                    : `No se pudo reiniciar Traccar: ${restarted.output}`,
            },
            user.id,
        );
    })()
        .catch((error) => setState({ ...getState(), status: 'error', message: error.message }, user.id))
        .finally(() => {
            applying = false;
        });
    return view();
}

async function test(id, auth) {
    const spec = CHANNELS[id];
    if (!spec) throw new HttpError(404, 'Canal desconocido');
    try {
        await traccar.testNotificator(auth, spec.notificator);
    } catch (error) {
        throw new HttpError(502, `Traccar no pudo enviar la prueba por ${spec.label}: ${String(error.message).slice(0, 300)}`);
    }
    return { sent: true };
}

// Prueba directa de WhatsApp (admin: tenant null; gerente: su id).
async function sendWhatsappTest(phone, tenant) {
    const number = String(phone || '').replace(/[^\d+]/g, '');
    if (number.replace(/\D/g, '').length < 7) throw new HttpError(400, 'Escribe un número válido (ej. 593991234567)');
    const { config } = channelConfig.whatsapp(tenant);
    if (!gateway.complete(config)) throw new HttpError(409, 'Primero guarda la configuración de WhatsApp');
    // eslint-disable-next-line global-require
    const sender = require('../../outbox/channels/whatsapp');
    try {
        await sender.send(number, { text: '✅ Mensaje de prueba: tu WhatsApp ya envía las alertas.', tenant });
    } catch (error) {
        throw new HttpError(502, `No se pudo enviar: ${String(error.message).slice(0, 250)}`);
    }
    return { ok: true, to: number };
}

module.exports = { view, save, saveSettings, apply, test, sendWhatsappTest };
