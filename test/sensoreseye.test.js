const assert = require('assert');
// Pruebas de las alertas de sensores EYE (Teltonika BLE): fuera de rango,
// puerta, movimiento, batería baja y sin señal. Traccar y Telegram son FALSOS.
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const TEST_DB = path.join(os.tmpdir(), `platform-api-eye-${Date.now()}.db`);
const TEST_UPLOADS = path.join(os.tmpdir(), `platform-api-eye-up-${Date.now()}`);
const TEST_CONF_DIR = path.join(os.tmpdir(), `platform-api-eye-conf-${Date.now()}`);
fs.mkdirSync(TEST_CONF_DIR, { recursive: true });
const TEST_XML = path.join(TEST_CONF_DIR, 'traccar.xml');
fs.writeFileSync(TEST_XML, "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n</properties>\n");
Object.assign(process.env, {
  PORT: '18175', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'TKN', TELEGRAM_API_URL: 'http://127.0.0.1:18090',
  DATABASE_FILE: TEST_DB, UPLOADS_DIR: TEST_UPLOADS, TRACCAR_CONFIG_FILE: TEST_XML,
  BACKUP_DIR: path.join(TEST_CONF_DIR, 'b'), TRACCAR_INSTALL_DIR: TEST_CONF_DIR,
  VIDEO_ENABLED: 'false', VIDEO_EVENTS_DIR: path.join(TEST_CONF_DIR, 'ev'), VIDEO_RECORD_DIR: path.join(TEST_CONF_DIR, 'rec'),
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const eye = require(`${API}/modules/eyeAlerts/service`);
const B = 'http://127.0.0.1:18175';
const call = async (method, p, { cookie, body } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const JUAN = { cookie: 'JSESSIONID=juan' };

const T0 = Date.parse('2026-10-10T12:00:00Z');
// Hilux con dos EYE con nombre: 1 = Refrigerador (2 a 8 °C, humedad máx. 80), 2 = Puerta trasera (imán).
const DEVICE = {
  ...fake.devices[10],
  attributes: {
    'eye.1.name': 'Refrigerador', 'eye.1.type': 'tempHumidity', 'eye.1.tempMin': 2, 'eye.1.tempMax': 8, 'eye.1.humidityMax': 80,
    'eye.2.name': 'Puerta trasera', 'eye.2.type': 'door',
  },
};
const pos = (seconds, attributes) => ({ id: seconds, deviceId: 10, latitude: -2.17, longitude: -79.92, speed: 0, course: 0, valid: true, fixTime: new Date(T0 + seconds * 1000).toISOString(), attributes });
const forward = async (position, device = DEVICE) => {
  await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device, position } });
  await sleep(120);
};
const telegramTexts = () => db.prepare("select payload from outbox where channel = 'telegram' order by id").all().map((r) => JSON.parse(r.payload).text);

(async () => {
  await sleep(300);

  await test('eye: migraciones al día', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
  });

  await test('eye: lista inicial apagada, con canales', async () => {
    const r = await call('GET', '/eye-alerts', JUAN);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(Object.keys(r.body.alerts), ['eyeRange', 'eyeDoor', 'eyeMovement', 'eyeBattery', 'eyeOffline']);
    assert.strictEqual(r.body.alerts.eyeRange.enabled, false);
    assert.strictEqual(r.body.channels.telegram, true);
    assert.strictEqual(r.body.thresholds.offlineMinutes, 30);
  });

  await test('eye: validación', async () => {
    assert.strictEqual((await call('PUT', '/eye-alerts/otra', { ...JUAN, body: { enabled: true } })).status, 404);
    assert.strictEqual((await call('PUT', '/eye-alerts/eyeDoor', { ...JUAN, body: { enabled: true, channels: [] } })).status, 400);
    assert.strictEqual((await call('PUT', '/eye-alerts/eyeDoor', { ...JUAN, body: { enabled: true, deviceIds: [20] } })).status, 403);
    assert.strictEqual((await call('GET', '/eye-alerts')).status, 401);
  });

  await test('eye: lector de ranuras y configuración del vehículo', () => {
    const slots = eye.readSlots({ bleTemp1: 4.5, bleHumidity1: 60, bleMagnet2: true, bleBattery2: 2.9, ignition: true });
    assert.deepStrictEqual(Object.keys(slots).sort(), ['1', '2']);
    assert.strictEqual(slots['1'].temp, 4.5);
    assert.strictEqual(slots['2'].magnet, true);
    const c = eye.configOf(DEVICE, 1);
    assert.strictEqual(c.name, 'Refrigerador'); assert.strictEqual(c.tempMax, 8); assert.strictEqual(c.magnetOpen, false);
  });

  await test('eye: FMC920 manda los números crudos de Teltonika (io10800…) y otros eyeTemp1', () => {
    // Datos reales de un FMC920 con un EYE: 35.24 °C, 55 %, imán detectado, sin movimiento.
    const slots = eye.readSlots({ io10800: 3524, io10804: 55, io10808: 1, io10812: 0, io10820: 0, io10824: 3010, eyeTemp2: 5.5, eyeRoll2: -3 });
    assert.strictEqual(slots['1'].temp, 35.24);
    assert.strictEqual(slots['1'].humidity, 55);
    assert.strictEqual(slots['1'].magnet, true);
    assert.strictEqual(slots['1'].movement, false);
    assert.strictEqual(slots['1'].lowBattery, false);
    assert.strictEqual(slots['1'].battery, 3.01);
    assert.strictEqual(slots['2'].temp, 5.5);
    assert.strictEqual(slots['2'].roll, -3);
    // Si Traccar ya trae bleTemp1, se respeta; «sin dato» (32767 / 65535) se descarta.
    const both = eye.readSlots({ bleTemp1: 4.5, io10800: 3524, bleTemp3: 327.67, bleHumidity3: 65535 });
    assert.strictEqual(both['1'].temp, 4.5);
    assert.ok(!both['3'], JSON.stringify(both));
  });

  await test('eye: fuera de rango avisa por Telegram y al volver también', async () => {
    let r = await call('PUT', '/eye-alerts/eyeRange', { ...JUAN, body: { enabled: true, channels: ['web', 'telegram'] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    await forward(pos(0, { bleTemp1: 4.0, bleHumidity1: 55 }));
    assert.strictEqual(telegramTexts().length, 0, 'dentro del rango no avisa');
    await forward(pos(60, { bleTemp1: 9.4, bleHumidity1: 55 }));
    let texts = telegramTexts();
    assert.strictEqual(texts.length, 1, JSON.stringify(texts));
    assert.match(texts[0], /FUERA DE RANGO/); assert.match(texts[0], /Refrigerador/); assert.match(texts[0], /9\.4 °C/); assert.match(texts[0], /máximo 8 °C/);
    await forward(pos(120, { bleTemp1: 9.8, bleHumidity1: 55 }));
    assert.strictEqual(telegramTexts().length, 1, 'sigue fuera: no repite');
    await forward(pos(180, { bleTemp1: 6.0, bleHumidity1: 55 }));
    texts = telegramTexts();
    assert.strictEqual(texts.length, 2);
    assert.match(texts[1], /VUELTA EN RANGO/);
  });

  await test('eye: puerta abierta (imán) con la lógica normal e invertida', async () => {
    let r = await call('PUT', '/eye-alerts/eyeDoor', { ...JUAN, body: { enabled: true, channels: ['telegram'] } });
    assert.strictEqual(r.status, 200);
    const before = telegramTexts().length;
    await forward(pos(240, { bleTemp1: 6.0, bleMagnet2: true }));   // cerrada
    await forward(pos(300, { bleTemp1: 6.0, bleMagnet2: false }));  // se abre
    let texts = telegramTexts();
    assert.strictEqual(texts.length, before + 1, JSON.stringify(texts.slice(before)));
    assert.match(texts[before], /PUERTA ABIERTA/); assert.match(texts[before], /Puerta trasera/);
    await forward(pos(360, { bleTemp1: 6.0, bleMagnet2: false }));  // sigue abierta: no repite
    assert.strictEqual(telegramTexts().length, before + 1);
    // Invertida: imán detectado = abierta.
    const inverted = { ...DEVICE, attributes: { ...DEVICE.attributes, 'eye.2.magnetOpen': true } };
    await forward(pos(420, { bleTemp1: 6.0, bleMagnet2: false }), inverted); // cerrada
    await forward(pos(600, { bleTemp1: 6.0, bleMagnet2: true }), inverted);  // abierta
    assert.strictEqual(telegramTexts().length, before + 2);
  });

  await test('eye: movimiento y batería baja', async () => {
    await call('PUT', '/eye-alerts/eyeMovement', { ...JUAN, body: { enabled: true, channels: ['telegram'] } });
    await call('PUT', '/eye-alerts/eyeBattery', { ...JUAN, body: { enabled: true, channels: ['telegram'] } });
    const before = telegramTexts().length;
    await forward(pos(660, { bleTemp1: 6.0, bleMagnet2: true, bleMovement2: false, bleBattery2: 2.9 }));
    await forward(pos(720, { bleTemp1: 6.0, bleMagnet2: true, bleMovement2: true, bleBattery2: 2.1 }));
    const texts = telegramTexts().slice(before);
    assert.strictEqual(texts.length, 2, JSON.stringify(texts));
    assert.ok(texts.some((t) => /MOVIMIENTO EN EL SENSOR/.test(t) && /Puerta trasera/.test(t)));
    assert.ok(texts.some((t) => /BATER[ÍI]A BAJA/.test(t) && /2\.1 V/.test(t)));
    await forward(pos(780, { bleTemp1: 6.0, bleMagnet2: true, bleMovement2: true, bleBattery2: 2.1 }));
    assert.strictEqual(telegramTexts().length, before + 2, 'batería baja: una vez al día');
  });

  await test('eye: sensor con nombre sin señal 30 min y cuando vuelve', async () => {
    await call('PUT', '/eye-alerts/eyeOffline', { ...JUAN, body: { enabled: true, channels: ['telegram'] } });
    const before = telegramTexts().length;
    // El Refrigerador (ranura 1) deja de venir; la puerta sigue.
    await forward(pos(840, { bleMagnet2: true }));
    await forward(pos(840 + 20 * 60, { bleMagnet2: true }));
    assert.strictEqual(telegramTexts().length, before, 'antes de 30 min no avisa');
    await forward(pos(840 + 31 * 60, { bleMagnet2: true }));
    let texts = telegramTexts();
    assert.strictEqual(texts.length, before + 1, JSON.stringify(texts.slice(before)));
    assert.match(texts[before], /SIN SEÑAL/); assert.match(texts[before], /Refrigerador/);
    await forward(pos(840 + 40 * 60, { bleMagnet2: true, bleTemp1: 5.0 }));
    texts = telegramTexts();
    assert.strictEqual(texts.length, before + 2);
    assert.match(texts[before + 1], /VOLVIÓ A REPORTAR/);
  });

  await test('eye: vehículos elegidos y sin alertas no guarda estado', async () => {
    const r = await call('PUT', '/eye-alerts/eyeDoor', { ...JUAN, body: { enabled: true, channels: ['telegram'], deviceIds: [10] } });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.alerts.eyeDoor.deviceIds, [10]);
    eye._reset();
    db.prepare('UPDATE eye_alerts SET enabled = 0').run();
    const out = await eye.evaluatePosition({ device: DEVICE, position: pos(5000, { bleMagnet2: false }) });
    assert.deepStrictEqual(out.events, []);
  });

  await test('eye: el administrador ve las alertas EYE para asignarlas', async () => {
    db.prepare('UPDATE eye_alerts SET enabled = 1').run();
    await call('PUT', '/eye-alerts/eyeRange', { cookie: 'JSESSIONID=admin', body: { enabled: true, channels: ['web'] } });
    const r = await call('GET', '/users/5/alert-assignments', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.available.some((a) => a.kind === 'eye' && a.type === 'eyeRange'), JSON.stringify(r.body.available));
  });

  const failed = results.filter((r) => r[0] !== 'OK');
  results.forEach((r) => console.log(r.join(' | ')));
  console.log(failed.length ? `${failed.length} FALLARON` : `${results.length}/${results.length} pruebas de sensores EYE OK`);
  process.exit(failed.length ? 1 : 0);
})();
