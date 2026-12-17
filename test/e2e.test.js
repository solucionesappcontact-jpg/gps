const assert = require('assert');
// Prueba completa de la API contra un Traccar y un Telegram FALSOS.
// No toca tu servidor real ni envía mensajes reales.  Uso:  npm test
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const TEST_DB = path.join(os.tmpdir(), `platform-api-test-${Date.now()}.db`);
const TEST_UPLOADS = path.join(os.tmpdir(), `platform-api-uploads-${Date.now()}`);
const TEST_CONF_DIR = path.join(os.tmpdir(), `platform-api-conf-${Date.now()}`);
const TEST_XML = path.join(TEST_CONF_DIR, 'traccar.xml');
fs.mkdirSync(TEST_CONF_DIR, { recursive: true });
const TEST_BACKUPS = path.join(TEST_CONF_DIR, 'backups-api');
const FAKE_DB_LOG = path.join(TEST_CONF_DIR, 'fake-db.log');
// Programas falsos de MySQL (registran argumentos y la clave recibida por entorno).
const FAKE_BIN = path.join(TEST_CONF_DIR, 'bin');
fs.mkdirSync(FAKE_BIN, { recursive: true });
fs.writeFileSync(path.join(FAKE_BIN, 'mysqldump'), `#!${process.execPath}
require('fs').appendFileSync(process.env.FAKE_DB_LOG, JSON.stringify({ tool: 'mysqldump', argv: process.argv.slice(2), pwd: process.env.MYSQL_PWD }) + '\\n');
process.stdout.write('-- MySQL dump falso\\nCREATE TABLE tc_positions (id int);\\n');
`, { mode: 0o755 });
fs.writeFileSync(path.join(FAKE_BIN, 'mysql'), `#!${process.execPath}
const argv = process.argv.slice(2); const sql = argv[argv.indexOf('-e') + 1];
require('fs').appendFileSync(process.env.FAKE_DB_LOG, JSON.stringify({ tool: 'mysql', argv, sql, pwd: process.env.MYSQL_PWD }) + '\\n');
if (/information_schema/.test(sql)) process.stdout.write('52428800\\n');
else if (/SELECT fixtime FROM tc_positions ORDER BY id LIMIT 1/.test(sql)) process.stdout.write('2026-07-01 10:00:00\\n');
else if (/DELETE FROM tc_events/.test(sql)) process.stdout.write('7\\n');
else if (/DELETE FROM tc_positions/.test(sql)) process.stdout.write('12\\n');
`, { mode: 0o755 });
// Base H2 falsa (relativa a la carpeta de Traccar, como la de fábrica).
fs.mkdirSync(path.join(TEST_CONF_DIR, 'data'), { recursive: true });
fs.writeFileSync(path.join(TEST_CONF_DIR, 'data', 'database.mv.db'), Buffer.from('H2 FALSA '.repeat(500)));
fs.writeFileSync(TEST_XML, "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n    <!-- mis puertos -->\n    <entry key='gt06.port'>5023</entry>\n    <entry key='notificator.types'>web,mail</entry>\n</properties>\n");
Object.assign(process.env, {
  PORT: '18100', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'TKN',
  TELEGRAM_API_URL: 'http://127.0.0.1:18090', DATABASE_FILE: TEST_DB, UPLOADS_DIR: TEST_UPLOADS,
  CORS_ORIGINS: 'https://ok.example', TRACCAR_CONFIG_FILE: TEST_XML, TRACCAR_RESTART_COMMAND: 'true', TRACCAR_RESTART_TIMEOUT: '10',
  BACKUP_DIR: TEST_BACKUPS, TRACCAR_INSTALL_DIR: TEST_CONF_DIR, FAKE_DB_LOG,
  BACKUP_MYSQLDUMP_BIN: path.join(FAKE_BIN, 'mysqldump'), BACKUP_MYSQL_BIN: path.join(FAKE_BIN, 'mysql'),
  BACKUP_PGDUMP_BIN: path.join(FAKE_BIN, 'no-existe', 'pg_dump'), BACKUP_CLEANUP_PAUSE_MS: '5',
  GOOGLE_OAUTH_BASE: 'http://127.0.0.1:18093', GOOGLE_DRIVE_BASE: 'http://127.0.0.1:18093',
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const outbox = require(`${API}/outbox/outbox`);
const db = require(`${API}/database/database`);
const B = 'http://127.0.0.1:18100';
const call = async (method, path, { cookie, body, headers = {} } = {}) => {
  const r = await fetch(B + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j, headers: r.headers };
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };

(async () => {
  await sleep(300);
  await test('migraciones aplicadas (versión 19)', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
  });
  await test('health ok', async () => { const r = await call('GET', '/health'); assert.strictEqual(r.status, 200); assert.strictEqual(r.body.traccar, true); });
  await test('prefijo /platform-api también funciona', async () => { const r = await call('GET', '/platform-api/health'); assert.strictEqual(r.status, 200); });
  await test('sin sesión -> 401', async () => { const r = await call('GET', '/notifications'); assert.strictEqual(r.status, 401); });
  await test('sesión inválida -> 401', async () => { const r = await call('GET', '/notifications', { cookie: 'JSESSIONID=hacker' }); assert.strictEqual(r.status, 401); });
  await test('?userId= ya no permite leer de otro', async () => {
    const r = await call('GET', '/notifications?userId=1', { cookie: 'JSESSIONID=juan' });
    assert.strictEqual(r.status, 200); assert.ok(Array.isArray(r.body));
  });
  await test('usuario normal NO puede crear anuncios', async () => {
    const r = await call('POST', '/notifications', { cookie: 'JSESSIONID=juan', body: { title: 'x', message: 'y', users: [5], telegramChatIds: ['999'] } });
    assert.strictEqual(r.status, 403);
  });
  let annId;
  await test('admin crea anuncio (con HTML escapado para Telegram)', async () => {
    const r = await call('POST', '/notifications', { cookie: 'JSESSIONID=admin', body: { title: 'Precio <nuevo>', message: 'a & b', users: [5, 5, 'x'], urgent: true, telegramChatIds: ['777'] } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body)); assert.strictEqual(r.body.recipients, 1); assert.strictEqual(r.body.telegramQueued, 1);
    annId = r.body.notificationId;
    const row = db.prepare('select created_by from notifications where id=?').get(annId); assert.strictEqual(row.created_by, 1);
  });
  await test('admin: validación de campos', async () => { const r = await call('POST', '/notifications', { cookie: 'JSESSIONID=admin', body: { title: '', message: '' } }); assert.strictEqual(r.status, 400); });
  await test('juan ve el anuncio y lo marca leído', async () => {
    let r = await call('GET', '/notifications', { cookie: 'JSESSIONID=juan' });
    const n = r.body.find(x => x.id === annId); assert.ok(n && n.urgent === 1 && n.read_at === null);
    r = await call('PATCH', `/notifications/${annId}/read`, { cookie: 'JSESSIONID=juan' }); assert.strictEqual(r.body.updated, true);
    r = await call('GET', '/notifications', { cookie: 'JSESSIONID=juan' }); assert.ok(r.body.find(x => x.id === annId).read_at);
  });
  await test('caché de sesión evita consultar Traccar cada vez', async () => {
    const before = fake.sessionCalls; await call('GET', '/notifications', { cookie: 'JSESSIONID=juan' }); await call('GET', '/notifications', { cookie: 'JSESSIONID=juan' });
    assert.strictEqual(fake.sessionCalls, before);
  });
  await test('SOS a vehículo ajeno -> 404', async () => { const r = await call('POST', '/alerts/sos', { cookie: 'JSESSIONID=juan', body: { deviceId: 20 } }); assert.strictEqual(r.status, 404); });
  await test('SOS deviceId inválido -> 400', async () => { const r = await call('POST', '/alerts/sos', { cookie: 'JSESSIONID=juan', body: { deviceId: 'abc' } }); assert.strictEqual(r.status, 400); });
  await test('SOS ok: encola 2 contactos válidos', async () => {
    const r = await call('POST', '/alerts/sos', { cookie: 'JSESSIONID=juan', body: { deviceId: 10 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.queued, 2);
  });
  await test('SOS repetido en 30 s -> 429', async () => { const r = await call('POST', '/alerts/sos', { cookie: 'JSESSIONID=juan', body: { deviceId: 10 } }); assert.strictEqual(r.status, 429); });
  await test('cola: envía, y marca fallido definitivo el chat inexistente', async () => {
    await outbox.processBatch();
    const rows = db.prepare("select recipient,status from outbox order by id").all();
    const byR = Object.fromEntries(rows.map(r => [r.recipient, r.status]));
    assert.strictEqual(byR['777'], 'sent'); assert.strictEqual(byR['111'], 'sent'); assert.strictEqual(byR['222'], 'failed');
    const ann = fake.telegram.find(t => t.chat_id === '777'); assert.ok(ann.text.includes('Precio &lt;nuevo&gt;'));
    const sos = fake.telegram.find(t => t.chat_id === '111');
    assert.ok(sos.text.includes('Hilux &lt;ABC-123&gt;') && sos.text.includes('Av. 9 de Octubre'), sos.text);
    assert.ok(sos.reply_markup.inline_keyboard[0][0].url.includes('-2.17,-79.92'));
  });
  await test('reenvío sin clave -> 401', async () => { const r = await call('POST', '/traccar/positions', { body: {} }); assert.strictEqual(r.status, 401); });
  await test('reenvío con clave incorrecta -> 401', async () => { const r = await call('POST', '/traccar/positions?secret=nop', { body: {} }); assert.strictEqual(r.status, 401); });
  await test('Parqueo Seguro: activar por API guarda parkSafeUserId', async () => {
    const r = await call('POST', '/park-safe/10', { cookie: 'JSESSIONID=juan', body: { enabled: true } });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.attributes.parkSafe, true); assert.strictEqual(r.body.attributes.parkSafeUserId, 5);
  });
  await test('Parqueo Seguro: vehículo ajeno -> 404', async () => { const r = await call('POST', '/park-safe/20', { cookie: 'JSESSIONID=juan', body: { enabled: true } }); assert.strictEqual(r.status, 404); });
  const pos = (over = {}) => ({ id: 1, deviceId: 10, speed: 0, latitude: -2.1, longitude: -79.9, fixTime: '2026-10-04T21:00:00Z', attributes: { ignition: true, motion: false, ...over } });
  await test('Parqueo Seguro: posición sin ignición NO bloquea', async () => {
    await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position: pos({ ignition: false }) } });
    await sleep(200); assert.strictEqual(fake.commands.length, 0);
  });
  await test('Parqueo Seguro: 3 posiciones seguidas -> UN solo bloqueo y UNA alerta', async () => {
    const dev = JSON.parse(JSON.stringify(fake.devices[10]));
    await Promise.all([1,2,3].map(() => call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: dev, position: pos() } })));
    await sleep(400);
    assert.strictEqual(fake.commands.length, 1); assert.strictEqual(fake.commands[0].type, 'engineStop');
    assert.strictEqual(fake.devices[10].attributes.engineBlocked, true);
    const notes = db.prepare("select count(*) c from notifications where type='parkSafe'").get().c; assert.strictEqual(notes, 1);
    await outbox.processBatch();
    assert.ok(fake.telegram.some(t => t.chat_id === '555' && t.text.includes('PARQUEO SEGURO')));
  });
  await test('Parqueo Seguro: ya bloqueado no repite', async () => {
    await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position: pos() } });
    await sleep(200); assert.strictEqual(fake.commands.length, 1);
  });
  await test('Parqueo Seguro: desactivar quita parkSafeUserId', async () => {
    const r = await call('POST', '/park-safe/10', { cookie: 'JSESSIONID=juan', body: { enabled: false } });
    assert.strictEqual(r.body.attributes.parkSafe, false); assert.ok(!('parkSafeUserId' in r.body.attributes));
  });
  await test('Parqueo Seguro: no se activa con el vehículo encendido (409)', async () => {
    fake.positionAttributes[10] = { ignition: true };
    const r = await call('POST', '/park-safe/10', { cookie: 'JSESSIONID=juan', body: { enabled: true } });
    delete fake.positionAttributes[10];
    assert.strictEqual(r.status, 409); assert.ok(r.body.error.includes('encendido'));
  });
  await test('Parqueo Seguro: encendido en movimiento avisa una vez y bloquea al frenar', async () => {
    fake.devices[10].attributes.engineBlocked = false;
    let r = await call('POST', '/park-safe/10', { cookie: 'JSESSIONID=juan', body: { enabled: true } });
    assert.strictEqual(r.status, 200);
    const notes = () => db.prepare("select count(*) c from notifications where type='parkSafe'").get().c;
    const before = notes(); const cmds = fake.commands.length;
    const moving = { ...pos(), speed: 30 }; // 30 nudos ≈ 56 km/h
    await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position: moving } });
    await sleep(250);
    await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position: moving } });
    await sleep(250);
    assert.strictEqual(fake.commands.length, cmds, 'no bloquea en movimiento');
    assert.strictEqual(notes(), before + 1, 'avisa una sola vez');
    await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position: { ...pos(), speed: 5 } } });
    await sleep(300);
    assert.strictEqual(fake.commands.length, cmds + 1, 'bloquea al bajar de 20 km/h');
    assert.strictEqual(fake.devices[10].attributes.engineBlocked, true);
  });
  await test('Todos los dispositivos: asigna al usuario marcado los vehículos que le faltan', async () => {
    const allDevices = require(`${API}/modules/allDevices/service`);
    fake.users[6].attributes['velozatech.allDevices'] = true;
    const before = fake.permissions.length;
    const r = await allDevices.sync();
    delete fake.users[6].attributes['velozatech.allDevices'];
    assert.strictEqual(r.users, 1);
    assert.strictEqual(r.linked, 1);
    const added = fake.permissions.slice(before);
    assert.deepStrictEqual(added, [{ userId: 6, deviceId: 20 }]);
    fake.permissions.splice(before);
  });
  await test('Parqueo Seguro: diagnóstico explica lo que falta', async () => {
    const r = await call('GET', '/park-safe/10/status', { cookie: 'JSESSIONID=juan' });
    assert.strictEqual(r.status, 200); assert.ok(Array.isArray(r.body.checks));
    const ign = r.body.checks.find((c) => c.id === 'ignition');
    assert.strictEqual(ign.level, 'error'); assert.strictEqual(r.body.ready, false);
    const other = await call('GET', '/park-safe/20/status', { cookie: 'JSESSIONID=juan' });
    assert.strictEqual(other.status, 404);
    await call('POST', '/park-safe/10', { cookie: 'JSESSIONID=juan', body: { enabled: false } });
  });
  await test('SOS del GPS (evento reenviado) avisa a todos los usuarios del vehículo', async () => {
    const before = db.prepare("select count(*) c from outbox").get().c;
    await call('POST', '/traccar/events?secret=s3cr3t', { body: { event: { type: 'alarm', attributes: { alarm: 'sos' } }, device: fake.devices[10], position: pos() } });
    await sleep(300);
    const rows = db.prepare("select recipient from outbox where id > (select max(id) - 10 from outbox) and reference like 'notification:%'").all();
    const added = db.prepare("select count(*) c from outbox").get().c - before;
    assert.strictEqual(added, 4, 'esperaba 111,222,555,666'); // juan: 111,222,555 ; ana: 666
    const n = db.prepare("select id from notifications where type='sos' order by id desc limit 1").get();
    assert.strictEqual(db.prepare('select count(*) c from notification_recipients where notification_id=?').get(n.id).c, 2);
  });
  await test('evento que no es SOS se ignora', async () => {
    const before = db.prepare("select count(*) c from outbox").get().c;
    await call('POST', '/traccar/events?secret=s3cr3t', { body: { event: { type: 'ignitionOn', attributes: {} }, device: fake.devices[10] } });
    await sleep(150); assert.strictEqual(db.prepare("select count(*) c from outbox").get().c, before);
  });
  await test('CORS: dominio permitido recibe cabecera, otro no', async () => {
    let r = await call('GET', '/health', { headers: { Origin: 'https://ok.example' } }); assert.strictEqual(r.headers.get('access-control-allow-origin'), 'https://ok.example');
    r = await call('GET', '/health', { headers: { Origin: 'https://malo.example' } }); assert.strictEqual(r.headers.get('access-control-allow-origin'), null);
  });
  await test('admin ve la cola de envíos; usuario no', async () => {
    let r = await call('GET', '/admin/outbox', { cookie: 'JSESSIONID=admin' }); assert.ok(r.body.length >= 4);
    r = await call('GET', '/admin/outbox', { cookie: 'JSESSIONID=juan' }); assert.strictEqual(r.status, 403);
  });
  await test('ruta inexistente -> 404 JSON', async () => { const r = await call('GET', '/nada'); assert.strictEqual(r.status, 404); assert.ok(r.body.error); });


  // ---------------- Marca (branding) ----------------
  const PNG = 'data:image/png;base64,' + Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex').toString('base64');
  await test('marca: GET público con estructura completa', async () => {
    const r = await call('GET', '/platform-api/branding');
    assert.strictEqual(r.status, 200); assert.ok(r.body.logos.login && r.body.contact && 'primary' in r.body.colors);
  });
  await test('marca: usuario normal NO puede cambiarla', async () => {
    let r = await call('PUT', '/branding', { cookie: 'JSESSIONID=juan', body: { colors: { primary: '#ff0000' } } }); assert.strictEqual(r.status, 403);
    r = await call('POST', '/branding/assets/loginLight', { cookie: 'JSESSIONID=juan', body: { dataUrl: PNG } }); assert.strictEqual(r.status, 403);
    r = await call('PUT', '/branding', { body: { colors: { primary: '#ff0000' } } }); assert.strictEqual(r.status, 401);
  });
  await test('marca: admin guarda color, WhatsApp y web (normalizados)', async () => {
    const r = await call('PUT', '/branding', { cookie: 'JSESSIONID=admin', body: { appName: 'Velozatech', colors: { primary: '#e53935' }, contact: { whatsapp: '+593 99 123 4567', website: 'velozatech.com' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.colors.primary, '#E53935'); assert.strictEqual(r.body.contact.whatsapp, '593991234567'); assert.strictEqual(r.body.contact.website, 'https://velozatech.com/');
  });
  await test('marca: valida color y teléfono incorrectos', async () => {
    let r = await call('PUT', '/branding', { cookie: 'JSESSIONID=admin', body: { colors: { primary: 'rojo' } } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/branding', { cookie: 'JSESSIONID=admin', body: { contact: { whatsapp: '12' } } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/branding', { cookie: 'JSESSIONID=admin', body: { contact: { website: 'javascript:alert(1)' } } }); assert.strictEqual(r.status, 400);
  });
  let logoPath;
  await test('marca: admin sube logo PNG y se sirve con cabeceras seguras', async () => {
    const r = await call('POST', '/platform-api/branding/assets/loginLight', { cookie: 'JSESSIONID=admin', body: { dataUrl: PNG } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); logoPath = r.body.logos.login.light; assert.ok(logoPath.startsWith('uploads/branding/loginLight-'));
    const f = await fetch(`${B}/platform-api/${logoPath}`); assert.strictEqual(f.status, 200);
    assert.ok(f.headers.get('content-security-policy').includes('sandbox')); assert.strictEqual(f.headers.get('x-content-type-options'), 'nosniff');
  });
  await test('marca: reemplazar logo borra el archivo anterior', async () => {
    const r = await call('POST', '/branding/assets/loginLight', { cookie: 'JSESSIONID=admin', body: { dataUrl: PNG } });
    assert.notStrictEqual(r.body.logos.login.light, logoPath); await sleep(100);
    assert.ok(!fs.existsSync(path.join(TEST_UPLOADS, 'branding', path.basename(logoPath))));
  });
  await test('marca: rechaza SVG con script, archivo falso y formato no permitido', async () => {
    const evil = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>').toString('base64');
    let r = await call('POST', '/branding/assets/loginDark', { cookie: 'JSESSIONID=admin', body: { dataUrl: evil } }); assert.strictEqual(r.status, 400);
    const fake = 'data:image/png;base64,' + Buffer.from('<html>hola</html>').toString('base64');
    r = await call('POST', '/branding/assets/loginDark', { cookie: 'JSESSIONID=admin', body: { dataUrl: fake } }); assert.strictEqual(r.status, 400);
    r = await call('POST', '/branding/assets/background', { cookie: 'JSESSIONID=admin', body: { dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' } }); assert.strictEqual(r.status, 400);
    r = await call('POST', '/branding/assets/nada', { cookie: 'JSESSIONID=admin', body: { dataUrl: PNG } }); assert.strictEqual(r.status, 404);
  });
  await test('marca: SVG limpio sí se acepta', async () => {
    const ok = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="red"/></svg>').toString('base64');
    const r = await call('POST', '/branding/assets/sidebarCollapsedDark', { cookie: 'JSESSIONID=admin', body: { dataUrl: ok } }); assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  });
  await test('marca: quitar imagen vuelve a la de fábrica (null)', async () => {
    const r = await call('DELETE', '/branding/assets/loginLight', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.body.logos.login.light, null);
  });
  await test('marca: no se puede leer fuera de la carpeta de uploads', async () => {
    const f = await fetch(`${B}/uploads/../.env`); assert.notStrictEqual(f.status, 200);
  });

  // ---------------- Último acceso ----------------
  await test('último acceso: sin sesión -> 401', async () => {
    const r = await call('POST', '/activity/ping', { body: { client: 'web' } }); assert.strictEqual(r.status, 401);
  });
  await test('último acceso: ping guarda fecha y tipo de app', async () => {
    let r = await call('POST', '/activity/ping', { cookie: 'JSESSIONID=juan', body: { client: 'app' } });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.client, 'app'); assert.ok(Date.parse(r.body.lastSeenAt));
    r = await call('POST', '/platform-api/activity/ping', { cookie: 'JSESSIONID=admin', body: { client: 'raro' } });
    assert.strictEqual(r.body.client, 'web');
  });
  await test('último acceso: admin ve todos; usuario solo lo que Traccar le deja ver', async () => {
    let r = await call('GET', '/activity/users', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.body['5'].client, 'app'); assert.ok(r.body['1']);
    r = await call('GET', '/activity/users', { cookie: 'JSESSIONID=juan' });
    assert.ok(r.body['5']); assert.ok(!r.body['1'], 'juan no debe ver al admin');
  });

  // ---------------- Redes sociales ----------------
  await test('redes: acepta @usuario o enlace y rechaza otro sitio', async () => {
    let r = await call('PUT', '/branding', { cookie: 'JSESSIONID=admin', body: { contact: { instagram: '@velozatech', facebook: 'facebook.com/velozatech', youtube: 'velozatech', tiktok: 'https://www.tiktok.com/@velozatech' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.contact.instagram, 'https://www.instagram.com/velozatech');
    assert.strictEqual(r.body.contact.facebook, 'https://facebook.com/velozatech');
    assert.strictEqual(r.body.contact.youtube, 'https://www.youtube.com/@velozatech');
    assert.strictEqual(r.body.contact.tiktok, 'https://www.tiktok.com/@velozatech');
    r = await call('PUT', '/branding', { cookie: 'JSESSIONID=admin', body: { contact: { facebook: 'https://evil.com/velozatech' } } });
    assert.strictEqual(r.status, 400);
  });
  await test('PWA: manifest con nombre, color e íconos por defecto', async () => {
    const r = await call('GET', '/platform-api/manifest.webmanifest');
    assert.strictEqual(r.status, 200); assert.match(r.headers.get('content-type'), /manifest\+json/);
    assert.strictEqual(r.body.name, 'Velozatech'); assert.strictEqual(r.body.icons.length, 3);
  });
  await test('PWA: admin sube ícono y el manifest lo usa', async () => {
    let r = await call('POST', '/branding/assets/pwa512', { cookie: 'JSESSIONID=admin', body: { dataUrl: PNG } });
    assert.strictEqual(r.status, 200); assert.ok(r.body.pwa.icon512);
    r = await call('GET', '/manifest.webmanifest');
    assert.strictEqual(r.body.icons[1].src, `/platform-api/${(await call('GET', '/branding')).body.pwa.icon512}`);
  });

  // ---------------- Gerentes ----------------
  await test('gerentes: solo el admin crea enlaces; no a usuarios normales', async () => {
    let r = await call('PUT', '/tenants/7', { cookie: 'JSESSIONID=juan', body: {} }); assert.strictEqual(r.status, 403);
    r = await call('PUT', '/tenants/5', { cookie: 'JSESSIONID=admin', body: {} }); assert.strictEqual(r.status, 400, 'Juan no es gerente');
  });
  await test('gerentes: enlace automático a partir del nombre', async () => {
    const r = await call('PUT', '/tenants/7', { cookie: 'JSESSIONID=admin', body: {} });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.slug, 'transportes-nandu'); assert.strictEqual(r.body.linkPath, '/e/transportes-nandu'); assert.strictEqual(r.body.domain, null);
  });
  await test('gerentes: dominio propio normalizado y validado', async () => {
    let r = await call('PUT', '/tenants/7', { cookie: 'JSESSIONID=admin', body: { domain: 'HTTPS://Rastreo.Nandu.com/login' } });
    assert.strictEqual(r.body.domain, 'rastreo.nandu.com');
    r = await call('PUT', '/tenants/7', { cookie: 'JSESSIONID=admin', body: { domain: 'no es dominio' } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/tenants/7', { cookie: 'JSESSIONID=admin', body: { slug: 'admin' } }); assert.strictEqual(r.status, 400);
  });
  await test('gerentes: hereda la marca principal hasta que configura la suya', async () => {
    const r = await call('GET', '/branding', { cookie: 'JSESSIONID=gerente' });
    assert.strictEqual(r.body.tenant.slug, 'transportes-nandu'); assert.strictEqual(r.body.appName, 'Velozatech');
  });
  await test('gerentes: guarda su marca sin tocar la principal', async () => {
    let r = await call('PUT', '/tenant/me/branding', { cookie: 'JSESSIONID=gerente', body: { appName: 'Ñandú GPS', colors: { primary: '#00aa55' }, contact: { whatsapp: '593990001111' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.appName, 'Ñandú GPS');
    r = await call('POST', '/tenant/me/branding/assets/loginLight', { cookie: 'JSESSIONID=gerente', body: { dataUrl: PNG } }); assert.strictEqual(r.status, 200);
    r = await call('GET', '/branding'); assert.strictEqual(r.body.appName, 'Velozatech'); assert.strictEqual(r.body.tenant, null);
    r = await call('PUT', '/tenant/me/branding', { cookie: 'JSESSIONID=juan', body: { appName: 'X' } }); assert.strictEqual(r.status, 403);
  });
  await test('gerentes: sus usuarios, su dominio y su enlace ven su marca', async () => {
    let r = await call('GET', '/branding', { cookie: 'JSESSIONID=cliente8' }); assert.strictEqual(r.body.appName, 'Ñandú GPS'); assert.strictEqual(r.body.colors.primary, '#00AA55');
    r = await call('GET', '/branding', { headers: { 'X-Forwarded-Host': 'rastreo.nandu.com' } }); assert.strictEqual(r.body.appName, 'Ñandú GPS');
    r = await call('GET', '/branding?t=transportes-nandu'); assert.strictEqual(r.body.appName, 'Ñandú GPS');
    r = await call('GET', '/manifest.webmanifest?t=transportes-nandu'); assert.strictEqual(r.body.name, 'Ñandú GPS'); assert.strictEqual(r.body.start_url, '/e/transportes-nandu');
    r = await call('GET', '/branding', { cookie: 'JSESSIONID=juan' }); assert.strictEqual(r.body.appName, 'Velozatech');
  });
  await test('gerentes: el admin ve la lista y puede quitar la empresa', async () => {
    let r = await call('GET', '/tenants', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.body.length, 1);
    r = await call('DELETE', '/tenants/7', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 204);
    r = await call('GET', '/branding?t=transportes-nandu'); assert.strictEqual(r.body.appName, 'Velozatech');
  });

  // ---------------- Canales (traccar.xml) ----------------
  await test('canales: solo el admin', async () => {
    let r = await call('GET', '/channels', { cookie: 'JSESSIONID=juan' }); assert.strictEqual(r.status, 403);
    r = await call('GET', '/channels', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.file.writable, true); assert.strictEqual(r.body.channels.email.enabled, true); assert.strictEqual(r.body.channels.whatsapp.enabled, false);
  });
  await test('canales: WhatsApp se guarda como SMS HTTP sin devolver el token', async () => {
    let r = await call('PUT', '/channels/whatsapp', { cookie: 'JSESSIONID=admin', body: { url: 'nada' } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/channels/whatsapp', { cookie: 'JSESSIONID=admin', body: { method: 'POST', encoding: 'json', auth: 'none', url: 'http://waapi.velozatech.org/api/message?token=SECRETO123&to=%NUMBER%' } });
    assert.strictEqual(r.status, 400, 'falta %MESSAGE%');
    r = await call('PUT', '/channels/whatsapp', { cookie: 'JSESSIONID=admin', body: { method: 'POST', encoding: 'json', auth: 'none', url: 'http://waapi.velozatech.org/api/message?token=SECRETO123&to=%NUMBER%&message=%MESSAGE%' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.channels.whatsapp.enabled, true);
    assert.strictEqual(r.body.channels.whatsapp.method, 'POST');
    assert.match(r.body.channels.whatsapp.url, /token=•+&to=%NUMBER%&message=%MESSAGE%/);
    // volver a guardar con el token oculto lo conserva
    r = await call('PUT', '/channels/whatsapp', { cookie: 'JSESSIONID=admin', body: { method: 'POST', encoding: 'json', auth: 'none', url: r.body.channels.whatsapp.url } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(!JSON.stringify(r.body).includes('SECRETO123'), 'el token no debe volver al navegador');
    const text = fs.readFileSync(TEST_XML, 'utf8');
    assert.match(text, /<entry key='sms.http.url'>http:\/\/waapi.velozatech.org\/api\/message\?token=SECRETO123<\/entry>/);
    assert.match(text, /\{"token":"SECRETO123","to":"\{phone\}","message":"\{message\}"\}/);
    assert.match(text, /<entry key='notificator.types'>web,mail,sms<\/entry>/);
    assert.match(text, /<!-- mis puertos -->/, 'el resto del archivo queda igual');
    assert.ok(fs.readdirSync(path.join(TEST_CONF_DIR, 'backups')).length >= 1, 'copia de respaldo');
    assert.strictEqual(r.body.restart.pending, true);
  });
  await test('canales: Push valida la cuenta de servicio de Firebase', async () => {
    let r = await call('PUT', '/channels/push', { cookie: 'JSESSIONID=admin', body: { serviceAccount: '{"type":"otro"}' } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/channels/push', { cookie: 'JSESSIONID=admin', body: { serviceAccount: JSON.stringify({ type: 'service_account', project_id: 'velozatech-app', client_email: 'fcm@velozatech-app.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----\n' }) } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.channels.push.projectId, 'velozatech-app');
    assert.ok(!JSON.stringify(r.body).includes('PRIVATE KEY'));
  });
  await test('canales: desactivar quita el canal de notificator.types', async () => {
    const r = await call('PUT', '/channels/email', { cookie: 'JSESSIONID=admin', body: { enabled: false } });
    assert.strictEqual(r.body.channels.email.enabled, false);
    assert.match(fs.readFileSync(TEST_XML, 'utf8'), /<entry key='notificator.types'>web,sms,firebase<\/entry>/);
  });
  await test('canales: aplicar reinicia Traccar y confirma que responde', async () => {
    let r = await call('POST', '/channels/apply', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 202);
    for (let i = 0; i < 20 && r.body.restart.status !== 'ok'; i += 1) { await sleep(500); r = await call('GET', '/channels', { cookie: 'JSESSIONID=admin' }); }
    assert.strictEqual(r.body.restart.status, 'ok', JSON.stringify(r.body.restart)); assert.strictEqual(r.body.restart.pending, false);
  });
  await test('canales: prueba se envía con la sesión del admin', async () => {
    const r = await call('POST', '/channels/whatsapp/test', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.deepStrictEqual(fake.notifTests.at(-1), { uid: 1, type: 'sms' });
  });

  // ---------------- Perfiles de GPS ----------------
  await test('perfiles: un Teltonika recibe su regla automáticamente', async () => {
    await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position: { id: 501, deviceId: 10, protocol: 'teltonika', latitude: -2.1, longitude: -79.9, attributes: { io252: 1, power: 0.1, ignition: true } } } });
    await sleep(400);
    const rule = fake.computed.find((a) => a.description.includes('Teltonika'));
    assert.ok(rule, 'se creó la regla en Traccar'); assert.strictEqual(rule.attribute, 'alarm');
    assert.ok(fake.permissions.some((x) => x.deviceId === 10 && x.attributeId === rule.id), 'regla vinculada al equipo');
  });
  await test('perfiles: si el equipo cambia a GT06 se le quita la regla', async () => {
    await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position: { id: 502, deviceId: 10, protocol: 'gt06', attributes: { ignition: false } } } });
    await sleep(400);
    assert.ok(!fake.permissions.some((x) => x.deviceId === 10), 'regla desvinculada');
  });
  await test('perfiles: diagnóstico y sincronizar todos', async () => {
    let r = await call('POST', '/profiles/sync', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call('GET', '/profiles', { cookie: 'JSESSIONID=admin' });
    const tel = r.body.protocols.find((p) => p.id === 'teltonika'); const gt = r.body.protocols.find((p) => p.id === 'gt06');
    assert.ok('io252' in tel.observed.attributes); assert.strictEqual(tel.powerCut, 'rule');
    assert.ok(gt.observed.alarms.includes('powerCut')); assert.strictEqual(gt.devices, 2);
    r = await call('GET', '/profiles', { cookie: 'JSESSIONID=juan' }); assert.strictEqual(r.status, 403);
  });
  await test('perfiles: la regla vieja de Teltonika se corrige sola (Traccar 6.16: «variable alarm is undefined»)', async () => {
    const rule = fake.computed.find((x) => x.description.includes('Teltonika'));
    assert.match(rule.expression, /alarm \?\? \(\(io252 \?\? 0\) == 1/, 'la nueva no usa «alarm != null»');
    rule.expression = 'alarm != null ? alarm : ((io252 != null && io252 == 1) ? "powerCut" : null)';
    const profiles = require('../src/modules/profiles/service');
    assert.strictEqual(await profiles.refreshRules(), 1);
    assert.match(fake.computed.find((x) => x.id === rule.id).expression, /^alarm \?\?/);
    assert.strictEqual(await profiles.refreshRules(), 0, 'si ya está al día no la toca');
  });
  await test('perfiles: probar regla y ajustes de traccar.xml', async () => {
    let r = await call('POST', '/profiles/rules/teltonika-powercut/test', { cookie: 'JSESSIONID=admin', body: { deviceId: 10 } });
    assert.strictEqual(r.body.result, 'powerCut');
    r = await call('POST', '/profiles/settings', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 200);
    const text = fs.readFileSync(TEST_XML, 'utf8');
    assert.match(text, /event.ignoreDuplicateAlerts'>true/); assert.match(text, /computedAttributes.lastAttributes'>true/);
  });
  await test('íconos: subir, listar, descargar y quitar', async () => {
    // PNG 1x1 transparente
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    let r = await call('POST', '/icons', { cookie: 'JSESSIONID=juan', body: { name: 'x', type: 'normal', dataUrl: `data:image/png;base64,${png}` } });
    assert.strictEqual(r.status, 403, 'usuario normal no sube');
    r = await call('POST', '/icons', { cookie: 'JSESSIONID=admin', body: { name: 'Bus', type: 'otro', dataUrl: `data:image/png;base64,${png}` } });
    assert.strictEqual(r.status, 400, 'tipo inválido');
    r = await call('POST', '/icons', { cookie: 'JSESSIONID=admin', body: { name: 'Falso', type: 'normal', dataUrl: 'data:image/png;base64,aGVsbG8=' } });
    assert.strictEqual(r.status, 400, 'no es PNG');
    r = await call('POST', '/icons', { cookie: 'JSESSIONID=admin', body: { name: 'Bus escolar', type: 'rotating', dataUrl: `data:image/png;base64,${png}` } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body)); assert.strictEqual(r.body.width, 1); assert.match(r.body.url, /^uploads\/icons\/icon-.*\.png$/);
    const icon = r.body;
    r = await call('GET', '/icons', { cookie: 'JSESSIONID=juan' });
    assert.strictEqual(r.status, 200); assert.ok(r.body.some((i) => i.id === icon.id && i.type === 'rotating'));
    r = await call('GET', `/${icon.url}`); assert.strictEqual(r.status, 200, 'se descarga el PNG');
    r = await call('DELETE', `/icons/${icon.id}`, { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 200);
    r = await call('GET', '/icons', { cookie: 'JSESSIONID=admin' }); assert.ok(!r.body.some((i) => i.id === icon.id));
    r = await call('GET', `/${icon.url}`); assert.strictEqual(r.status, 404, 'archivo borrado');
  });
  await test('rutas: máquina de estados (inicio, desvío, fin)', () => {
    const routes = require(`${API}/modules/routes/service`);
    const route = { line: [{ lat: -2.17, lon: -79.92 }, { lat: -2.16, lon: -79.91 }, { lat: -2.15, lon: -79.90 }], width: 100, radius: 150 };
    route.start = route.line[0]; route.end = route.line[2];
    let st = { atStart: false, active: false, deviated: false, offCount: 0, startedAt: null };
    const go = (lat, lon) => { const r = routes.step(st, route, { lat, lon }); st = r.state; return r.events.map((e) => e.type); };
    assert.deepStrictEqual(go(-2.165, -79.915), [], 'sin pasar por el inicio no empieza');
    assert.deepStrictEqual(go(-2.1699, -79.9199), []);
    assert.deepStrictEqual(go(-2.165, -79.915), ['routeStart']);
    assert.deepStrictEqual(go(-2.165, -79.905), [], 'un solo punto fuera no es desvío');
    assert.deepStrictEqual(go(-2.1648, -79.9048), ['routeDeviation']);
    assert.deepStrictEqual(go(-2.1647, -79.9047), [], 'no repite el desvío');
    assert.deepStrictEqual(go(-2.155, -79.905), []);
    assert.deepStrictEqual(go(-2.1501, -79.9001), ['routeEnd']);
  });
  await test('rutas: configurar alertas (permisos y canales)', async () => {
    let r = await call('GET', '/route-alerts', { cookie: 'JSESSIONID=juan' });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.alerts.routeStart.enabled, false); assert.strictEqual(r.body.channels.telegram, true);
    r = await call('PUT', '/route-alerts/routeStart', { cookie: 'JSESSIONID=juan', body: { routeIds: [31], channels: ['web'] } });
    assert.strictEqual(r.status, 403, 'ruta ajena');
    r = await call('PUT', '/route-alerts/otra', { cookie: 'JSESSIONID=juan', body: {} }); assert.strictEqual(r.status, 404);
    for (const type of ['routeStart', 'routeDeviation', 'routeEnd']) {
      r = await call('PUT', `/route-alerts/${type}`, { cookie: 'JSESSIONID=juan', body: { routeIds: type === 'routeStart' ? [30] : null, channels: ['web', 'telegram'] } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    }
    assert.deepStrictEqual(r.body.alerts.routeStart.routeIds, [30]); assert.strictEqual(r.body.alerts.routeEnd.enabled, true);
  });
  await test('rutas: con las posiciones de Traccar avisa inicio, desvío y fin (web + Telegram)', async () => {
    const before = fake.telegram.length;
    const pos = async (lat, lon, i) => { await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position: { id: 700 + i, deviceId: 10, latitude: lat, longitude: lon, fixTime: new Date(Date.now() + i * 60000).toISOString(), attributes: {} } } }); await sleep(250); };
    const track = [[-2.1699, -79.9199], [-2.165, -79.915], [-2.165, -79.905], [-2.1648, -79.9048], [-2.155, -79.905], [-2.1501, -79.9001]];
    for (let i = 0; i < track.length; i += 1) await pos(track[i][0], track[i][1], i);
    await sleep(2500);
    const types = db.prepare("SELECT n.type FROM notifications n JOIN notification_recipients r ON r.notification_id = n.id WHERE r.user_id = 5 AND n.type LIKE 'route%' ORDER BY n.id").all().map((x) => x.type);
    assert.deepStrictEqual(types, ['routeStart', 'routeDeviation', 'routeEnd']);
    const sent = fake.telegram.slice(before).filter((m) => m.chat_id === '555').map((m) => m.text);
    assert.ok(sent.some((t) => t.includes('INICIO DE RUTA') && t.includes('Ruta Centro')), 'Telegram inicio');
    assert.ok(sent.some((t) => t.includes('DESVÍO DE RUTA')), 'Telegram desvío');
    assert.ok(sent.some((t) => t.includes('FIN DE RUTA')), 'Telegram fin');
  });
  await test('canales: WhatsApp de la API usa la configuración de Servidor → Canales (traccar.xml)', async () => {
    const http = require('http');
    const got = [];
    const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { got.push({ type: req.headers['content-type'], body: b }); res.end('ok'); }); }).listen(18091);
    const xmlText = fs.readFileSync(TEST_XML, 'utf8');
    fs.writeFileSync(TEST_XML, xmlText.replace('</properties>', "    <entry key='sms.http.url'>http://127.0.0.1:18091/send</entry>\n    <entry key='sms.http.template'>{\"token\":\"T1\",\"to\":\"{phone}\",\"message\":\"{message}\"}</entry>\n</properties>").replace(/notificator.types'>[^<]*/, "notificator.types'>web,mail,sms"));
    require(`${API}/integrations/channelConfig`).invalidate();
    const delivery = require(`${API}/modules/delivery/service`);
    assert.strictEqual(require(`${API}/integrations/channelConfig`).enabledChannels().whatsapp, true);
    const r = delivery.deliver({ users: [{ id: 5, phone: '+593 99 123 4567', attributes: {} }], channels: ['whatsapp'], title: 'Prueba', message: 'Hola "mundo"', type: 'test' });
    assert.strictEqual(r.whatsappQueued, 1);
    await outbox.processBatch();
    srv.close();
    assert.strictEqual(got.length, 1, 'se llamó a la API de WhatsApp');
    const body = JSON.parse(got[0].body);
    assert.strictEqual(body.token, 'T1'); assert.strictEqual(body.to, '+593991234567'); assert.match(body.message, /Hola "mundo"/);
    fs.writeFileSync(TEST_XML, xmlText); require(`${API}/integrations/channelConfig`).invalidate();
  });
  await test('foto del vehículo: subir, ver, permisos y borrar', async () => {
    // PNG 2x2 rojo
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==';
    let r = await call('POST', '/devices/20/photo', { cookie: 'JSESSIONID=juan', body: { dataUrl: `data:image/png;base64,${png}` } });
    assert.strictEqual(r.status, 404, 'vehículo ajeno');
    r = await call('POST', '/devices/10/photo', { cookie: 'JSESSIONID=juan', body: { dataUrl: 'data:image/png;base64,aGVsbG8=' } });
    assert.strictEqual(r.status, 400, 'no es imagen');
    r = await call('POST', '/devices/10/photo', { cookie: 'JSESSIONID=juan', body: { dataUrl: `data:image/png;base64,${png}` } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.match(r.body.url, /^uploads\/devices\/device-10-.*\.(webp|png)$/);
    const first = r.body.url; if (process.env.SHOW) console.log('foto:', first, r.body.width);
    r = await call('GET', `/${first}`); assert.strictEqual(r.status, 200);
    r = await call('GET', '/devices/10/photo', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.body.url, first, 'otro usuario con acceso la ve');
    r = await call('POST', '/devices/10/photo', { cookie: 'JSESSIONID=juan', body: { dataUrl: `data:image/png;base64,${png}` } });
    r = await call('GET', `/${first}`); assert.strictEqual(r.status, 404, 'la foto anterior se borró');
    r = await call('DELETE', '/devices/10/photo', { cookie: 'JSESSIONID=juan' }); assert.strictEqual(r.body.url, null);
    r = await call('GET', '/devices/10/photo', { cookie: 'JSESSIONID=juan' }); assert.strictEqual(r.body.url, null);
  });
  await test('foto de perfil: subir, ver en mensajes y quitar', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==';
    let r = await call('POST', '/users/me/photo', { cookie: 'JSESSIONID=admin', body: { dataUrl: 'data:image/png;base64,aGVsbG8=' } });
    assert.strictEqual(r.status, 400, 'no es imagen');
    r = await call('POST', '/users/me/photo', { cookie: 'JSESSIONID=admin', body: { dataUrl: `data:image/png;base64,${png}` } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.match(r.body.url, /^uploads\/users\/user-1-/);
    const url = r.body.url;
    r = await call('GET', `/${url}`); assert.strictEqual(r.status, 200);
    r = await call('GET', '/messages/contacts', { cookie: 'JSESSIONID=gerente' });
    assert.strictEqual(r.body.find((c) => c.id === 1).photo, url, 'los contactos ven la foto');
    r = await call('DELETE', '/users/me/photo', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.body.url, null);
    r = await call('GET', `/${url}`); assert.strictEqual(r.status, 404, 'el archivo se borró');
  });
  await test('mensajes: contactos según el rol (admin, gerente, usuario)', async () => {
    let r = await call('GET', '/messages/contacts', { cookie: 'JSESSIONID=juan' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.map((c) => c.id), [0], 'un usuario normal solo ve al asistente (el bot lo conecta con una persona)');
    assert.strictEqual(r.body[0].role, 'bot');
    r = await call('GET', '/messages/contacts', { cookie: 'JSESSIONID=gerente' });
    assert.deepStrictEqual(r.body.map((c) => c.id).sort(), [0, 1, 8], 'el gerente ve al asistente, al admin y a sus usuarios');
    r = await call('GET', '/messages/contacts', { cookie: 'JSESSIONID=cliente8' });
    assert.deepStrictEqual(r.body.map((c) => c.id), [0], 'el usuario de un gerente también ve solo al asistente');
    r = await call('GET', '/messages/contacts', { cookie: 'JSESSIONID=admin' });
    assert.ok([5, 6, 7, 8].every((id) => r.body.some((c) => c.id === id)), 'el admin ve a todos');
  });
  await test('mensajes: enviar, no leídos, leer y responder', async () => {
    let r = await call('POST', '/messages/thread/8', { cookie: 'JSESSIONID=juan', body: { body: 'hola' } });
    assert.strictEqual(r.status, 403, 'juan no puede escribir a un usuario de otro gerente');
    r = await call('POST', '/messages/thread/7', { cookie: 'JSESSIONID=cliente8', body: { body: 'hola' } });
    assert.strictEqual(r.status, 403, 'sin pasar por el asistente, el usuario no escribe directo a su gerente');
    // El asistente lo conecta con su gerente (deja un aviso en el chat del gerente).
    await call('GET', '/messages/thread/0', { cookie: 'JSESSIONID=cliente8' });
    r = await call('POST', '/messages/thread/0', { cookie: 'JSESSIONID=cliente8', body: { option: 'human' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.replies.at(-1).meta.card.userId, 7, 'lo conecta con su gerente');
    r = await call('POST', '/messages/thread/7', { cookie: 'JSESSIONID=cliente8', body: { body: '  ' } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/messages/thread/7', { cookie: 'JSESSIONID=cliente8', body: { body: 'Hola, mi carro no reporta' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body)); assert.strictEqual(r.body.mine, true);
    r = await call('GET', '/messages/unread', { cookie: 'JSESSIONID=gerente' });
    assert.strictEqual(r.body.count, 2, 'el aviso del asistente y el mensaje'); assert.strictEqual(r.body.latest[0].fromName, 'Chofer de Ñandú');
    r = await call('GET', '/messages/contacts', { cookie: 'JSESSIONID=gerente' });
    assert.strictEqual(r.body[0].id, 0, 'el asistente siempre va primero'); assert.strictEqual(r.body[1].id, 8, 'después, la conversación con mensajes'); assert.strictEqual(r.body[1].unread, 2);
    r = await call('GET', '/messages/thread/8', { cookie: 'JSESSIONID=gerente' });
    assert.strictEqual(r.body.messages.length, 2); assert.strictEqual(r.body.messages[0].mine, false);
    r = await call('GET', '/messages/unread', { cookie: 'JSESSIONID=gerente' }); assert.strictEqual(r.body.count, 0, 'al abrir la conversación queda leída');
    r = await call('POST', '/messages/thread/8', { cookie: 'JSESSIONID=gerente', body: { body: 'Ya lo revisamos' } });
    const lastId = r.body.id;
    r = await call('GET', `/messages/thread/7?after=${lastId - 1}`, { cookie: 'JSESSIONID=cliente8' });
    assert.strictEqual(r.body.messages.length, 1); assert.strictEqual(r.body.messages[0].body, 'Ya lo revisamos');
    r = await call('POST', '/messages/thread/1', { cookie: 'JSESSIONID=juan', body: { body: 'Hola admin' } });
    assert.strictEqual(r.status, 403, 'el usuario no escribe directo al admin: pasa por el asistente');
    r = await call('POST', '/messages/thread/5', { cookie: 'JSESSIONID=admin', body: { body: 'Hola Juan' } });
    assert.strictEqual(r.status, 201, 'el admin sí le escribe');
    r = await call('POST', '/messages/thread/1', { cookie: 'JSESSIONID=juan', body: { body: 'Hola admin' } });
    assert.strictEqual(r.status, 201, 'y desde entonces Juan puede responderle');
  });
  // ---------------- Respaldos ----------------
  const zlibT = require('zlib');
  const backupsSvc = require(`${API}/modules/backups/service`);
  const setDb = (entries) => {
    let text = fs.readFileSync(TEST_XML, 'utf8').replace(/[ \t]*<entry key='database\.[^']+'>[^<]*<\/entry>\r?\n/g, '');
    const lines = Object.entries(entries).map(([k, v]) => `    <entry key='${k}'>${v}</entry>`).join('\n');
    fs.writeFileSync(TEST_XML, text.replace('</properties>', `${lines}\n</properties>`));
  };
  const waitJob = async (id) => {
    let r;
    for (let i = 0; i < 100; i += 1) { r = await call('GET', `/backups/jobs/${id}`, { cookie: 'JSESSIONID=admin' }); if (r.body.status !== 'running') return r.body; await sleep(100); }
    throw new Error('el trabajo no terminó');
  };
  const dbLog = () => (fs.existsSync(FAKE_DB_LOG) ? fs.readFileSync(FAKE_DB_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  setDb({ 'database.driver': 'org.h2.Driver', 'database.url': 'jdbc:h2:./data/database;MODE=MySQL', 'database.user': 'sa', 'database.password': '' });

  await test('respaldos: solo el administrador', async () => {
    let r = await call('GET', '/backups'); assert.strictEqual(r.status, 401);
    r = await call('GET', '/backups', { cookie: 'JSESSIONID=juan' }); assert.strictEqual(r.status, 403);
    r = await call('POST', '/backups/run', { cookie: 'JSESSIONID=juan' }); assert.strictEqual(r.status, 403);
    r = await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=juan', body: { schedule: { type: 'auto' } } }); assert.strictEqual(r.status, 403);
    r = await call('GET', '/backups/drive/auth', { cookie: 'JSESSIONID=juan' }); assert.strictEqual(r.status, 403);
  });
  await test('respaldos: estado inicial, hora del servidor y base H2', async () => {
    const r = await call('GET', '/platform-api/backups', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.settings.retention, { enabled: false, days: 90 });
    assert.strictEqual(r.body.settings.schedule.type, 'manual'); assert.strictEqual(r.body.settings.schedule.keep, 7);
    assert.strictEqual(r.body.server.timeZone, 'America/Guayaquil'); assert.match(r.body.server.local, /^\d{4}-\d\d-\d\d \d\d:\d\d$/); assert.strictEqual(r.body.server.utcOffset, 'UTC-05:00');
    assert.strictEqual(r.body.database.type, 'h2'); assert.strictEqual(r.body.database.sizeBytes, 4500); assert.strictEqual(r.body.database.canQuery, false);
    assert.ok(!JSON.stringify(r.body).includes('password'));
    assert.deepStrictEqual(r.body.files, []); assert.strictEqual(r.body.drive.connected, false);
  });
  await test('respaldos: validación de ajustes', async () => {
    let r = await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=admin', body: { retention: { enabled: false, days: 5 } } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=admin', body: { retention: { days: 3651 } } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=admin', body: { schedule: { periodDays: 5 } } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=admin', body: { schedule: { hour: 24 } } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=admin', body: { retention: { enabled: true, days: 90 } } });
    assert.strictEqual(r.status, 400); assert.match(r.body.error, /H2/);
    r = await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=admin', body: { retention: { days: 60 }, schedule: { type: 'auto', periodDays: 2, hour: 3, keep: 5 } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.settings.schedule, { type: 'auto', periodDays: 2, hour: 3, keep: 5 }); assert.strictEqual(r.body.settings.retention.days, 60);
  });
  let h2Files;
  await test('respaldos: copia con base H2 + base de la API (comprimidas)', async () => {
    const r = await call('POST', '/backups/run', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 202); assert.strictEqual(r.body.job.status, 'running');
    const job = await waitJob(r.body.job.id);
    assert.strictEqual(job.status, 'ok', JSON.stringify(job)); assert.strictEqual(job.files.length, 2);
    h2Files = job.files;
    const h2 = job.files.find((n) => n.startsWith('traccar-')); const api = job.files.find((n) => n.startsWith('platform-api-'));
    assert.match(h2, /^traccar-\d{8}-\d{4}\.mv\.db\.gz$/); assert.match(api, /^platform-api-\d{8}-\d{4}\.db\.gz$/);
    assert.strictEqual(zlibT.gunzipSync(fs.readFileSync(path.join(TEST_BACKUPS, h2))).toString(), 'H2 FALSA '.repeat(500));
    assert.strictEqual(zlibT.gunzipSync(fs.readFileSync(path.join(TEST_BACKUPS, api))).subarray(0, 15).toString(), 'SQLite format 3');
    const v = await call('GET', '/backups', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(v.body.files.length, 2); assert.strictEqual(v.body.lastBackup.status, 'ok'); assert.strictEqual(v.body.running, null);
  });
  await test('respaldos: descargar con la sesión, y nada fuera de la carpeta', async () => {
    const name = h2Files[0];
    let r = await fetch(`${B}/backups/files/${name}/download`, { headers: { Cookie: 'JSESSIONID=admin' } });
    assert.strictEqual(r.status, 200); assert.match(r.headers.get('content-disposition'), new RegExp(`attachment; filename="${name}"`));
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(fs.readFileSync(path.join(TEST_BACKUPS, name))));
    r = await fetch(`${B}/backups/files/${name}/download`, { headers: { Cookie: 'JSESSIONID=juan' } }); assert.strictEqual(r.status, 403);
    for (const bad of ['..%2F..%2Fetc%2Fpasswd', '..%2Ftraccar.xml', 'traccar.xml', '.platform-api-20260101-0000.db.tmp', 'traccar-20260101-0000.sql.gz%00.txt']) {
      r = await call('GET', `/backups/files/${bad}/download`, { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 400, bad);
      r = await call('DELETE', `/backups/files/${bad}`, { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 400, bad);
    }
    r = await call('GET', '/backups/files/traccar-20200101-0000.sql.gz/download', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 404);
  });
  await test('respaldos: MySQL con mysqldump (clave por entorno, nunca en argumentos)', async () => {
    setDb({ 'database.driver': 'com.mysql.cj.jdbc.Driver', 'database.url': 'jdbc:mysql://db.local:3307/traccar?serverTimezone=UTC&amp;useSSL=false', 'database.user': 'traccar', 'database.password': 'cl@ve secreta' });
    const r = await call('POST', '/backups/run', { cookie: 'JSESSIONID=admin' });
    const job = await waitJob(r.body.job.id);
    assert.strictEqual(job.status, 'ok', JSON.stringify(job));
    const sql = job.files.find((n) => n.startsWith('traccar-')); assert.match(sql, /^traccar-\d{8}-\d{4}-2\.sql\.gz$|^traccar-\d{8}-\d{4}\.sql\.gz$/);
    assert.match(zlibT.gunzipSync(fs.readFileSync(path.join(TEST_BACKUPS, sql))).toString(), /MySQL dump falso/);
    const call1 = dbLog().find((l) => l.tool === 'mysqldump');
    assert.strictEqual(call1.pwd, 'cl@ve secreta'); assert.ok(!call1.argv.some((a) => a.includes('cl@ve')));
    for (const flag of ['--single-transaction', '--quick', '--routines', 'db.local', '3307', 'traccar']) assert.ok(call1.argv.includes(flag), flag);
  });
  await test('respaldos: tamaño de la base, dato más antiguo y limpieza del historial (MySQL)', async () => {
    let r = await call('GET', '/backups?refresh=1', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.body.database.type, 'mysql'); assert.strictEqual(r.body.database.canQuery, true, JSON.stringify(r.body.database));
    assert.strictEqual(r.body.database.sizeBytes, 52428800); assert.strictEqual(r.body.database.oldest, '2026-07-01T10:00:00.000Z');
    assert.strictEqual(r.body.database.host, 'db.local'); assert.ok(!JSON.stringify(r.body).includes('cl@ve'));
    r = await call('POST', '/backups/cleanup', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 400, 'sin activar no limpia');
    r = await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=admin', body: { retention: { enabled: true, days: 90 } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.deepStrictEqual(r.body.settings.retention, { enabled: true, days: 90 });
    r = await call('POST', '/backups/cleanup', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 202);
    const job = await waitJob(r.body.job.id);
    assert.strictEqual(job.status, 'ok', JSON.stringify(job)); assert.strictEqual(job.result.positions, 12); assert.strictEqual(job.result.events, 7);
    const deletes = dbLog().filter((l) => l.tool === 'mysql' && /DELETE/.test(l.sql));
    const pos = deletes.find((l) => /tc_positions/.test(l.sql));
    assert.match(pos.sql, /id NOT IN \(SELECT positionid FROM tc_devices WHERE positionid IS NOT NULL\)/); assert.match(pos.sql, /LIMIT 10000/);
    const cutoff = /fixtime < '([^']+)'/.exec(pos.sql)[1];
    const days = (Date.now() - Date.parse(`${cutoff.replace(' ', 'T')}Z`)) / 86400000; assert.ok(days > 89.9 && days < 90.1, String(days));
    assert.ok(deletes.every((l) => l.pwd === 'cl@ve secreta' && !l.argv.join(' ').includes('cl@ve')));
    r = await call('GET', '/backups', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.body.lastCleanup.result.positions, 12);
  });
  await test('respaldos: programador automático (copia + limpieza, sin repetir)', async () => {
    const v = await call('GET', '/backups', { cookie: 'JSESSIONID=admin' });
    const hour = Number(v.body.server.local.slice(11, 13));
    await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=admin', body: { schedule: { type: 'auto', periodDays: 1, hour: (hour + 1) % 24, keep: 5 } } });
    assert.strictEqual(backupsSvc.tick(), null, 'otra hora: no hace nada');
    await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=admin', body: { schedule: { hour } } });
    const before = db.prepare('select count(*) c from backup_runs').get().c;
    const running = backupsSvc.tick(); assert.ok(running, 'debía arrancar'); await running;
    const runs = db.prepare('select kind, trigger, status from backup_runs where id > (select max(id) - 2 from backup_runs) order by id').all();
    assert.strictEqual(db.prepare('select count(*) c from backup_runs').get().c - before, 2);
    assert.deepStrictEqual(runs.map((x) => `${x.kind}:${x.trigger}:${x.status}`), ['backup:auto:ok', 'cleanup:auto:ok']);
    assert.strictEqual(backupsSvc.tick(), null, 'no se repite en la misma hora');
  });
  await test('respaldos: guarda solo las últimas N copias y se pueden borrar', async () => {
    let r = await call('PUT', '/backups/settings', { cookie: 'JSESSIONID=admin', body: { schedule: { keep: 1 } } });
    const groups = new Set(r.body.files.map((f) => f.group)); assert.strictEqual(groups.size, 1, JSON.stringify(r.body.files));
    const name = r.body.files[0].name;
    r = await call('DELETE', `/backups/files/${name}`, { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 200); assert.ok(!r.body.files.some((f) => f.name === name));
    r = await call('DELETE', `/backups/files/${name}`, { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 404);
  });
  await test('respaldos: sin pg_dump -> mensaje claro en español', async () => {
    setDb({ 'database.driver': 'org.postgresql.Driver', 'database.url': 'jdbc:postgresql://localhost/traccar', 'database.user': 'traccar', 'database.password': 'x' });
    const r = await call('POST', '/backups/run', { cookie: 'JSESSIONID=admin' });
    const job = await waitJob(r.body.job.id);
    setDb({ 'database.driver': 'com.mysql.cj.jdbc.Driver', 'database.url': 'jdbc:mysql://db.local:3307/traccar', 'database.user': 'traccar', 'database.password': 'cl@ve secreta' });
    assert.strictEqual(job.status, 'error'); assert.match(job.message, /No se encontró pg_dump en el servidor\. Instálalo con: sudo apt install postgresql-client/);
    assert.ok(job.files.some((n) => n.startsWith('platform-api-')), 'la base de la API sí se copió');
    assert.ok(!fs.readdirSync(TEST_BACKUPS).some((n) => n.endsWith('.part')));
  });
  let driveState;
  await test('Drive: guardar cliente (el secreto nunca vuelve) y URL de permiso con state', async () => {
    let r = await call('PUT', '/backups/drive', { cookie: 'JSESSIONID=admin', body: { clientId: 'malo con espacios' } }); assert.strictEqual(r.status, 400);
    r = await call('GET', '/backups/drive/auth', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.status, 400, 'sin cliente no hay permiso');
    r = await call('PUT', '/backups/drive', { cookie: 'JSESSIONID=admin', body: { clientId: '1234-abc.apps.googleusercontent.com', clientSecret: 'GOCSPX-secreto_123' } });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.hasSecret, true); assert.ok(!JSON.stringify(r.body).includes('GOCSPX'));
    r = await call('GET', '/backups', { cookie: 'JSESSIONID=admin' }); assert.ok(!JSON.stringify(r.body).includes('GOCSPX'));
    r = await call('GET', `/backups/drive/auth?base=${encodeURIComponent('http://127.0.0.1:18100/platform-api')}`, { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const url = new URL(r.body.url);
    assert.strictEqual(url.searchParams.get('client_id'), '1234-abc.apps.googleusercontent.com');
    assert.strictEqual(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:18100/platform-api/backups/drive/callback');
    assert.strictEqual(url.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file');
    assert.strictEqual(url.searchParams.get('access_type'), 'offline'); assert.strictEqual(url.searchParams.get('prompt'), 'consent');
    driveState = url.searchParams.get('state'); assert.ok(driveState.length >= 32);
    r = await call('GET', `/backups/drive/auth?base=${encodeURIComponent('https://otro-sitio.com/x')}`, { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(new URL(r.body.url).searchParams.get('redirect_uri'), 'http://127.0.0.1:18100/backups/drive/callback', 'base de otro dominio se ignora');
    driveState = new URL(r.body.url).searchParams.get('state');
  });
  await test('Drive: callback con state falso se rechaza; con el bueno guarda la cuenta', async () => {
    let r = await call('GET', '/backups/drive/callback?code=good-code&state=falso');
    assert.strictEqual(r.status, 400); assert.match(r.body, /caducó o no es válido/);
    r = await call('GET', `/platform-api/backups/drive/callback?code=good-code&state=${driveState}`);
    assert.strictEqual(r.status, 200, r.body); assert.match(r.body, /Google Drive conectado/); assert.match(r.body, /postMessage/);
    const exchange = fake.google.tokenCalls.find((t) => t.grant_type === 'authorization_code');
    assert.strictEqual(exchange.client_secret, 'GOCSPX-secreto_123'); assert.strictEqual(exchange.redirect_uri, 'http://127.0.0.1:18100/backups/drive/callback');
    r = await call('GET', `/backups/drive/callback?code=good-code&state=${driveState}`); assert.strictEqual(r.status, 400, 'el state es de un solo uso');
    r = await call('GET', '/backups', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.body.drive.connected, true); assert.strictEqual(r.body.drive.email, 'dueno@gmail.com');
    assert.ok(!JSON.stringify(r.body).includes('rt-1') && !JSON.stringify(r.body).includes('at-1'));
    const folder = Object.values(fake.google.files).find((f) => f.mimeType === 'application/vnd.google-apps.folder');
    assert.strictEqual(folder.name, 'Velozatech respaldos');
  });
  await test('Drive: cada respaldo se sube (reanudable) y se guardan solo los últimos N', async () => {
    let r = await call('PUT', '/backups/drive', { cookie: 'JSESSIONID=admin', body: { upload: true } }); assert.strictEqual(r.body.upload, true);
    const folder = Object.values(fake.google.files).find((f) => f.mimeType === 'application/vnd.google-apps.folder');
    for (let i = 0; i < 2; i += 1) {
      r = await call('POST', '/backups/run', { cookie: 'JSESSIONID=admin' });
      const job = await waitJob(r.body.job.id);
      assert.strictEqual(job.status, 'ok', JSON.stringify(job)); assert.strictEqual(job.drive.ok, true, JSON.stringify(job.drive)); assert.strictEqual(job.drive.uploaded.length, 2);
    }
    const inFolder = Object.values(fake.google.files).filter((f) => (f.parents || []).includes(folder.id));
    assert.strictEqual(inFolder.length, 2, 'keep=1: solo la última copia (2 archivos)'); assert.ok(inFolder.every((f) => f.gzipMagic));
    const local = fs.readdirSync(TEST_BACKUPS).filter((n) => n.endsWith('.gz')).sort();
    assert.deepStrictEqual(inFolder.map((f) => f.name).sort(), local);
    r = await call('GET', '/backups', { cookie: 'JSESSIONID=admin' }); assert.strictEqual(r.body.drive.lastUpload.ok, true);
  });
  await test('Drive: renueva solo el token vencido y sigue subiendo', async () => {
    const row = db.prepare("select value from backup_settings where key = 'drive'").get();
    db.prepare("update backup_settings set value = ? where key = 'drive'").run(JSON.stringify({ ...JSON.parse(row.value), accessExpires: 0 }));
    const r = await call('POST', '/backups/run', { cookie: 'JSESSIONID=admin' });
    const job = await waitJob(r.body.job.id);
    assert.strictEqual(job.drive.ok, true, JSON.stringify(job.drive));
    const refresh = fake.google.tokenCalls.filter((t) => t.grant_type === 'refresh_token');
    assert.strictEqual(refresh.length, 1); assert.strictEqual(refresh[0].refresh_token, 'rt-1');
  });
  await test('Drive: desconectar revoca el token', async () => {
    const r = await call('POST', '/backups/drive/disconnect', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.connected, false); assert.strictEqual(r.body.upload, false); assert.strictEqual(r.body.hasSecret, true);
    assert.ok(fake.google.revoked.includes('rt-1'));
  });
  await test('cola de Traccar: en orden por vehículo y, si se acumula, solo la más nueva de cada uno', async () => {
    const { createQueue } = require(`${API}/modules/traccarEvents/queue`);
    const seen = []; let active = 0; let maxActive = 0;
    const q = createQueue({ name: 'prueba', concurrency: 2, maxLength: 6, coalesce: true, run: async (item) => {
      active += 1; maxActive = Math.max(maxActive, active); await sleep(5); seen.push(item); active -= 1;
    } });
    for (let i = 0; i < 4; i += 1) { q.push(1, { d: 1, i }); q.push(2, { d: 2, i }); }
    await q.idle();
    assert.ok(maxActive <= 2, `a la vez: ${maxActive}`);
    for (const d of [1, 2]) {
      const order = seen.filter((x) => x.d === d).map((x) => x.i);
      assert.deepStrictEqual(order, [...order].sort(), `orden del vehículo ${d}`);
      assert.strictEqual(order[order.length - 1], 3, 'la más nueva siempre llega');
    }
    assert.ok(seen.length < 8 && q.stats().dropped > 0, 'se omitieron las intermedias');
  });
  await test('Traccar puede reenviar un lote (lista) de posiciones', async () => {
    const router = require(`${API}/modules/traccarEvents/routes`);
    const before = fake.commands.length;
    const r = await call('POST', '/traccar/positions?secret=s3cr3t', { body: [{ device: { id: 999, name: 'Lote', attributes: {} }, position: { id: 1, deviceId: 999, latitude: -2.1, longitude: -79.9, fixTime: new Date().toISOString(), attributes: {} } }, { nada: true }] });
    assert.strictEqual(r.status, 202);
    await router.idle();
    assert.strictEqual(fake.commands.length, before);
    assert.ok(require(`${API}/modules/allDevices/service`)._known.has(999), 'se procesó la posición del lote');
  });
  await test('caché: pedidos iguales a la vez comparten una sola consulta; si falla no se guarda', async () => {
    const { createCache } = require(`${API}/utils/cache`);
    const c = createCache({ ttl: 60000 }); let calls = 0;
    const load = async () => { calls += 1; await sleep(20); return calls; };
    const values = await Promise.all([c.get('a', load), c.get('a', load), c.get('a', load)]);
    assert.deepStrictEqual(values, [1, 1, 1]); assert.strictEqual(calls, 1);
    await assert.rejects(c.get('b', async () => { throw new Error('caído'); }));
    assert.strictEqual(await c.get('b', async () => 'ok'), 'ok', 'después del error vuelve a consultar');
  });
  await test('limpieza diaria: borra lo viejo y conserva lo pendiente, lo reciente y las marcas de bienvenida', async () => {
    const retention = require(`${API}/modules/retention/service`);
    const old = "datetime('now', '-400 days')";
    db.prepare(`INSERT INTO outbox (channel, recipient, payload, status, created_at) VALUES ('telegram', 'x', '{}', 'sent', ${old})`).run();
    db.prepare(`INSERT INTO outbox (channel, recipient, payload, status, created_at, next_attempt_at) VALUES ('telegram', 'x', '{}', 'pending', ${old}, datetime('now', '+1 day'))`).run();
    const nid = db.prepare(`INSERT INTO notifications (title, message, created_by, created_at) VALUES ('vieja', 'x', 0, ${old})`).run().lastInsertRowid;
    db.prepare('INSERT INTO notification_recipients (notification_id, user_id) VALUES (?, 5)').run(nid);
    db.prepare("INSERT INTO command_log (user_id, device_id, type, created_at) VALUES (5, 10, 'engineStop', ?)").run(new Date(Date.now() - 400 * 86400000).toISOString());
    for (let i = 0; i < 7; i += 1) db.prepare(`INSERT INTO vehicle_service_log (service_id, device_id, event, created_at) VALUES (777, 10, 'done', ${old})`).run();
    db.prepare(`INSERT INTO template_marks (key, created_at) VALUES ('exp:user:5:2020-01-01T00:00:00.000Z:7', ${old}), ('welcome:5', ${old}), ('exp:user:5:2999-01-01T00:00:00.000Z:7', ${old})`).run();
    const out = await retention.run();
    assert.ok(out.outbox >= 1 && out.notifications >= 1 && out.recipients >= 1 && out.commandLog >= 1, JSON.stringify(out));
    assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM outbox WHERE status = 'pending' AND recipient = 'x'").get().n, 1, 'lo pendiente se conserva');
    assert.ok(!db.prepare('SELECT 1 FROM notifications WHERE id = ?').get(nid));
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM vehicle_service_log WHERE service_id = 777').get().n, 5, 'quedan los 5 últimos');
    const marks = db.prepare("SELECT key FROM template_marks WHERE key LIKE '%:5%'").all().map((m) => m.key);
    assert.deepStrictEqual(marks.sort(), ['exp:user:5:2999-01-01T00:00:00.000Z:7', 'welcome:5']);
  });
  await test('campana: como mucho los 500 avisos más nuevos', async () => {
    const repo = require(`${API}/modules/notifications/repository`);
    for (let i = 0; i < 510; i += 1) repo.createWithRecipients({ title: `n${i}`, message: 'x', createdBy: 0, type: 'test' }, [8]);
    const list = repo.getByUser(8);
    assert.strictEqual(list.length, 500); assert.strictEqual(list[0].title, 'n509');
  });
  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter(r => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas OK`);
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`, TEST_UPLOADS, TEST_CONF_DIR]) fs.rmSync(f, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
