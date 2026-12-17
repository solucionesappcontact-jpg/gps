const xml = require('../../integrations/traccarXml');
const smtp = require('./smtp');
const { HttpError } = require('../../utils/http');

// ===================================================================
// ENVÍO DE CORREOS
// ===================================================================
// Usa el MISMO servidor SMTP que se configura en la web (Servidor →
// Canales de notificación → Email), que se guarda en traccar.xml:
//   mail.smtp.host / port / ssl.enable / starttls.enable
//   mail.smtp.username / password / from / fromName
// Envía con nodemailer si está instalado (npm install); si no, con el
// cliente SMTP propio (smtp.js).
// Pruebas: TEMPLATES_MAIL_TRANSPORT=memory guarda los correos en
// `outbox` sin conectarse a ningún servidor.
// ===================================================================

const has = (value) => value !== undefined && value !== null && String(value).trim() !== '';

let nodemailer = null;
try {
    // eslint-disable-next-line global-require
    nodemailer = require('nodemailer');
} catch {
    nodemailer = null;
}

const outbox = [];

// SMTP propio del gerente (si lo tiene activo), con la misma forma que el general.
function tenantSettings(tenant) {
    if (!tenant) return null;
    // eslint-disable-next-line global-require
    const own = require('../tenants/channels').active(tenant, 'email');
    if (!own) return null;
    const secure = Boolean(own.secure);
    return {
        configured: true,
        host: own.host,
        port: Number(own.port) || (secure ? 465 : 587),
        secure,
        starttls: Boolean(own.starttls),
        user: own.user || '',
        pass: own.pass || '',
        from: own.from,
        fromName: own.fromName || '',
        tenant: Number(tenant),
    };
}

// tenant: gerente cuyo correo propio se usa (si no tiene, el general).
function settings(tenant = null) {
    const own = tenantSettings(tenant);
    if (own) return own;
    let entries = {};
    try {
        if (xml.status().readable) entries = xml.readEntries();
    } catch {
        entries = {};
    }
    const ssl = entries['mail.smtp.ssl.enable'] === 'true';
    const port = Number(entries['mail.smtp.port']) || (ssl ? 465 : 25);
    return {
        configured: has(entries['mail.smtp.host']) && has(entries['mail.smtp.from']),
        host: String(entries['mail.smtp.host'] || '').trim(),
        port,
        secure: ssl,
        starttls: entries['mail.smtp.starttls.enable'] === 'true',
        user: String(entries['mail.smtp.username'] || '').trim(),
        pass: entries['mail.smtp.password'] || '',
        from: String(entries['mail.smtp.from'] || '').trim(),
        fromName: String(entries['mail.smtp.fromName'] || '').trim(),
    };
}

const status = (tenant = null) => {
    const s = settings(tenant);
    return { smtpConfigured: s.configured, own: Boolean(s.tenant), host: s.host, from: s.from, engine: process.env.TEMPLATES_MAIL_TRANSPORT === 'memory' ? 'memory' : nodemailer ? 'nodemailer' : 'interno' };
};

// Dominio real: etiquetas de letras, números y guiones, y terminación de
// letras (.com, .org…). Así no pasan valores como «correo@dominio.org:123»,
// que el servidor de correo rechaza con «No recipients defined».
const EMAIL_RE = /^[^\s@<>"',;:()[\]\\]+@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,}$/u;
const validEmail = (value) => EMAIL_RE.test(String(value || '').trim()) && String(value).length <= 254;

/**
 * message: { to, subject, html, text, attachments?: [{ filename, content, contentType }], tenant? }
 */
async function send(message) {
    const s = settings(message.tenant || null);
    if (!s.configured) throw new HttpError(409, 'El correo (SMTP) no está configurado. Configúralo en Servidor → Canales de notificación → Email.');
    const to = String(message.to || '').trim();
    if (!validEmail(to)) throw new HttpError(400, 'Correo de destino no válido');
    const { tenant, ...rest } = message;
    const mail = { ...rest, to, from: s.from, fromName: s.fromName || message.fromName || '', ...(s.tenant ? { tenant: s.tenant } : {}) };

    if (process.env.TEMPLATES_MAIL_TRANSPORT === 'memory') {
        outbox.push({ ...mail, at: new Date().toISOString() });
        return { accepted: [to] };
    }
    try {
        if (nodemailer) {
            const transport = nodemailer.createTransport({
                host: s.host,
                port: s.port,
                secure: s.secure,
                requireTLS: s.starttls,
                ignoreTLS: !s.starttls && !s.secure,
                auth: s.user ? { user: s.user, pass: s.pass } : undefined,
                connectionTimeout: 20000,
                greetingTimeout: 20000,
                socketTimeout: 30000,
            });
            return await transport.sendMail({
                from: mail.fromName ? { name: mail.fromName, address: s.from } : s.from,
                to,
                subject: mail.subject,
                text: mail.text,
                html: mail.html,
                attachments: mail.attachments,
            });
        }
        return await smtp.sendMail({ host: s.host, port: s.port, secure: s.secure, starttls: s.starttls, user: s.user, pass: s.pass }, mail);
    } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(502, `No se pudo enviar el correo: ${String(error.message).slice(0, 300)}`);
    }
}

module.exports = { settings, status, send, outbox, validEmail };
