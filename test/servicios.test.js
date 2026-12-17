const assert = require('assert');
// Pruebas de Servicios y mantenimientos (Dispositivo → Servicios) y de
// Anuncios con canales. Traccar, Telegram y el correo son FALSOS.
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const TEST_DB = path.join(os.tmpdir(), `platform-api-srv-${Date.now()}.db`);
const TEST_UPLOADS = path.join(os.tmpdir(), `platform-api-srv-up-${Date.now()}`);
const TEST_CONF_DIR = path.join(os.tmpdir(), `platform-api-srv-conf-${Date.now()}`);
fs.mkdirSync(TEST_CONF_DIR, { recursive: true });
const TEST_XML = path.join(TEST_CONF_DIR, 'traccar.xml');
fs.writeFileSync(TEST_XML, "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n    <entry key='notificator.types'>web,mail</entry>\n    <entry key='mail.smtp.host'>127.0.0.1</entry>\n    <entry key='mail.smtp.from'>avisos@velozatech.com</entry>\n</properties>\n");
Object.assign(process.env, {
  PORT: '18161', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'TKN', TELEGRAM_API_URL: 'http://127.0.0.1:18090',
  DATABASE_FILE: TEST_DB, UPLOADS_DIR: TEST_UPLOADS, CORS_ORIGINS: 'https://ok.example', TRACCAR_CONFIG_FILE: TEST_XML,
  BACKUP_DIR: path.join(TEST_CONF_DIR, 'b'), TRACCAR_INSTALL_DIR: TEST_CONF_DIR, TEMPLATES_MAIL_TRANSPORT: 'memory',
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const mailer = require(`${API}/modules/templates/mailer`);
const services = require(`${API}/modules/vehicleServices/service`);
const B = 'http://127.0.0.1:18161';
const call = async (method, p, { cookie, body } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const JUAN = { cookie: 'JSESSIONID=juan' };
const ADMIN = { cookie: 'JSESSIONID=admin' };
const outboxTo = (channel) => db.prepare('select recipient, payload from outbox where channel = ? order by id').all(channel);
const logOf = (id) => db.prepare('select event from vehicle_service_log where service_id = ? order by id').all(id).map((r) => r.event);
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

(async () => {
  await sleep(300);
  // Odómetro actual del vehículo 10: 5.800 km (Traccar lo da en metros).
  fake.positionAttributes[10] = { totalDistance: 5_800_000, hours: 120 * 3_600_000 };

  await test('servicios: migraciones al día (17)', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
  });

  await test('servicios: lista con lecturas y canales disponibles', async () => {
    const r = await call('GET', '/devices/10/services', JUAN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.services, []);
    assert.strictEqual(r.body.readings.odometer, 5800);
    assert.strictEqual(r.body.readings.hours, 120);
    assert.strictEqual(r.body.channels.email, true);
    assert.strictEqual(r.body.channels.telegram, true);
  });

  await test('servicios: vehículo ajeno -> 404 y sin sesión -> 401', async () => {
    let r = await call('GET', '/devices/20/services', JUAN);
    assert.strictEqual(r.status, 404);
    r = await call('POST', '/devices/10/services', { cookie: 'JSESSIONID=gerente', body: { name: 'x', type: 'days', interval: 5 } });
    assert.strictEqual(r.status, 404);
    r = await call('GET', '/devices/10/services');
    assert.strictEqual(r.status, 401);
  });

  await test('servicios: validación', async () => {
    let r = await call('POST', '/devices/10/services', { ...JUAN, body: { name: '', type: 'odometer', interval: 5000 } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/devices/10/services', { ...JUAN, body: { name: 'Aceite', type: 'odometer', interval: 5000, notifyBefore: 6000 } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/devices/10/services', { ...JUAN, body: { name: 'Aceite', type: 'odometer', interval: 5000, emails: 'no-es-correo' } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/devices/10/services', { ...JUAN, body: { name: 'Aceite', type: 'odometer', interval: 5000, channels: ['fax'] } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/devices/10/services', { ...JUAN, body: { name: 'Aceite', type: 'luna', interval: 5 } });
    assert.strictEqual(r.status, 400);
  });

  let oil;
  await test('servicios: crear avisa "próximo" al instante (Telegram + correo)', async () => {
    const r = await call('POST', '/devices/10/services', {
      ...JUAN,
      body: { name: 'Cambio de aceite', type: 'odometer', interval: 5000, lastValue: 1000, notifyBefore: 500, channels: ['web', 'telegram', 'email'], emails: 'taller@velozatech.com', description: 'Aceite 10W-30' },
    });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    oil = r.body;
    assert.strictEqual(oil.status, 'soon');
    assert.strictEqual(oil.remaining, 200);
    assert.strictEqual(oil.due, 6000);
    const telegram = outboxTo('telegram');
    assert.deepStrictEqual(telegram.map((t) => t.recipient).sort(), ['555', '666']);
    assert.ok(JSON.parse(telegram[0].payload).text.includes('Mantenimiento próximo: Cambio de aceite'));
    assert.ok(mailer.outbox.some((m) => m.to === 'taller@velozatech.com' && m.subject.includes('próximo')));
    assert.deepStrictEqual(logOf(oil.id), ['soon']);
  });

  await test('servicios: posición pasa el límite -> avisa "vencido" una sola vez', async () => {
    const position = { id: 2, deviceId: 10, fixTime: '2026-10-07T10:00:00Z', attributes: { totalDistance: 6_100_000 } };
    await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position } });
    await sleep(250);
    await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position: { ...position, id: 3 } } });
    await sleep(250);
    const due = outboxTo('telegram').filter((t) => JSON.parse(t.payload).text.includes('vencido'));
    assert.strictEqual(due.length, 2, 'un aviso por cada usuario del vehículo');
    assert.deepStrictEqual(logOf(oil.id), ['soon', 'due']);
    const row = db.prepare('select status, current_value from vehicle_services where id = ?').get(oil.id);
    assert.strictEqual(row.status, 'due');
    assert.strictEqual(row.current_value, 6100);
  });

  await test('servicios: "realizado" reinicia el ciclo', async () => {
    const r = await call('POST', `/services/${oil.id}/done`, { ...JUAN, body: { value: 6100 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.lastValue, 6100);
    assert.strictEqual(r.body.due, 11100);
    assert.deepStrictEqual(logOf(oil.id), ['soon', 'due', 'done']);
    assert.strictEqual(r.body.history[0].event, 'done');
  });

  await test('servicios: por días con "renovar" empieza el siguiente ciclo solo', async () => {
    const before = outboxTo('telegram').length;
    const r = await call('POST', '/devices/10/services', { ...JUAN, body: { name: 'Revisión técnica', type: 'days', interval: 30, lastDate: daysAgo(40), renew: true, channels: ['telegram'] } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.lastDate, daysAgo(10));
    assert.strictEqual(r.body.status, 'ok');
    assert.deepStrictEqual(logOf(r.body.id), ['due', 'renewed']);
    assert.strictEqual(outboxTo('telegram').length, before + 2);
    // El temporizador no vuelve a avisar.
    await services.evaluateDays();
    assert.strictEqual(outboxTo('telegram').length, before + 2);
  });

  await test('servicios: editar y borrar', async () => {
    let r = await call('PUT', `/services/${oil.id}`, { ...JUAN, body: { name: 'Aceite y filtro', type: 'hours', interval: 250, lastValue: 100, notifyBefore: 20, channels: ['web'] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.name, 'Aceite y filtro');
    assert.strictEqual(r.body.remaining, 230);
    r = await call('DELETE', `/services/${oil.id}`, { cookie: 'JSESSIONID=gerente' });
    assert.strictEqual(r.status, 404);
    r = await call('DELETE', `/services/${oil.id}`, JUAN);
    assert.strictEqual(r.status, 200);
    r = await call('GET', '/devices/10/services', JUAN);
    assert.strictEqual(r.body.services.length, 1);
  });

  // ---------------- Anuncios con canales ----------------
  await test('anuncios: solo el administrador', async () => {
    let r = await call('POST', '/announcements', { ...JUAN, body: { title: 'x', message: 'y', users: [5], channels: ['web'] } });
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/announcements/channels', ADMIN);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.email, true);
  });

  await test('anuncios: validación', async () => {
    let r = await call('POST', '/announcements', { ...ADMIN, body: { title: 'x', message: 'y', users: [5], channels: [] } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/announcements', { ...ADMIN, body: { title: '', message: 'y', users: [5], channels: ['web'] } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/announcements', { ...ADMIN, body: { title: 'x', message: 'y', users: [], channels: ['web'] } });
    assert.strictEqual(r.status, 400);
  });

  await test('anuncios: a usuarios elegidos por centro y Telegram', async () => {
    const r = await call('POST', '/announcements', { ...ADMIN, body: { title: 'Nuevo <plan>', message: 'Hola', users: [5, 6], channels: ['web', 'telegram', 'whatsapp'], urgent: true } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.recipients, 2);
    assert.strictEqual(r.body.center, 2);
    assert.strictEqual(r.body.telegramQueued, 2);
    assert.deepStrictEqual(r.body.skipped, ['whatsapp']);
    const last = outboxTo('telegram').pop();
    assert.ok(JSON.parse(last.payload).text.includes('Nuevo &lt;plan&gt;'));
  });

  await test('anuncios: a todos por correo', async () => {
    const before = mailer.outbox.length;
    const r = await call('POST', '/announcements', { ...ADMIN, body: { title: 'Mantenimiento del sistema', message: 'Mañana a las 22:00', all: true, channels: ['email'] } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.ok(r.body.recipients >= 5);
    assert.strictEqual(r.body.emailsSent, 1);
    assert.strictEqual(mailer.outbox[before].to, 'gerente@tn.com');
  });

  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas OK`);
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`, TEST_UPLOADS, TEST_CONF_DIR]) fs.rmSync(f, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
