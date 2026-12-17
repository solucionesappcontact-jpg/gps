const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const os = require('os');

// ===================================================================
// CLIENTE SMTP MÍNIMO (respaldo si nodemailer no está instalado)
// ===================================================================
// Hace lo mismo que Traccar con su correo: SSL directo (465) o STARTTLS
// (587) si está activado, AUTH PLAIN/LOGIN, y un mensaje MIME con texto,
// HTML y adjuntos. Con `npm install` se usa nodemailer (ver mailer.js).
// ===================================================================

const b64 = (value) => Buffer.from(value).toString('base64');
const wrap76 = (text) => text.replace(/(.{76})/g, '$1\r\n');

// Encabezado con acentos/emojis: =?UTF-8?B?...?=
const encodeHeader = (value) => {
    const text = String(value ?? '').replace(/[\r\n]+/g, ' ');
    return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${b64(text)}?=`;
};

const address = (email, name) => {
    if (!name) return `<${email}>`;
    const encoded = encodeHeader(name);
    return encoded === name ? `"${name.replace(/["\\]/g, '')}" <${email}>` : `${encoded} <${email}>`;
};

function buildMime({ from, fromName, to, subject, text, html, attachments = [], replyTo }) {
    const boundary = () => `vz_${crypto.randomBytes(12).toString('hex')}`;
    const alt = boundary();
    const domain = String(from).split('@')[1] || 'localhost';
    const headers = [
        `From: ${address(from, fromName)}`,
        `To: ${[].concat(to).map((t) => `<${t}>`).join(', ')}`,
        `Subject: ${encodeHeader(subject)}`,
        `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
        `Message-ID: <${crypto.randomBytes(16).toString('hex')}@${domain}>`,
        'MIME-Version: 1.0',
    ];
    if (replyTo) headers.push(`Reply-To: <${replyTo}>`);
    const altPart = [
        `--${alt}`,
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        wrap76(b64(text || '')),
        `--${alt}`,
        'Content-Type: text/html; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        wrap76(b64(html || '')),
        `--${alt}--`,
    ].join('\r\n');
    if (!attachments.length) {
        return `${headers.join('\r\n')}\r\nContent-Type: multipart/alternative; boundary="${alt}"\r\n\r\n${altPart}\r\n`;
    }
    const mixed = boundary();
    const parts = attachments.map((a) => [
        `--${mixed}`,
        `Content-Type: ${a.contentType || 'application/octet-stream'}; name="${encodeHeader(a.filename)}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${encodeHeader(a.filename)}"`,
        '',
        wrap76(Buffer.from(a.content).toString('base64')),
    ].join('\r\n'));
    return `${headers.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${mixed}"\r\n\r\n--${mixed}\r\nContent-Type: multipart/alternative; boundary="${alt}"\r\n\r\n${altPart}\r\n${parts.join('\r\n')}\r\n--${mixed}--\r\n`;
}

// Lector de respuestas SMTP (multilínea "250-..." hasta "250 ...").
function reader(socketRef) {
    let buffer = '';
    let waiting = null;
    const lines = [];
    const onData = (chunk) => {
        buffer += chunk.toString('utf8');
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index).replace(/\r$/, '');
            buffer = buffer.slice(index + 1);
            lines.push(line);
            if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
                const response = { code: Number(line.slice(0, 3)), lines: lines.splice(0) };
                if (waiting) {
                    const w = waiting;
                    waiting = null;
                    w.resolve(response);
                }
            }
        }
    };
    const attach = (socket) => {
        socketRef.socket = socket;
        socket.on('data', onData);
        socket.on('error', (error) => waiting?.reject(error));
        socket.on('close', () => waiting?.reject(new Error('El servidor SMTP cerró la conexión')));
    };
    const next = (timeoutMs) =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('El servidor SMTP no respondió a tiempo')), timeoutMs);
            waiting = {
                resolve: (r) => { clearTimeout(timer); resolve(r); },
                reject: (e) => { clearTimeout(timer); reject(e); },
            };
        });
    return { attach, next, detach: (socket) => socket.removeListener('data', onData) };
}

async function sendMail(options, message) {
    const { host, port, secure, starttls, user, pass, timeoutMs = 20000, rejectUnauthorized = true } = options;
    const ref = {};
    const r = reader(ref);
    const connect = () =>
        new Promise((resolve, reject) => {
            const socket = secure
                ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized })
                : net.connect({ host, port });
            socket.setTimeout(timeoutMs, () => socket.destroy(new Error('Tiempo de espera agotado con el servidor SMTP')));
            socket.once(secure ? 'secureConnect' : 'connect', () => resolve(socket));
            socket.once('error', reject);
        });

    const socket = await connect();
    r.attach(socket);
    const send = async (line, expect) => {
        const pending = r.next(timeoutMs);
        if (line !== null) ref.socket.write(`${line}\r\n`);
        const response = await pending;
        if (expect && !expect.includes(response.code)) {
            const shown = /^AUTH /.test(line || '') ? 'AUTH' : line;
            throw new Error(`SMTP respondió ${response.code} a ${shown || 'la conexión'}: ${response.lines.join(' ').slice(0, 200)}`);
        }
        return response;
    };
    const hostname = os.hostname().replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
    try {
        await send(null, [220]);
        let ehlo = await send(`EHLO ${hostname}`, [250]);
        if (starttls && !secure) {
            await send('STARTTLS', [220]);
            r.detach(ref.socket);
            const upgraded = await new Promise((resolve, reject) => {
                const s = tls.connect({ socket: ref.socket, servername: net.isIP(host) ? undefined : host, rejectUnauthorized }, () => resolve(s));
                s.once('error', reject);
            });
            r.attach(upgraded);
            ehlo = await send(`EHLO ${hostname}`, [250]);
        }
        if (user) {
            const caps = ehlo.lines.join(' ').toUpperCase();
            if (/AUTH[ =][^\n]*PLAIN/.test(caps) || !/AUTH[ =][^\n]*LOGIN/.test(caps)) {
                await send(`AUTH PLAIN ${b64(`\u0000${user}\u0000${pass || ''}`)}`, [235]);
            } else {
                await send('AUTH LOGIN', [334]);
                await send(b64(user), [334]);
                await send(b64(pass || ''), [235]);
            }
        }
        await send(`MAIL FROM:<${message.from}>`, [250]);
        for (const to of [].concat(message.to)) await send(`RCPT TO:<${to}>`, [250, 251]);
        await send('DATA', [354]);
        const body = buildMime(message).replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
        const accepted = await send(`${body}\r\n.`, [250]);
        await send('QUIT', null).catch(() => null);
        return { accepted: [].concat(message.to), response: accepted.lines.join(' ') };
    } finally {
        ref.socket?.destroy();
    }
}

module.exports = { sendMail, buildMime, encodeHeader };
