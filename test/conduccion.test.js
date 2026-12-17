const assert = require('assert');
// Pruebas de las alertas de conducción (Ecodriving) y de los webhooks de
// alertas. Traccar, Telegram y el receptor del webhook son FALSOS.
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const API = path.join(__dirname, '..', 'src');
const TEST_DB = path.join(os.tmpdir(), `platform-api-eco-al-${Date.now()}.db`);
const TEST_UPLOADS = path.join(os.tmpdir(), `platform-api-eco-al-up-${Date.now()}`);
const TEST_CONF_DIR = path.join(os.tmpdir(), `platform-api-eco-al-conf-${Date.now()}`);
fs.mkdirSync(TEST_CONF_DIR, { recursive: true });
const TEST_XML = path.join(TEST_CONF_DIR, 'traccar.xml');
fs.writeFileSync(TEST_XML, "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n</properties>\n");
Object.assign(process.env, {
  PORT: '18171', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'TKN', TELEGRAM_API_URL: 'http://127.0.0.1:18090',
  DATABASE_FILE: TEST_DB, UPLOADS_DIR: TEST_UPLOADS, CORS_ORIGINS: 'https://ok.example', TRACCAR_CONFIG_FILE: TEST_XML,
  BACKUP_DIR: path.join(TEST_CONF_DIR, 'b'), TRACCAR_INSTALL_DIR: TEST_CONF_DIR,
  // El receptor de prueba está en 127.0.0.1: solo aquí se permiten direcciones internas.
  WEBHOOK_ALLOW_PRIVATE: 'true',
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const outbox = require(`${API}/outbox/outbox`);
const ecoAlerts = require(`${API}/modules/ecoAlerts/service`);
const { isPrivateIp } = require(`${API}/modules/webhooks/safeUrl`);
const B = 'http://127.0.0.1:18171';
const HOOK = 'http://127.0.0.1:18172/alertas';
const call = async (method, p, { cookie, body } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const JUAN = { cookie: 'JSESSIONID=juan' };

// Receptor de webhooks falso
const received = [];
let hookStatus = 200;
http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    received.push({ headers: req.headers, raw, body: JSON.parse(raw || '{}') });
    res.writeHead(hookStatus); res.end('ok');
  });
}).listen(18172);

const kn = (kmh) => kmh / 1.852;
const T0 = Date.parse('2026-10-07T12:00:00Z');
const pos = (seconds, kmh, extra = {}) => ({ id: seconds, deviceId: 10, latitude: -2.17, longitude: -79.92, speed: kn(kmh), course: 0, valid: true, fixTime: new Date(T0 + seconds * 1000).toISOString(), attributes: {}, ...extra });
const forward = async (position, device = fake.devices[10]) => {
  await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device, position } });
  await sleep(120);
};
const telegramTexts = () => db.prepare("select payload from outbox where channel = 'telegram' order by id").all().map((r) => JSON.parse(r.payload).text);
const flush = async () => { await outbox.processBatch(); await sleep(50); };

(async () => {
  await sleep(300);

  await test('conducción: migraciones al día (17)', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
  });

  await test('conducción: lista inicial apagada, con canales y umbrales', async () => {
    const r = await call('GET', '/eco-alerts', JUAN);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(Object.keys(r.body.alerts), ['harshAcceleration', 'harshBraking', 'harshCornering', 'ecoSpeeding']);
    assert.strictEqual(r.body.alerts.harshBraking.enabled, false);
    assert.strictEqual(r.body.channels.telegram, true);
    assert.strictEqual(r.body.thresholds.brakingThreshold, 5);
  });

  await test('conducción: validación', async () => {
    let r = await call('PUT', '/eco-alerts/volar', { ...JUAN, body: { enabled: true } });
    assert.strictEqual(r.status, 404);
    r = await call('PUT', '/eco-alerts/harshBraking', { ...JUAN, body: { enabled: true, channels: [] } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/eco-alerts/harshBraking', { ...JUAN, body: { enabled: true, channels: ['web'], deviceIds: [20] } });
    assert.strictEqual(r.status, 403);
  });

  await test('webhooks: validación de la dirección', async () => {
    let r = await call('PUT', '/alert-webhooks/harshBraking', { ...JUAN, body: { url: 'ftp://x.com/a' } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/alert-webhooks/harshBraking', { ...JUAN, body: { url: 'no es url' } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/alert-webhooks/inventada', { ...JUAN, body: { url: HOOK } });
    assert.strictEqual(r.status, 404);
    r = await call('PUT', '/alert-webhooks/notification:999', { ...JUAN, body: { url: HOOK } });
    assert.strictEqual(r.status, 404);
    for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.10', '172.16.4.4', '169.254.169.254', '::1']) assert.ok(isPrivateIp(ip), ip);
    for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1']) assert.ok(!isPrivateIp(ip), ip);
  });

  let secret;
  await test('webhooks: guardar y probar', async () => {
    let r = await call('PUT', '/alert-webhooks/harshBraking', { ...JUAN, body: { url: HOOK } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.url, HOOK);
    assert.strictEqual(r.body.secret.length, 48);
    secret = r.body.secret;
    r = await call('POST', '/alert-webhooks/test', { ...JUAN, body: { url: HOOK, alertKey: 'harshBraking' } });
    assert.strictEqual(r.body.ok, true, JSON.stringify(r.body));
    const last = received.pop();
    assert.strictEqual(last.body.test, true);
    assert.strictEqual(last.headers['x-velozatech-signature'], `sha256=${crypto.createHmac('sha256', secret).update(last.raw).digest('hex')}`);
    hookStatus = 500;
    r = await call('POST', '/alert-webhooks/test', { ...JUAN, body: { url: HOOK } });
    assert.strictEqual(r.body.ok, false);
    hookStatus = 200;
    received.length = 0;
  });

  await test('conducción: frenado brusco avisa por Telegram y webhook', async () => {
    let r = await call('PUT', '/eco-alerts/harshBraking', { ...JUAN, body: { enabled: true, channels: ['web', 'telegram'] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    await forward(pos(0, 80));
    await forward(pos(5, 30)); // -10 km/h por segundo
    const texts = telegramTexts();
    assert.strictEqual(texts.length, 1);
    assert.ok(texts[0].includes('FRENADO BRUSCO') && texts[0].includes('Bajó de 80 a 30 km/h en 5 s'), texts[0]);
    await flush();
    assert.strictEqual(received.length, 1);
    const hook = received[0];
    assert.strictEqual(hook.body.event, 'harshBraking');
    assert.strictEqual(hook.body.device.id, 10);
    assert.strictEqual(hook.body.details.fromKmh, 80);
    assert.strictEqual(hook.headers['x-velozatech-signature'], `sha256=${crypto.createHmac('sha256', secret).update(hook.raw).digest('hex')}`);
  });

  await test('conducción: separación entre eventos y aceleración sin alerta encendida', async () => {
    await forward(pos(7, 60)); // acelera +15 km/h/s: esa alerta está apagada
    await forward(pos(9, 30)); // frena dentro de los 8 s de separación
    assert.strictEqual(telegramTexts().length, 1);
    await forward(pos(20, 80));
    await forward(pos(25, 20)); // nuevo frenado pasada la separación
    assert.strictEqual(telegramTexts().length, 2);
  });

  await test('conducción: posiciones viejas o sin GPS no cuentan', async () => {
    await forward(pos(10, 0)); // más vieja que la última
    await forward(pos(30, 90, { valid: false }));
    await forward(pos(34, 20));
    assert.strictEqual(telegramTexts().length, 2);
  });

  await test('conducción: exceso con el límite personalizado del vehículo, uno por episodio', async () => {
    const r = await call('PUT', '/eco-alerts/ecoSpeeding', { ...JUAN, body: { enabled: true, channels: ['telegram'] } });
    assert.strictEqual(r.status, 200);
    const device = { ...fake.devices[10], attributes: { ...fake.devices[10].attributes, 'ecodriving.speedingLimit': 60 } };
    await forward(pos(100, 55), device);
    await forward(pos(110, 70), device);
    await forward(pos(120, 75), device);
    let speeding = telegramTexts().filter((t) => t.includes('EXCESO DE VELOCIDAD'));
    assert.strictEqual(speeding.length, 1);
    assert.ok(speeding[0].includes('Va a 70 km/h (límite 60 km/h)'), speeding[0]);
    await forward(pos(130, 50), device);
    await forward(pos(140, 72), device);
    speeding = telegramTexts().filter((t) => t.includes('EXCESO DE VELOCIDAD'));
    assert.strictEqual(speeding.length, 2);
  });

  await test('conducción: vehículos elegidos y horario', async () => {
    let r = await call('PUT', '/eco-alerts/harshBraking', { ...JUAN, body: { enabled: true, channels: ['telegram'], deviceIds: [10], schedule: { grid: '0'.repeat(167) + '1', tz: 'UTC' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const before = telegramTexts().length;
    await forward(pos(200, 90));
    await forward(pos(205, 30)); // miércoles 12:03 UTC: fuera del horario
    assert.strictEqual(telegramTexts().length, before);
    r = await call('PUT', '/eco-alerts/harshBraking', { ...JUAN, body: { enabled: false, channels: ['telegram'], schedule: null } });
    assert.strictEqual(r.body.alerts.harshBraking.enabled, false);
  });

  await test('webhooks: alerta de Traccar (evento reenviado)', async () => {
    received.length = 0;
    let r = await call('PUT', '/alert-webhooks/notification:70', { ...JUAN, body: { url: HOOK } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call('PUT', '/alert-webhooks/notification:71', { ...JUAN, body: { url: HOOK } });
    assert.strictEqual(r.status, 200);
    const send = (event, device = fake.devices[10]) => call('POST', '/traccar/events?secret=s3cr3t', { body: { event, device, position: pos(300, 120) } });
    await send({ id: 1, type: 'deviceOverspeed', deviceId: 10, attributes: { speed: 65 } });
    await send({ id: 2, type: 'deviceOverspeed', deviceId: 20, attributes: {} }, fake.devices[20]); // vehículo ajeno
    await send({ id: 3, type: 'alarm', deviceId: 10, attributes: { alarm: 'powerCut' } }); // otra alarma
    await send({ id: 4, type: 'alarm', deviceId: 10, attributes: { alarm: 'sos' } });
    await sleep(250);
    await flush();
    assert.deepStrictEqual(received.map((h) => h.body.event), ['deviceOverspeed', 'alarm']);
    assert.strictEqual(received[0].body.alert.title, 'Exceso de velocidad');
    assert.strictEqual(received[0].body.position.speedKmh, 120);
    assert.strictEqual(received[1].body.alert.title, 'Botón de pánico');
  });

  await test('webhooks: lista, apagar y borrar', async () => {
    let r = await call('GET', '/alert-webhooks', JUAN);
    assert.strictEqual(r.body.length, 3);
    r = await call('PUT', '/alert-webhooks/notification:70', { ...JUAN, body: { url: HOOK, enabled: false } });
    assert.strictEqual(r.body.enabled, false);
    r = await call('DELETE', '/alert-webhooks/notification:71', JUAN);
    assert.strictEqual(r.status, 200);
    r = await call('GET', '/alert-webhooks', { cookie: 'JSESSIONID=gerente' });
    assert.deepStrictEqual(r.body, []);
  });

  await test('conducción: detector sin alertas encendidas no guarda estado', async () => {
    ecoAlerts._reset();
    db.prepare('update eco_alerts set enabled = 0').run();
    const r = await ecoAlerts.evaluatePosition({ device: fake.devices[10], position: pos(400, 100) });
    assert.deepStrictEqual(r.events, []);
  });

  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas OK`);
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`, TEST_UPLOADS, TEST_CONF_DIR]) fs.rmSync(f, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
