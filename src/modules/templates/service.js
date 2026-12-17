const crypto = require('crypto');
const config = require('../../config/env');
const xml = require('../../integrations/traccarXml');
const traccar = require('../../integrations/traccar');
const branding = require('../branding/service');
const { HttpError, toId } = require('../../utils/http');
const { escapeHtml } = require('../../utils/format');
const { serverTimeZone } = require('../../utils/serverTime');
const store = require('./store');
const mailer = require('./mailer');
const files = require('./traccarFiles');
const render = require('./render');
const messages = require('./messages');
const membership = require('../tenants/membership');
const { EMAIL, SHORT, SHORT_DESC, SHORT_VARS, COMMAND, ROUTE } = require('./defaults');

// ===================================================================
// PLANTILLAS (Configuración → Plantillas)
// ===================================================================
// 1. Correos que envía esta API con el diseño de la marca (logo, color).
// 2. Mensajes cortos de Traccar (SMS/WhatsApp, Telegram, Push) en español.
// 3. Mensajes de comandos (SOS, Parqueo Seguro) y 4. alertas de rutas.
// Además: recuperación de contraseña propia y avisos de vencimiento.
// ===================================================================

const DAY = 86_400_000;
const PASSWORD_TTL_MS = 60 * 60 * 1000;

// ---------- Utilidades ----------
const companyName = messages.companyName;

// Zona horaria del servidor (Configuración → Servidor → Preferencias), o la del .env.
const zoned = (date = new Date()) => {
    const timeZone = serverTimeZone();
    const p = Object.fromEntries(
        new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
            .formatToParts(date)
            .map((x) => [x.type, x.value]),
    );
    return { hour: Number(p.hour), day: `${p.year}-${p.month}-${p.day}`, local: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`, timeZone };
};

const formatDate = (value, withTime = false) => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString(config.locale, { timeZone: serverTimeZone(), dateStyle: 'short', ...(withTime ? { timeStyle: 'short' } : {}) });
};

const daysText = (days) => (days === 1 ? '1 día' : `${days} días`);

const cleanUrl = (value) => {
    try {
        const url = new URL(String(value || '').trim());
        if (!['http:', 'https:'].includes(url.protocol)) return '';
        return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    } catch {
        return '';
    }
};

const requestHost = (req) => String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim().toLowerCase();

// Origen del navegador SOLO si coincide con el dominio de la petición
// (así nadie puede hacer que un correo apunte a otro sitio).
function trustedOrigin(req) {
    if (!req) return '';
    const candidate = req.get('origin') || req.get('referer') || '';
    try {
        const url = new URL(candidate);
        if (['http:', 'https:'].includes(url.protocol) && url.host.toLowerCase() === requestHost(req)) return url.origin;
    } catch {
        // sin origen válido
    }
    return '';
}

// Dirección pública de la plataforma (para los enlaces de los correos).
function webUrl(req) {
    const saved = cleanUrl(store.getSettings().webUrl);
    if (saved) return saved;
    try {
        const fromXml = cleanUrl(xml.status().readable ? xml.readEntries()['web.url'] : '');
        if (fromXml) return fromXml;
    } catch {
        // sin traccar.xml
    }
    return trustedOrigin(req);
}

const assetUrl = (relative, base) => {
    if (!relative) return null;
    if (/^https?:\/\//.test(relative)) return relative;
    if (config.publicApiUrl) return `${config.publicApiUrl}/${relative}`;
    return base ? `${base}/platform-api/${relative}` : null;
};

// Marca para el correo: nombre, color, logo y contacto.
// managerId: la marca del gerente (Mi empresa) encima de la general.
function brand(req, managerId = null) {
    const b = branding.effective(managerId || null);
    const color = render.normalizeColor(b.colors?.primary);
    const light = render.isLight(color);
    const base = webUrl(req);
    const pick = (...list) => list.find(Boolean) || null;
    const onBand = light ? pick(b.logos?.login?.light, b.logos?.sidebarExpanded?.light) : pick(b.logos?.login?.dark, b.logos?.sidebarExpanded?.dark);
    const other = light ? pick(b.logos?.login?.dark, b.logos?.sidebarExpanded?.dark) : pick(b.logos?.login?.light, b.logos?.sidebarExpanded?.light);
    const logoPath = onBand || other;
    return {
        name: companyName(managerId),
        color,
        logo: logoPath && assetUrl(logoPath, base) ? { url: assetUrl(logoPath, base), boxed: !onBand && !light } : null,
        website: b.contact?.website || '',
        whatsapp: b.contact?.whatsapp || '',
    };
}

// ---------- Correos ----------
function renderEmail(id, data, vars, req, brandInfo = null, managerId = null) {
    const b = brandInfo || brand(req, managerId);
    const all = { company: b.name, ...vars };
    const heading = render.renderPlain(data.heading, all).replace(/\*\*/g, '');
    const subject = render.renderPlain(data.subject, all).replace(/\*\*/g, '').replace(/\s+/g, ' ');
    const plainBody = render.emailPlain(data.body, all);
    const buttonText = render.renderPlain(data.button, all);
    const button = buttonText && all.link ? { text: buttonText, url: escapeHtml(all.link) } : null;
    const html = render.emailLayout({
        brand: b,
        preheader: plainBody.split('\n').find((l) => l.trim() && !/^hola\b/i.test(l.trim())) || heading,
        heading,
        bodyHtml: render.emailBody(data.body, all),
        button,
    });
    const text = [heading, '', plainBody, '', button ? `${buttonText}: ${all.link}` : '', '', `— ${b.name}`].join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return { subject, html, text };
}

const sampleVars = (list) => Object.fromEntries((list || []).map((v) => [v.name, v.sample]));

// managerId: gerente del destinatario → su plantilla, su marca y su correo (si los tiene).
async function sendTemplate(id, to, vars, req, attachments, managerId = null) {
    const message = renderEmail(id, store.get('email', id, managerId), vars, req, null, managerId);
    await mailer.send({ to, ...message, attachments, tenant: managerId });
    return { sent: true, to };
}

// ---------- Correo del reporte programado → Traccar ----------
function scheduledReportVelocity(data) {
    const b = brand(null);
    const vars = {
        user: render.expr('$!{user.name}'),
        date: render.expr("$dateTool.format('dd/MM/yyyy HH:mm', $dateTool.getDate(), $locale, $timezone)"),
        link: render.expr('${webUrl}${reportUrl}'),
    };
    const message = renderEmail('scheduledReport', data, vars, null, b);
    // Asunto: partes literales en comillas simples (Velocity no las interpreta).
    const parts = [];
    let joined = '';
    message.subject.split(/([\s\S]*?)/).forEach((part) => {
        if (!part) return;
        if (part.startsWith('')) {
            joined += part.slice(1, -1);
        } else {
            const name = `$vzS${parts.length}`;
            parts.push(`#set(${name} = ${render.velocitySingle(part)})`);
            joined += `\${${name.slice(1)}}`;
        }
    });
    parts.push(`#set($subject = "${joined}")`);
    return {
        subjectParts: parts,
        digest: '#set($digest = "$subject: ${webUrl}${reportUrl}")',
        html: render.joinVelocity(message.html),
    };
}

// ---------- Vista del módulo ----------
const shortVars = (names) => names.map((n) => SHORT_VARS[n]).filter(Boolean);

// Lo que un gerente puede personalizar: correos, mensajes de comandos y
// alertas de rutas.
const MANAGER_KINDS = ['email', 'command', 'route'];
const managerCan = (kind) => MANAGER_KINDS.includes(kind);

// Vista para un gerente: solo sus plantillas (lo «de fábrica» es la del administrador).
function managerView(req, managerId) {
    const custom = store.customized(managerId);
    const item = (kind, id, spec) => ({
        id,
        name: spec.name,
        description: spec.description || '',
        icon: spec.icon || null,
        vars: spec.vars,
        defaults: store.get(kind, id),
        data: store.get(kind, id, managerId),
        customized: Boolean(custom[`${kind}:${id}`]),
        updatedAt: custom[`${kind}:${id}`] || null,
    });
    return {
        scope: 'manager',
        status: mailer.status(managerId),
        webUrl: webUrl(req),
        brand: (({ name, color, logo }) => ({ name, color, logoUrl: logo?.url || null }))(brand(req, managerId)),
        email: Object.entries(EMAIL).filter(([id]) => managerCan('email', id)).map(([id, spec]) => item('email', id, spec)),
        command: Object.entries(COMMAND).map(([id, spec]) => item('command', id, spec)),
        route: Object.entries(ROUTE).map(([id, spec]) => item('route', id, spec)),
    };
}

function view(req, managerId = null) {
    if (managerId) return managerView(req, managerId);
    const settings = store.getSettings();
    // La primera vez que el administrador entra se recuerda la dirección de la web.
    if (!settings.webUrl) {
        const origin = trustedOrigin(req);
        if (origin) store.setSettings({ webUrl: origin }, req.user?.id);
    }
    const custom = store.customized();
    const fileInfo = files.info();
    const item = (kind, id, spec) => ({
        id,
        name: spec.name,
        description: spec.description || '',
        icon: spec.icon || null,
        vars: spec.vars,
        defaults: store.defaultsOf(kind, id),
        data: store.get(kind, id),
        customized: Boolean(custom[`${kind}:${id}`]),
        updatedAt: custom[`${kind}:${id}`] || null,
    });
    const z = zoned();
    const state = store.getState();
    return {
        scope: 'admin',
        status: mailer.status(),
        settings: store.getSettings(),
        webUrl: webUrl(req),
        server: { now: new Date().toISOString(), local: z.local, timeZone: z.timeZone },
        brand: (({ name, color, logo }) => ({ name, color, logoUrl: logo?.url || null }))(brand(req)),
        email: Object.entries(EMAIL).map(([id, spec]) => item('email', id, spec)),
        short: {
            dir: fileInfo.dir,
            folder: fileInfo.folder,
            layout: fileInfo.layout,
            writable: fileInfo.writable,
            // Instalación Docker sobre un Traccar existente: el arreglo es plantillas.sh.
            docker: process.env.VZ_INSTALL_MODE === 'docker-existente',
            items: Object.entries(SHORT).map(([id, spec]) => ({
                ...item('short', id, { ...spec, vars: shortVars(spec.vars) }),
                description: SHORT_DESC[id] || '',
                event: spec.event,
                file: files.shortState(id),
            })),
        },
        scheduledReport: { applied: fileInfo.layout === 'notifications' && files.shortState('scheduledReport').applied, supported: fileInfo.layout === 'notifications' },
        command: Object.entries(COMMAND).map(([id, spec]) => item('command', id, spec)),
        route: Object.entries(ROUTE).map(([id, spec]) => item('route', id, spec)),
        expiry: { lastRun: state.expiryLastRun || null, lastResult: state.expiryLastResult || null },
    };
}

const assertKind = (kind, id) => {
    if (!store.spec(kind, id)) throw new HttpError(404, 'Plantilla no encontrada');
};

function save(kind, id, body, user, managerId = null) {
    assertKind(kind, id);
    if (managerId) {
        if (!managerCan(kind, id)) throw new HttpError(403, 'Esta plantilla solo la cambia el administrador');
        const data = { ...store.get(kind, id, managerId), ...body };
        if (!String(data.body || '').trim()) throw new HttpError(400, 'El texto de la plantilla no puede quedar vacío');
        if (kind === 'email' && !String(data.subject || '').trim()) throw new HttpError(400, 'Falta el asunto del correo');
        return { data: store.save(kind, id, body, user?.id, managerId), traccar: null };
    }
    const data = { ...store.get(kind, id), ...body };
    if (!String(data.body || '').trim()) throw new HttpError(400, 'El texto de la plantilla no puede quedar vacío');
    if (kind === 'email' && !String(data.subject || '').trim()) throw new HttpError(400, 'Falta el asunto del correo');
    let traccarResult = null;
    if (kind === 'short') {
        // Primero el archivo de Traccar: si no se puede escribir, no se guarda.
        files.writeShort(id, SHORT[id], data.body, companyName());
        traccarResult = { applied: true };
    }
    const saved = store.save(kind, id, body, user?.id);
    if (kind === 'email' && id === 'scheduledReport') {
        try {
            files.writeScheduledReport(scheduledReportVelocity(saved));
            traccarResult = { applied: true };
        } catch (error) {
            traccarResult = { applied: false, message: error.message };
        }
    }
    return { data: saved, traccar: traccarResult };
}

function restore(kind, id, managerId = null) {
    assertKind(kind, id);
    if (managerId) {
        if (!managerCan(kind, id)) throw new HttpError(403, 'Esta plantilla solo la cambia el administrador');
        store.remove(kind, id, managerId);
        return { data: store.get(kind, id, managerId), traccar: null };
    }
    let traccarResult = null;
    if (kind === 'short') traccarResult = files.restoreShort(id);
    store.remove(kind, id);
    if (kind === 'email' && id === 'scheduledReport') {
        try {
            traccarResult = files.restoreShort('scheduledReport');
        } catch (error) {
            traccarResult = { restored: false, message: error.message };
        }
    }
    return { data: store.get(kind, id), traccar: traccarResult };
}

function preview(kind, id, data, req, managerId = null) {
    assertKind(kind, id);
    if (managerId && !managerCan(kind, id)) throw new HttpError(403, 'Esta plantilla solo la cambia el administrador');
    const spec = store.spec(kind, id);
    const merged = { ...store.get(kind, id, managerId), ...store.FIELDS[kind] && Object.fromEntries(Object.keys(store.FIELDS[kind]).filter((f) => typeof data?.[f] === 'string').map((f) => [f, data[f]])) };
    if (kind === 'email') {
        const vars = { ...sampleVars(spec.vars), link: webUrl(req) || 'https://rastreo.ejemplo.com' };
        return renderEmail(id, merged, vars, req, null, managerId);
    }
    if (kind === 'short') {
        const vars = { ...sampleVars(shortVars(spec.vars)), event: spec.event, company: companyName() };
        return { text: render.renderPlain(merged.body, vars) };
    }
    const vars = { ...sampleVars(spec.vars), company: companyName(managerId) };
    return {
        title: render.renderPlain(merged.title, vars),
        message: render.renderPlain(merged.message, vars),
        telegram: render.renderTelegram(merged.body, vars),
        whatsapp: render.renderPlain(merged.body, vars),
    };
}

async function testEmail(id, data, req, managerId = null) {
    assertKind('email', id);
    const to = req.user?.email;
    if (!mailer.validEmail(to)) throw new HttpError(400, 'Tu usuario no tiene un correo válido para recibir la prueba');
    const message = preview('email', id, data, req, managerId);
    await mailer.send({ to, ...message, subject: `[Prueba] ${message.subject}`, tenant: managerId });
    return { sent: true, to };
}

function saveSettings(body, user) {
    const current = store.getSettings();
    const next = {};
    if ('webUrl' in (body || {})) {
        const url = String(body.webUrl || '').trim();
        if (url && !cleanUrl(url)) throw new HttpError(400, 'La dirección de la plataforma no es válida (ej. https://rastreo.tuempresa.com)');
        next.webUrl = cleanUrl(url);
    }
    if (body?.expiry) {
        const e = body.expiry;
        const hour = Number(e.hour ?? current.expiry.hour);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new HttpError(400, 'Hora no válida');
        const days = [...new Set((Array.isArray(e.days) ? e.days : current.expiry.days).map(Number))]
            .filter((d) => Number.isInteger(d) && d >= 1 && d <= 90)
            .sort((a, b) => b - a)
            .slice(0, 6);
        if (!days.length) throw new HttpError(400, 'Elige al menos un día de aviso (entre 1 y 90)');
        next.expiry = { user: e.user ?? current.expiry.user, device: e.device ?? current.expiry.device, hour, days };
        next.expiry.user = Boolean(next.expiry.user);
        next.expiry.device = Boolean(next.expiry.device);
    }
    return store.setSettings(next, user?.id);
}

// ===================================================================
// LÍMITES DE USO (en memoria)
// ===================================================================
function limiter(max, windowMs) {
    const hits = new Map();
    return (key) => {
        const now = Date.now();
        const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
        if (list.length >= max) {
            hits.set(key, list);
            return false;
        }
        list.push(now);
        hits.set(key, list);
        if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
        return true;
    };
}
const limits = {
    forgot: limiter(5, 15 * 60_000),
    forgotEmail: limiter(3, 15 * 60_000),
    reset: limiter(10, 15 * 60_000),
    registered: limiter(5, 60 * 60_000),
    share: limiter(20, 60 * 60_000),
    created: limiter(60, 60 * 60_000),
};
const ipOf = (req) => req.ip || req.socket?.remoteAddress || 'x';

const findUserByEmail = async (email) => {
    const target = String(email || '').trim().toLowerCase();
    if (!target) return null;
    const users = (await traccar.asService('/api/users')) || [];
    return { user: users.find((u) => String(u.email || '').trim().toLowerCase() === target) || null, users };
};

// ===================================================================
// RECUPERAR CONTRASEÑA (flujo propio)
// ===================================================================
const hash = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const db = () => require('../../database/database'); // eslint-disable-line global-require

async function forgot(email, req) {
    if (!mailer.status().smtpConfigured) throw new HttpError(409, 'El correo no está configurado');
    const clean = String(email || '').trim().toLowerCase();
    if (!mailer.validEmail(clean)) throw new HttpError(400, 'Escribe un correo válido');
    // Siempre la misma respuesta: no se revela si el correo existe.
    if (!limits.forgot(ipOf(req)) || !limits.forgotEmail(clean)) return { ok: true };
    const base = webUrl(req);
    if (!base) {
        console.warn('[PLANTILLAS] Recuperar contraseña: falta la dirección de la plataforma (Configuración → Plantillas).');
        return { ok: true };
    }
    let found = null;
    try {
        found = (await findUserByEmail(clean)).user;
    } catch (error) {
        console.error('[PLANTILLAS] Recuperar contraseña:', error.message);
        return { ok: true };
    }
    if (!found || found.disabled || found.temporary) return { ok: true };
    const token = crypto.randomBytes(32).toString('base64url');
    const d = db();
    d.prepare('DELETE FROM password_tokens WHERE expires_at < ? OR used_at IS NOT NULL').run(Date.now());
    d.prepare('INSERT INTO password_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hash(token), found.id, Date.now() + PASSWORD_TTL_MS);
    const link = `${base}/reset-password?vztoken=${encodeURIComponent(token)}`;
    // En segundo plano: la respuesta tarda lo mismo exista o no el usuario.
    membership
        .managerOfAsync(found.id)
        .catch(() => null)
        .then((managerId) => sendTemplate('passwordReset', found.email, { user: found.name || found.email, email: found.email, expiresIn: '1 hora', link }, req, undefined, managerId))
        .catch((error) =>
        console.error('[PLANTILLAS] No se pudo enviar el correo de recuperación:', error.message),
    );
    return { ok: true };
}

const tokenRow = (token) => {
    if (!token || String(token).length > 200) return null;
    const row = db().prepare('SELECT * FROM password_tokens WHERE token_hash = ?').get(hash(token));
    if (!row || row.used_at || row.expires_at < Date.now()) return null;
    return row;
};

const checkToken = (token) => ({ valid: Boolean(tokenRow(token)) });

async function resetPassword({ token, password }, req) {
    if (!limits.reset(ipOf(req))) throw new HttpError(429, 'Demasiados intentos. Espera unos minutos.');
    const pass = String(password || '');
    if (pass.length < 6 || pass.length > 128) throw new HttpError(400, 'La contraseña debe tener al menos 6 caracteres');
    const row = tokenRow(token);
    if (!row) throw new HttpError(400, 'El enlace no es válido o ya venció. Pide uno nuevo.');
    // Se marca usado antes de llamar a Traccar (un enlace = un solo uso).
    const claimed = db().prepare('UPDATE password_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').run(Date.now(), row.token_hash).changes;
    if (!claimed) throw new HttpError(400, 'El enlace no es válido o ya venció. Pide uno nuevo.');
    try {
        const user = await traccar.getUser(row.user_id);
        if (!user || user.disabled) throw new HttpError(400, 'La cuenta no está disponible');
        await traccar.asService(`/api/users/${row.user_id}`, { method: 'PUT', json: { ...user, password: pass } });
    } catch (error) {
        db().prepare('UPDATE password_tokens SET used_at = NULL WHERE token_hash = ?').run(row.token_hash);
        throw error instanceof HttpError && error.status < 500 ? error : new HttpError(502, 'No se pudo cambiar la contraseña, intenta de nuevo');
    }
    db().prepare('DELETE FROM password_tokens WHERE user_id = ?').run(row.user_id);
    // Cierra las sesiones que el usuario tenía abiertas con la contraseña anterior.
    require('../sessions/service').bumpEpoch(row.user_id, row.user_id); // eslint-disable-line global-require
    return { ok: true };
}

// ===================================================================
// ENVÍOS DESDE LA WEB
// ===================================================================
async function sendAccountCreated({ userId, password }, req) {
    const id = toId(userId, 'userId');
    const ownMail = membership.isManager(req.user) && mailer.status(req.user.id).smtpConfigured;
    if (!mailer.status().smtpConfigured && !ownMail) throw new HttpError(409, 'El correo no está configurado');
    if (!limits.created(`u${req.user.id}`)) throw new HttpError(429, 'Demasiados correos enviados. Espera un momento.');
    if (!req.user.administrator) {
        const visible = (await traccar.getVisibleUsers(req.traccarAuth).catch(() => [])) || [];
        if (!visible.some((u) => u.id === id) || id === req.user.id) throw new HttpError(403, 'No administras ese usuario');
    }
    const user = await traccar.getUser(id);
    if (!user?.email || !mailer.validEmail(user.email)) throw new HttpError(400, 'El usuario no tiene un correo válido');
    const pass = typeof password === 'string' && password ? password.slice(0, 128) : '';
    const base = webUrl(req);
    // Lo creó un gerente: va con su marca, su plantilla y su correo.
    const managerId = membership.isManager(req.user) ? req.user.id : await membership.managerOfAsync(user.id).catch(() => null);
    if (membership.isManager(req.user)) membership.remember(user.id, req.user.id);
    return sendTemplate('accountCreated', user.email, { user: user.name || user.email, email: user.email, password: pass, link: base ? `${base}/` : '' }, req, undefined, managerId);
}

async function sendRegistered({ email }, req) {
    const clean = String(email || '').trim().toLowerCase();
    if (!mailer.validEmail(clean)) throw new HttpError(400, 'Correo no válido');
    if (!mailer.status().smtpConfigured || !limits.registered(ipOf(req))) return { ok: true };
    try {
        const { user, users } = await findUserByEmail(clean);
        if (!user || user.administrator || user.disabled) return { ok: true };
        // "Reciente": está entre las últimas cuentas creadas y aún no se le dio la bienvenida.
        const maxId = Math.max(...users.map((u) => Number(u.id) || 0));
        if (user.id < maxId - 5) return { ok: true };
        if (!store.mark(`welcome:${user.id}`)) return { ok: true };
        const base = webUrl(req);
        const managerId = await membership.managerOfAsync(user.id).catch(() => null);
        await sendTemplate('registered', user.email, { user: user.name || user.email, email: user.email, link: base ? `${base}/` : '' }, req, undefined, managerId).catch((error) => {
            console.error('[PLANTILLAS] Bienvenida:', error.message);
        });
    } catch (error) {
        console.error('[PLANTILLAS] Bienvenida:', error.message);
    }
    return { ok: true };
}

async function sendShare({ to, link, deviceId, until, message }, req) {
    if (!mailer.status().smtpConfigured && !mailer.status(membership.managerOf(req.user.id)).smtpConfigured) {
        throw new HttpError(409, 'El correo no está configurado');
    }
    if (!mailer.validEmail(to)) throw new HttpError(400, 'Escribe un correo válido');
    const id = toId(deviceId, 'deviceId');
    let url;
    try {
        url = new URL(String(link || ''));
    } catch {
        throw new HttpError(400, 'Enlace no válido');
    }
    const allowedHosts = [requestHost(req), (() => { try { return new URL(webUrl(req)).host; } catch { return ''; } })()].filter(Boolean);
    if (!['http:', 'https:'].includes(url.protocol) || !url.searchParams.get('token') || !allowedHosts.includes(url.host.toLowerCase())) {
        throw new HttpError(400, 'Solo se pueden enviar enlaces de esta plataforma');
    }
    const device = await traccar.getDeviceForUser(req.traccarAuth, id);
    if (!device) throw new HttpError(404, 'No tienes acceso a ese vehículo');
    if (!limits.share(`u${req.user.id}`)) throw new HttpError(429, 'Enviaste muchos correos seguidos. Espera un momento.');
    const untilDate = until ? formatDate(until, true) : '';
    return sendTemplate('share', String(to).trim(), {
        sender: req.user.name || req.user.email || 'Un usuario',
        vehicle: device.name || device.uniqueId,
        until: untilDate,
        message: String(message || '').trim().slice(0, 500),
        link: url.toString(),
    }, req, undefined, await membership.managerOfAsync(req.user.id).catch(() => null));
}

// ===================================================================
// AVISOS DE VENCIMIENTO (cuentas y dispositivos)
// ===================================================================
// Una vez al día, a la hora elegida. Por cada umbral (ej. 7, 3 y 1 días)
// se envía UN correo: se guarda una marca con la fecha de vencimiento, así
// si se renueva (cambia la fecha) los avisos vuelven a empezar.
const thresholdFor = (days, list) => {
    const sorted = [...list].sort((a, b) => a - b);
    return sorted.find((t) => days <= t) ?? null;
};

async function runExpiry({ now = new Date() } = {}) {
    const settings = store.getSettings();
    const { expiry } = settings;
    // skipped: usuarios a los que tocaba avisar pero cuyo «correo» en Traccar
    // no es una dirección válida (no se puede enviar; se reintenta al corregirlo).
    const result = { users: 0, devices: 0, errors: [], skipped: [] };
    const skip = (user) => {
        const label = user.name ? `${user.name} (${user.email || 'sin correo'})` : user.email || `usuario ${user.id}`;
        if (!result.skipped.includes(label)) result.skipped.push(label);
    };
    if (!mailer.status().smtpConfigured) {
        result.errors.push('El correo no está configurado');
        return result;
    }
    const base = webUrl(null);
    const link = base ? `${base}/` : '';
    const pending = (exp) => {
        const time = new Date(exp).getTime();
        if (!Number.isFinite(time) || time <= now.getTime()) return null;
        const days = Math.ceil((time - now.getTime()) / DAY);
        const t = thresholdFor(days, expiry.days);
        return t === null ? null : { days, t, stamp: new Date(time).toISOString() };
    };
    const markAll = (prefix, t) => expiry.days.filter((d) => d >= t).forEach((d) => store.mark(`${prefix}:${d}`));

    if (expiry.user) {
        const users = (await traccar.asService('/api/users')) || [];
        for (const user of users) {
            const p = user.expirationTime && !user.disabled ? pending(user.expirationTime) : null;
            if (!p) continue;
            if (!mailer.validEmail(user.email)) {
                skip(user);
                continue;
            }
            const prefix = `exp:user:${user.id}:${p.stamp}`;
            if (store.marked(`${prefix}:${p.t}`)) continue;
            try {
                const managerId = await membership.managerOfAsync(user.id).catch(() => null);
                await sendTemplate('userExpiration', user.email, { user: user.name || user.email, email: user.email, expiration: formatDate(user.expirationTime), daysText: daysText(p.days), link }, null, undefined, managerId);
                markAll(prefix, p.t);
                result.users += 1;
            } catch (error) {
                result.errors.push(`${user.email}: ${error.message}`);
            }
        }
    }
    if (expiry.device) {
        const devices = (await traccar.asService('/api/devices?all=true')) || [];
        for (const device of devices) {
            const p = device.expirationTime && !device.disabled ? pending(device.expirationTime) : null;
            if (!p) continue;
            const users = ((await traccar.getDeviceUsers(device.id).catch(() => [])) || []).filter((u) => !u.disabled && !u.administrator);
            for (const user of users) {
                if (!mailer.validEmail(user.email)) {
                    skip(user);
                    continue;
                }
                const prefix = `exp:device:${device.id}:${user.id}:${p.stamp}`;
                if (store.marked(`${prefix}:${p.t}`)) continue;
                try {
                    const managerId = await membership.managerOfAsync(user.id).catch(() => null);
                    await sendTemplate('deviceExpiration', user.email, { user: user.name || user.email, vehicle: device.name || device.uniqueId, expiration: formatDate(device.expirationTime), daysText: daysText(p.days), link }, null, undefined, managerId);
                    markAll(prefix, p.t);
                    result.devices += 1;
                } catch (error) {
                    result.errors.push(`${user.email}: ${error.message}`);
                }
            }
        }
    }
    return result;
}

let running = false;
async function runExpiryAndSave(trigger) {
    if (running) throw new HttpError(409, 'Ya se están revisando los vencimientos');
    running = true;
    try {
        const result = await runExpiry();
        store.setState({ expiryLastRun: new Date().toISOString(), expiryLastResult: { ...result, trigger, errors: result.errors.slice(0, 10), skipped: result.skipped.slice(0, 10) } });
        return result;
    } finally {
        running = false;
    }
}

function tick(now = new Date()) {
    const { expiry } = store.getSettings();
    if (!expiry.user && !expiry.device) return null;
    const z = zoned(now);
    if (z.hour !== expiry.hour || store.getState().expiryDay === z.day) return null;
    store.setState({ expiryDay: z.day });
    return runExpiryAndSave('auto').catch((error) => console.error('[PLANTILLAS] Vencimientos:', error.message));
}

let timer = null;
function startScheduler() {
    clearInterval(timer);
    timer = setInterval(() => tick(), 60_000);
    timer.unref();
}
const stopScheduler = () => clearInterval(timer);

module.exports = {
    view,
    save,
    restore,
    preview,
    testEmail,
    saveSettings,
    status: (managerId = null) => ({ smtpConfigured: mailer.status().smtpConfigured || mailer.status(managerId).smtpConfigured }),
    forgot,
    checkToken,
    resetPassword,
    sendAccountCreated,
    sendRegistered,
    sendShare,
    runExpiry,
    runExpiryAndSave,
    tick,
    startScheduler,
    stopScheduler,
    renderEmail,
    sendTemplate,
    webUrl,
    scheduledReportVelocity,
};
