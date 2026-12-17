const assert = require('assert');
// Pruebas de Configuración → Plantillas.  Uso: node test/plantillas.test.js
// Usa su propio Traccar falso (18231), un servidor SMTP falso (18232) y su
// propia base: no choca con e2e.test.js. No envía correos reales.
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');

const API = path.join(__dirname, '..', 'src');
const STAMP = Date.now();
const DIR = path.join(os.tmpdir(), `platform-api-plantillas-${STAMP}`);
const CONF = path.join(DIR, 'conf');
const TPL = path.join(DIR, 'templates');
fs.mkdirSync(CONF, { recursive: true });
fs.writeFileSync(path.join(CONF, 'traccar.xml'), "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n    <entry key='notificator.types'>web,mail</entry>\n    <entry key='mail.smtp.host'>127.0.0.1</entry>\n    <entry key='mail.smtp.port'>18232</entry>\n    <entry key='mail.smtp.from'>avisos@velozatech.com</entry>\n    <entry key='mail.smtp.fromName'>Velozatech Avisos</entry>\n    <entry key='mail.smtp.username'>avisos@velozatech.com</entry>\n    <entry key='mail.smtp.password'>s3creta</entry>\n</properties>\n");

// Plantillas de Traccar 6.9+ (como las de fábrica, recortadas).
const IGNITION_ES = `#set($subject = "$esc.html($device.name): ignición ENCENDIDA")
#set($digest = "$device.name ignición ENCENDIDA a las $dateTool.format('yyyy-MM-dd HH:mm:ss', $event.eventTime, $locale, $timezone)")
<!DOCTYPE html>
<html>
<body>
Dispositivo: $esc.html($device.name)<br>
</body>
</html>
`;
fs.mkdirSync(path.join(TPL, 'notifications', 'es'), { recursive: true });
fs.mkdirSync(path.join(TPL, 'notifications', 'en'), { recursive: true });
fs.writeFileSync(path.join(TPL, 'notifications', 'es', 'ignitionOn.vm'), IGNITION_ES);
fs.writeFileSync(path.join(TPL, 'notifications', 'es', 'alarm.vm'), IGNITION_ES.replace('ignición ENCENDIDA', '¡alarma!'));
fs.writeFileSync(path.join(TPL, 'notifications', 'en', 'scheduledReport.vm'), '#set($subject = "Report")\n#set($digest = "Scheduled report is ready: $webUrl$reportUrl")\n<!DOCTYPE html>\n<html><body>Scheduled report</body></html>\n');
// Formato antiguo (Traccar 6.8): templates/short sin idiomas.
const LEGACY = path.join(DIR, 'legacy');
fs.mkdirSync(path.join(LEGACY, 'short'), { recursive: true });
fs.writeFileSync(path.join(LEGACY, 'short', 'ignitionOn.vm'), '#set($subject = "$device.name: ignition is ON")\n$device.name ignition is ON at $dateTool.format("yyyy-MM-dd HH:mm:ss", $event.eventTime, $locale, $timezone)');

Object.assign(process.env, {
  PORT: '18230', TRACCAR_URL: 'http://127.0.0.1:18231', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false',
  DATABASE_FILE: path.join(DIR, 'app.db'), UPLOADS_DIR: path.join(DIR, 'uploads'),
  TRACCAR_CONFIG_FILE: path.join(CONF, 'traccar.xml'), TRACCAR_INSTALL_DIR: DIR, BACKUP_DIR: path.join(DIR, 'backups'),
  TEMPLATES_MAIL_TRANSPORT: 'memory', COMPANY_NAME: 'Velozatech',
});

// ---------- Traccar falso ----------
const day = 86_400_000;
const fake = {
  users: {
    1: { id: 1, name: 'Admin', email: 'admin@velozatech.com', administrator: true, attributes: {} },
    5: { id: 5, name: 'Juan <Pérez>', email: 'juan@correo.com', administrator: false, attributes: {}, expirationTime: new Date(Date.now() + 2.5 * day).toISOString() },
    7: { id: 7, name: 'Gerente', email: 'gerente@tn.com', administrator: false, userLimit: 5, attributes: {} },
    8: { id: 8, name: 'Chofer', email: 'chofer@tn.com', administrator: false, attributes: {} },
    9: { id: 9, name: 'Apagado', email: 'off@correo.com', administrator: false, disabled: true, attributes: {} },
  },
  managed: { 7: [8] },
  sessions: { 'JSESSIONID=admin': 1, 'JSESSIONID=juan': 5, 'JSESSIONID=gerente': 7 },
  devices: { 10: { id: 10, name: 'Hilux <ABC>', uniqueId: '8600', attributes: {}, expirationTime: new Date(Date.now() + 5 * day).toISOString() } },
  access: { 5: [10], 1: [10] },
  puts: [],
};
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
    const u = new URL(req.url, 'http://x'); const p = u.pathname;
    const svc = req.headers.authorization === 'Bearer svc';
    const cookie = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => fake.sessions[s]);
    const uid = svc ? 1 : cookie ? fake.sessions[cookie] : null;
    if (p === '/api/server') return send(res, 200, { id: 1 });
    if (p === '/api/session') return uid && !svc ? send(res, 200, fake.users[uid]) : send(res, 404, 'no', 'text/plain');
    if (!uid) return send(res, 401, 'no', 'text/plain');
    let m;
    if ((m = p.match(/^\/api\/users\/(\d+)$/))) {
      if (req.method === 'PUT') { const b = JSON.parse(body); fake.puts.push(b); fake.users[m[1]] = { ...b, password: undefined }; return send(res, 200, b); }
      return fake.users[m[1]] ? send(res, 200, fake.users[m[1]]) : send(res, 404, 'nf', 'text/plain');
    }
    if (p === '/api/users' && u.searchParams.get('deviceId')) { const did = Number(u.searchParams.get('deviceId')); return send(res, 200, Object.values(fake.users).filter((x) => fake.access[x.id]?.includes(did))); }
    if (p === '/api/users' && svc) return send(res, 200, Object.values(fake.users));
    if (p === '/api/users') return send(res, 200, uid === 1 ? Object.values(fake.users) : [fake.users[uid], ...(fake.managed[uid] || []).map((id) => fake.users[id])]);
    if (p === '/api/devices' && u.searchParams.get('all')) return send(res, 200, Object.values(fake.devices));
    if (p === '/api/devices' && u.searchParams.get('id')) { const id = Number(u.searchParams.get('id')); return (fake.access[uid] || []).includes(id) ? send(res, 200, [fake.devices[id]]) : send(res, 400, 'SecurityException', 'text/plain'); }
    return send(res, 404, 'nf', 'text/plain');
  });
}).listen(18231);

// ---------- SMTP falso (para el cliente propio) ----------
const smtpLog = [];
// Valor de un encabezado del correo, uniendo sus líneas de continuación.
const readHeader = (lines, name) => {
  const start = lines.findIndex((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  if (start < 0) return '';
  let value = lines[start].slice(name.length + 1);
  for (let i = start + 1; i < lines.length && /^[ \t]/.test(lines[i]); i++) value += lines[i];
  return value.trim();
};
// Decodifica =?UTF-8?B?…?= (base64) y =?UTF-8?Q?…?= (quoted-printable).
const decodeHeader = (value) =>
  value
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?UTF-8\?([BQ])\?([^?]*)\?=/gi, (m, kind, text) =>
      kind.toUpperCase() === 'B'
        ? Buffer.from(text, 'base64').toString('utf8')
        : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (x, h) => String.fromCharCode(parseInt(h, 16))), 'binary').toString('utf8'));
net.createServer((socket) => {
  const session = { lines: [], data: null };
  smtpLog.push(session);
  socket.write('220 fake ESMTP\r\n');
  let buf = '';
  socket.on('data', (chunk) => {
    buf += chunk.toString();
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (session.data !== null && !session.done) {
        if (line === '.') { session.done = true; socket.write('250 OK queued\r\n'); } else session.data.push(line);
        continue;
      }
      session.lines.push(line);
      if (/^EHLO/.test(line)) socket.write('250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n');
      else if (/^AUTH PLAIN/.test(line)) socket.write('235 ok\r\n');
      else if (/^(MAIL|RCPT)/.test(line)) socket.write('250 ok\r\n');
      else if (line === 'DATA') { session.data = []; socket.write('354 go\r\n'); }
      else if (line === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); }
      else socket.write('500 ?\r\n');
    }
  });
}).listen(18232);

require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const mailer = require(`${API}/modules/templates/mailer`);
const render = require(`${API}/modules/templates/render`);
const service = require(`${API}/modules/templates/service`);
const { parkSafeMessage, sosMessage } = require(`${API}/modules/alerts/messages`);
const { routeMessage } = require(`${API}/modules/routes/messages`);

const B = 'http://127.0.0.1:18230';
const call = async (method, p, { cookie, body, headers = {} } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const lastMail = () => mailer.outbox[mailer.outbox.length - 1];
const ADMIN = { cookie: 'JSESSIONID=admin' };

(async () => {
  await sleep(300);
  await test('migración 13 aplicada', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name);
    ['templates', 'template_marks', 'password_tokens'].forEach((t) => assert.ok(tables.includes(t), t));
  });

  await test('estado público: SMTP configurado', async () => {
    const r = await call('GET', '/templates/status');
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.body, { smtpConfigured: true });
  });

  await test('solo el administrador ve las plantillas', async () => {
    assert.strictEqual((await call('GET', '/templates', { cookie: 'JSESSIONID=juan' })).status, 403);
    assert.strictEqual((await call('GET', '/templates')).status, 401);
  });

  await test('vista: 7 correos, mensajes cortos, comandos y rutas; recuerda la dirección de la web', async () => {
    const r = await call('GET', '/templates', { ...ADMIN, headers: { Origin: B } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.email.map((e) => e.id), ['accountCreated', 'passwordReset', 'userExpiration', 'deviceExpiration', 'registered', 'scheduledReport', 'share']);
    assert.ok(r.body.short.items.length >= 15);
    assert.strictEqual(r.body.short.layout, 'notifications');
    assert.strictEqual(r.body.short.writable, true);
    assert.deepStrictEqual(r.body.command.map((c) => c.id), ['sosApp', 'sosDevice', 'parkSafe']);
    assert.deepStrictEqual(r.body.route.map((c) => c.id), ['routeStart', 'routeEnd', 'routeDeviation']);
    assert.strictEqual(r.body.status.smtpConfigured, true);
    assert.strictEqual(r.body.webUrl, B);
  });

  await test('guardar y restaurar una plantilla de correo', async () => {
    let r = await call('PUT', '/templates/email/accountCreated', { ...ADMIN, body: { subject: 'Hola {{user}}', body: 'Cuerpo **nuevo**', hacker: 'x' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.data.subject, 'Hola {{user}}');
    assert.strictEqual(r.body.data.hacker, undefined);
    r = await call('GET', '/templates', ADMIN);
    const item = r.body.email.find((e) => e.id === 'accountCreated');
    assert.ok(item.customized); assert.strictEqual(item.data.body, 'Cuerpo **nuevo**');
    assert.strictEqual(item.data.button, item.defaults.button, 'lo no enviado queda como estaba');
    r = await call('DELETE', '/templates/email/accountCreated', ADMIN);
    assert.strictEqual(r.body.data.subject, item.defaults.subject);
    assert.strictEqual((await call('PUT', '/templates/email/accountCreated', { ...ADMIN, body: { body: '   ' } })).status, 400);
    assert.strictEqual((await call('PUT', '/templates/email/nada', { ...ADMIN, body: { body: 'x' } })).status, 404);
  });

  await test('motor: bloques, escape HTML y negritas', () => {
    assert.strictEqual(render.renderPlain('A{{#x}} y {{x}}{{/x}}{{^x}} sin x{{/x}}.', {}), 'A sin x.');
    assert.strictEqual(render.renderPlain('A{{#x}} y {{x}}{{/x}}.', { x: '1' }), 'A y 1.');
    assert.strictEqual(render.renderTelegram('*Hola* {{v}}', { v: '<b>*x*</b>' }), '<b>Hola</b> &lt;b&gt;*x*&lt;/b&gt;');
    const html = render.emailBody('Hola **{{user}}**\n\n{{#pw}}Clave: {{pw}}{{/pw}}\n\n<script>', { user: '<img src=x>' });
    assert.ok(html.includes('<strong style="color:#0f172a;">&lt;img src=x&gt;</strong>'));
    assert.ok(!html.includes('Clave'), 'bloque sin valor no aparece');
    assert.ok(html.includes('&lt;script&gt;') && !html.includes('<script>'));
  });

  await test('vista previa del correo con la marca (HTML y texto)', async () => {
    const r = await call('POST', '/templates/email/share/preview', { ...ADMIN, body: { heading: 'Mira {{vehicle}}' } });
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.html.includes('max-width:600px'));
    assert.ok(r.body.html.includes('Mira Hilux ABC-1234'));
    assert.ok(r.body.html.includes('Velozatech'));
    assert.ok(r.body.text.includes('Ver ubicación en el mapa: '));
    const s = await call('POST', '/templates/short/alarm/preview', { ...ADMIN, body: {} });
    assert.ok(s.body.text.includes('Alarma: Corte de energía') && s.body.text.includes('google.com/maps'));
  });

  await test('correo de prueba al administrador', async () => {
    const before = mailer.outbox.length;
    const r = await call('POST', '/templates/email/passwordReset/test', { ...ADMIN, body: {} });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(mailer.outbox.length, before + 1);
    assert.strictEqual(lastMail().to, 'admin@velozatech.com');
    assert.ok(lastMail().subject.startsWith('[Prueba] '));
  });

  let token = null;
  await test('recuperar contraseña: envía enlace de un solo uso (y no revela si el correo existe)', async () => {
    const before = mailer.outbox.length;
    let r = await call('POST', '/password/forgot', { body: { email: 'nadie@correo.com' } });
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.body, { ok: true });
    r = await call('POST', '/password/forgot', { body: { email: 'JUAN@correo.com' }, headers: { Origin: 'https://malo.example' } });
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.body, { ok: true });
    await sleep(100);
    assert.strictEqual(mailer.outbox.length, before + 1);
    const mail = lastMail();
    assert.strictEqual(mail.to, 'juan@correo.com');
    const match = /reset-password\?vztoken=([\w-]+)/.exec(mail.text);
    assert.ok(match, mail.text);
    assert.ok(mail.text.includes(`${B}/reset-password?vztoken=`), 'usa la dirección guardada, no la del Origin');
    assert.ok(mail.html.includes('Juan &lt;Pérez&gt;'));
    token = match[1];
    const row = db.prepare('SELECT * FROM password_tokens').get();
    assert.notStrictEqual(row.token_hash, token, 'se guarda el hash, no el token');
  });

  await test('recuperar contraseña: cambiar la clave con el enlace', async () => {
    assert.deepStrictEqual((await call('GET', `/password/check?token=${token}`)).body, { valid: true });
    assert.strictEqual((await call('POST', '/password/reset', { body: { token, password: '123' } })).status, 400);
    assert.strictEqual((await call('POST', '/password/reset', { body: { token: 'falso', password: 'NuevaClave1' } })).status, 400);
    const r = await call('POST', '/password/reset', { body: { token, password: 'NuevaClave1' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const put = fake.puts[fake.puts.length - 1];
    assert.strictEqual(put.id, 5); assert.strictEqual(put.password, 'NuevaClave1'); assert.strictEqual(put.email, 'juan@correo.com');
    assert.strictEqual((await call('POST', '/password/reset', { body: { token, password: 'OtraClave2' } })).status, 400, 'un solo uso');
    assert.deepStrictEqual((await call('GET', `/password/check?token=${token}`)).body, { valid: false });
  });

  await test('recuperar contraseña: el enlace vence en 1 hora', async () => {
    await call('POST', '/password/forgot', { body: { email: 'chofer@tn.com' } });
    await sleep(100);
    const t = /vztoken=([\w-]+)/.exec(lastMail().text)[1];
    db.prepare('UPDATE password_tokens SET expires_at = ?').run(Date.now() - 1000);
    assert.strictEqual((await call('POST', '/password/reset', { body: { token: t, password: 'NuevaClave1' } })).status, 400);
  });

  await test('bienvenida al registrarse: una sola vez y solo cuentas recientes', async () => {
    fake.users[20] = { id: 20, name: 'Nuevo Cliente', email: 'nuevo@correo.com', administrator: false, attributes: {} };
    const before = mailer.outbox.length;
    let r = await call('POST', '/templates/send/registered', { body: { email: 'nuevo@correo.com' } });
    assert.deepStrictEqual(r.body, { ok: true });
    assert.strictEqual(mailer.outbox.length, before + 1);
    assert.strictEqual(lastMail().to, 'nuevo@correo.com');
    assert.ok(lastMail().subject.includes('registrarte'));
    r = await call('POST', '/templates/send/registered', { body: { email: 'nuevo@correo.com' } });
    assert.strictEqual(mailer.outbox.length, before + 1, 'no se repite');
    await call('POST', '/templates/send/registered', { body: { email: 'gerente@tn.com' } });
    assert.strictEqual(mailer.outbox.length, before + 1, 'cuenta antigua: no');
    assert.strictEqual((await call('POST', '/templates/send/registered', { body: { email: 'no-es-correo' } })).status, 400);
  });

  await test('bienvenida: límite por IP', async () => {
    // Ya van 3 intentos válidos desde esta IP; el límite es 5 por hora.
    await call('POST', '/templates/send/registered', { body: { email: 'x1@correo.com' } });
    await call('POST', '/templates/send/registered', { body: { email: 'x2@correo.com' } });
    fake.users[21] = { id: 21, name: 'Otro', email: 'otro@correo.com', administrator: false, attributes: {} };
    const before = mailer.outbox.length;
    const r = await call('POST', '/templates/send/registered', { body: { email: 'otro@correo.com' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(mailer.outbox.length, before, 'superó el límite: no envía');
  });

  await test('cuenta creada: gerente a su usuario (con contraseña) y permisos', async () => {
    const before = mailer.outbox.length;
    let r = await call('POST', '/templates/send/account-created', { cookie: 'JSESSIONID=gerente', body: { userId: 8, password: 'Clave<123>' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(lastMail().to, 'chofer@tn.com');
    assert.ok(lastMail().html.includes('Clave&lt;123&gt;'));
    assert.ok(lastMail().html.includes(`href="${B}/"`), 'botón con la dirección de la plataforma');
    r = await call('POST', '/templates/send/account-created', { cookie: 'JSESSIONID=gerente', body: { userId: 5 } });
    assert.strictEqual(r.status, 403);
    r = await call('POST', '/templates/send/account-created', { ...ADMIN, body: { userId: 5 } });
    assert.strictEqual(r.status, 200);
    assert.ok(!lastMail().html.includes('Contraseña:'), 'sin contraseña no aparece la línea');
    assert.strictEqual(mailer.outbox.length, before + 2);
  });

  await test('compartir por correo: valida enlace, acceso al vehículo y envía', async () => {
    const link = `${B}/?token=abc123&theme=dark`;
    let r = await call('POST', '/templates/send/share', { cookie: 'JSESSIONID=juan', body: { to: 'amigo@correo.com', link: 'https://otro.example/?token=1', deviceId: 10 } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/templates/send/share', { cookie: 'JSESSIONID=gerente', body: { to: 'amigo@correo.com', link, deviceId: 10 } });
    assert.strictEqual(r.status, 404);
    r = await call('POST', '/templates/send/share', { cookie: 'JSESSIONID=juan', body: { to: 'amigo@correo.com', link, deviceId: 10, until: new Date(Date.now() + 3600e3).toISOString(), message: 'Voy <llegando>' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const mail = lastMail();
    assert.strictEqual(mail.to, 'amigo@correo.com');
    assert.ok(mail.subject.includes('Hilux <ABC>'));
    assert.ok(mail.html.includes('Hilux &lt;ABC&gt;') && mail.html.includes('Voy &lt;llegando&gt;'));
    assert.ok(mail.html.includes('token=abc123'));
    assert.strictEqual((await call('POST', '/templates/send/share', { body: { to: 'a@b.com', link, deviceId: 10 } })).status, 401);
  });

  await test('vencimientos: un correo por umbral (cuenta y dispositivo)', async () => {
    let r = await call('PUT', '/templates/settings', { ...ADMIN, body: { expiry: { user: true, device: true, hour: 8, days: [7, 3, 1] } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const before = mailer.outbox.length;
    r = await call('POST', '/templates/expiry/run', ADMIN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.users, 1, JSON.stringify(r.body));
    assert.strictEqual(r.body.devices, 1);
    const sent = mailer.outbox.slice(before);
    assert.ok(sent.some((m) => m.to === 'juan@correo.com' && m.subject.includes('3 días')), sent.map((m) => m.subject).join(' | '));
    assert.ok(sent.some((m) => m.to === 'juan@correo.com' && m.subject.includes('Hilux <ABC>') && m.subject.includes('5 días')));
    r = await call('POST', '/templates/expiry/run', ADMIN);
    assert.strictEqual(r.body.users + r.body.devices, 0, 'no se repite');
    // Renovación (nueva fecha): vuelve a avisar.
    fake.users[5].expirationTime = new Date(Date.now() + 0.5 * day).toISOString();
    r = await call('POST', '/templates/expiry/run', ADMIN);
    assert.strictEqual(r.body.users, 1);
    assert.ok(lastMail().subject.includes('1 día') && !lastMail().subject.includes('1 días'));
    assert.strictEqual((await call('PUT', '/templates/settings', { ...ADMIN, body: { expiry: { days: [] } } })).status, 400);
    assert.strictEqual((await call('PUT', '/templates/settings', { ...ADMIN, body: { webUrl: 'nada' } })).status, 400);
  });

  await test('programador: corre una vez al día a la hora elegida', async () => {
    const tz = process.env.TIMEZONE || 'America/Guayaquil';
    const hourNow = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
    await call('PUT', '/templates/settings', { ...ADMIN, body: { expiry: { hour: (hourNow + 1) % 24 } } });
    assert.strictEqual(service.tick(), null, 'otra hora: no corre');
    await call('PUT', '/templates/settings', { ...ADMIN, body: { expiry: { hour: hourNow } } });
    const run = service.tick();
    assert.ok(run, 'a la hora: corre'); await run;
    assert.strictEqual(service.tick(), null, 'ya corrió hoy');
  });

  const ES = path.join(TPL, 'notifications', 'es', 'ignitionOn.vm');
  await test('mensaje corto: escribe la plantilla de Traccar (es) con copia del original', async () => {
    const body = '🔑 {{event}} #1 $5\n🚗 {{vehicle}}\n🕒 {{time}}\n📍 {{address}}\n🗺️ {{mapUrl}}{{#speed}}\n💨 {{speed}}{{/speed}}';
    const r = await call('PUT', '/templates/short/ignitionOn', { ...ADMIN, body: { body } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const text = fs.readFileSync(ES, 'utf8');
    assert.ok(text.includes('#set($subject = "$esc.html($device.name): ignición ENCENDIDA")'), 'conserva el asunto');
    assert.ok(text.includes('<!DOCTYPE html>') && text.includes('Dispositivo: $esc.html($device.name)'), 'conserva el correo');
    assert.ok(!text.includes('#set($digest = "$device.name ignición'), 'quita el digest original');
    assert.ok(text.includes('#define($vzDigest)🔑 Motor encendido ${vzH}1 ${vzD}5\n🚗 $!{device.name}'), text);
    assert.ok(text.includes('https://www.google.com/maps?q=${position.latitude},${position.longitude}'));
    assert.ok(text.includes('#if($position)\n💨 $!{vzSpeed}#{end}'), 'bloque {{#speed}} → #if');
    assert.ok(text.includes('#set($digest = "$vzDigest")'));
    assert.ok(text.indexOf('#set($digest = "$vzDigest")') < text.indexOf('<!DOCTYPE html>'));
    assert.strictEqual(fs.readFileSync(path.join(TPL, '.vz-backup', 'notifications', 'es', 'ignitionOn.vm'), 'utf8'), IGNITION_ES);
    // Guardar otra vez parte del original (no acumula bloques).
    await call('PUT', '/templates/short/ignitionOn', { ...ADMIN, body: { body: 'Otro {{vehicle}}' } });
    const again = fs.readFileSync(ES, 'utf8');
    assert.strictEqual(again.split('## vz:inicio').length, 2);
    assert.strictEqual(fs.readFileSync(path.join(TPL, '.vz-backup', 'notifications', 'es', 'ignitionOn.vm'), 'utf8'), IGNITION_ES);
    const v = await call('GET', '/templates', ADMIN);
    const item = v.body.short.items.find((i) => i.id === 'ignitionOn');
    assert.ok(item.customized && item.file.applied);
  });

  await test('mensaje corto: alarma con nombres en español y restaurar original', async () => {
    const r = await call('PUT', '/templates/short/alarm', { ...ADMIN, body: { body: '🚨 {{event}}: {{alarm}} — {{vehicle}}' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const text = fs.readFileSync(path.join(TPL, 'notifications', 'es', 'alarm.vm'), 'utf8');
    assert.ok(text.includes('"powerCut": "Corte de energía"'));
    assert.ok(text.includes("#set($vzAlarmKey = $event.getString('alarm'))"));
    let d = await call('DELETE', '/templates/short/ignitionOn', ADMIN);
    assert.strictEqual(d.status, 200);
    assert.strictEqual(fs.readFileSync(ES, 'utf8'), IGNITION_ES);
    // Archivo que no existía (se crea desde el inglés y al restaurar se borra).
    d = await call('PUT', '/templates/short/deviceOnline', { ...ADMIN, body: { body: 'En línea {{vehicle}}' } });
    assert.strictEqual(d.status, 200);
    const created = path.join(TPL, 'notifications', 'es', 'deviceOnline.vm');
    assert.ok(fs.existsSync(created));
    await call('DELETE', '/templates/short/deviceOnline', ADMIN);
    assert.ok(!fs.existsSync(created));
  });

  await test('mensaje corto: formato antiguo de Traccar (templates/short)', async () => {
    process.env.TRACCAR_TEMPLATES_DIR = LEGACY;
    try {
      const r = await call('PUT', '/templates/short/ignitionOn', { ...ADMIN, body: { body: 'Motor {{vehicle}}\n{{mapUrl}}' } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      const text = fs.readFileSync(path.join(LEGACY, 'short', 'ignitionOn.vm'), 'utf8');
      assert.ok(text.startsWith('#set($subject = "$device.name: ignition is ON")\n'));
      assert.ok(!text.includes('ignition is ON at'), 'el mensaje viejo se reemplaza');
      assert.ok(text.endsWith('## vz:fin\n$vzDigest'));
      assert.ok(!text.includes('#set($digest'));
      await call('DELETE', '/templates/short/ignitionOn', ADMIN);
      assert.ok(fs.readFileSync(path.join(LEGACY, 'short', 'ignitionOn.vm'), 'utf8').includes('ignition is ON at'));
    } finally {
      delete process.env.TRACCAR_TEMPLATES_DIR;
    }
  });

  await test('mensaje corto: sin permiso de escritura no se guarda', async () => {
    process.env.TRACCAR_TEMPLATES_DIR = path.join(DIR, 'no-existe');
    try {
      const r = await call('PUT', '/templates/short/ignitionOff', { ...ADMIN, body: { body: 'x {{vehicle}}' } });
      assert.strictEqual(r.status, 409);
      const v = await call('GET', '/templates', ADMIN);
      assert.ok(!v.body.short.items.find((i) => i.id === 'ignitionOff').customized);
    } finally {
      delete process.env.TRACCAR_TEMPLATES_DIR;
    }
  });

  await test('reporte programado: el diseño se escribe en la plantilla de Traccar', async () => {
    const r = await call('PUT', '/templates/email/scheduledReport', { ...ADMIN, body: { subject: 'Reporte de {{user}} - {{company}}' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.traccar, { applied: true });
    const file = path.join(TPL, 'notifications', 'es', 'scheduledReport.vm');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes("#set($vzS0 = 'Reporte de ')"), text.slice(0, 400));
    assert.ok(text.includes('#set($subject = "${vzS0}$!{user.name}${vzS1}")'));
    assert.ok(text.includes('href="${webUrl}${reportUrl}"'));
    assert.ok(text.includes('${vzH}eef2f7') && !/#[0-9a-f]{6}/i.test(text.split('## vz:fin')[1]), 'colores sin "#" crudo');
    const d = await call('DELETE', '/templates/email/scheduledReport', ADMIN);
    assert.strictEqual(d.status, 200);
    assert.ok(!fs.existsSync(file), 'no existía: se borra');
  });

  await test('Parqueo Seguro, SOS y rutas usan la plantilla editada', async () => {
    let r = await call('PUT', '/templates/command/parkSafe', { ...ADMIN, body: { title: 'PS {{vehicle}}', message: 'Bloqueado {{vehicle}}', body: '*PARQUEO* {{vehicle}} en {{address}} {{mapUrl}}' } });
    assert.strictEqual(r.status, 200);
    const ps = parkSafeMessage({ vehicleName: 'Auto <1>', userName: 'Ana', address: '', position: { latitude: -2.1, longitude: -79.9, fixTime: '2026-10-06T10:00:00Z' } });
    assert.strictEqual(ps.title, 'PS Auto <1>');
    assert.strictEqual(ps.message, 'Bloqueado Auto <1>');
    assert.ok(ps.text.startsWith('<b>PARQUEO</b> Auto &lt;1&gt; en Dirección no disponible https://www.google.com/maps/search/?api=1&amp;query=-2.1,-79.9'), ps.text);
    assert.ok(ps.button.url.includes('-2.1,-79.9'));
    await call('DELETE', '/templates/command/parkSafe', ADMIN);
    const def = parkSafeMessage({ vehicleName: 'Auto', position: null });
    assert.ok(def.text.includes('<b>🅿️🚨 PARQUEO SEGURO</b>') && def.text.includes('<b>🚗 Vehículo</b>\nAuto'));
    assert.strictEqual(sosMessage({ vehicleName: 'X', source: 'device' }).title, '🚨 ALERTA SOS DEL GPS');
    r = await call('PUT', '/templates/route/routeDeviation', { ...ADMIN, body: { message: '{{vehicle}} fuera de {{route}}{{#distance}} por {{distance}}{{/distance}}' } });
    assert.strictEqual(r.status, 200);
    const rm = routeMessage({ type: 'routeDeviation', vehicleName: 'Bus 3', routeName: 'Centro', distance: 151.6, position: {} });
    assert.strictEqual(rm.message, 'Bus 3 fuera de Centro por 152 m');
    assert.ok(rm.telegram.text.includes('<b>⚠️ DESVÍO DE RUTA</b>'));
    const end = routeMessage({ type: 'routeEnd', vehicleName: 'Bus 3', routeName: 'Centro', startedAt: '2026-10-06T10:00:00Z', position: { fixTime: '2026-10-06T11:25:00Z' } });
    assert.ok(end.telegram.text.includes('⏱️ Duración: 1 h 25 min'));
  });

  await test('cliente SMTP propio: AUTH, MIME con texto y HTML', async () => {
    delete process.env.TEMPLATES_MAIL_TRANSPORT;
    try {
      const r = await call('POST', '/templates/email/share/test', { ...ADMIN, body: {} });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      const s = smtpLog.find((x) => x.done);
      assert.ok(s, 'el servidor recibió el correo');
      assert.ok(s.lines.includes('MAIL FROM:<avisos@velozatech.com>'));
      assert.ok(s.lines.includes('RCPT TO:<admin@velozatech.com>'));
      assert.ok(s.lines.some((l) => l.startsWith('AUTH PLAIN ') && Buffer.from(l.slice(11), 'base64').toString() === '\u0000avisos@velozatech.com\u0000s3creta'));
      const data = s.data.join('\n');
      // Se revisa el CONTENIDO, no el formato: nodemailer escribe el asunto
      // con =?UTF-8?Q?…?= y el remitente sin comillas; el cliente interno
      // (smtp.js) usa =?UTF-8?B?…?= y comillas. Ambos son válidos.
      const subject = decodeHeader(readHeader(s.data, 'Subject'));
      assert.ok(subject.includes('María Pérez compartió contigo la ubicación de Hilux ABC-1234'), subject);
      assert.ok(/^=\?UTF-8\?[BQ]\?/i.test(readHeader(s.data, 'Subject')), 'el asunto con tildes va codificado');
      assert.ok(/^"?Velozatech Avisos"? <avisos@velozatech\.com>$/.test(readHeader(s.data, 'From')), data.slice(0, 300));
      assert.ok(data.includes('Content-Type: text/plain; charset=utf-8') && data.includes('Content-Type: text/html; charset=utf-8'));
    } finally {
      process.env.TEMPLATES_MAIL_TRANSPORT = 'memory';
    }
  });

  await test('sin SMTP: la web usa el flujo de Traccar', async () => {
    const xmlFile = path.join(CONF, 'traccar.xml');
    const original = fs.readFileSync(xmlFile, 'utf8');
    fs.writeFileSync(xmlFile, original.replace(/\s*<entry key='mail\.smtp\.host'>.*<\/entry>/, ''));
    try {
      assert.deepStrictEqual((await call('GET', '/templates/status')).body, { smtpConfigured: false });
      assert.strictEqual((await call('POST', '/password/forgot', { body: { email: 'juan@correo.com' } })).status, 409);
      assert.strictEqual((await call('POST', '/templates/send/share', { cookie: 'JSESSIONID=juan', body: { to: 'a@b.com', link: `${B}/?token=1`, deviceId: 10 } })).status, 409);
    } finally {
      fs.writeFileSync(xmlFile, original);
    }
  });

  results.forEach((r) => console.log(r.join(' | ')));
  const ok = results.filter((r) => r[0] === 'OK').length;
  console.log(`\n${ok}/${results.length} pruebas OK`);
  process.exit(ok === results.length ? 0 : 1);
})();
