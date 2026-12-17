const assert = require('assert');
// Pruebas de: registro de comandos (reporte «Comandos enviados»), bitácora de
// anuncios (reporte «Avisos enviados», gerentes) y Fijar GPS. Traccar es FALSO.
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const TEST_DB = path.join(os.tmpdir(), `platform-api-cmd-${Date.now()}.db`);
const TEST_UPLOADS = path.join(os.tmpdir(), `platform-api-cmd-up-${Date.now()}`);
Object.assign(process.env, {
  PORT: '18171', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', DATABASE_FILE: TEST_DB, UPLOADS_DIR: TEST_UPLOADS, CORS_ORIGINS: 'https://ok.example',
  TEMPLATES_MAIL_TRANSPORT: 'memory',
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const B = 'http://127.0.0.1:18171';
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
const GERENTE = { cookie: 'JSESSIONID=gerente' };
const CLIENTE8 = { cookie: 'JSESSIONID=cliente8' };

(async () => {
  await sleep(300);
  await test('migraciones al día (20)', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
  });

  await test('comandos: se registra con usuario, vehículo, origen y aparato', async () => {
    const r = await call('POST', '/command-log', { ...JUAN, body: { deviceId: 10, type: 'engineStop', source: 'control', client: 'mobile-web' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.userId, 5);
    assert.strictEqual(r.body.deviceId, 10);
    assert.strictEqual(r.body.source, 'control');
    assert.strictEqual(r.body.client, 'mobile-web');
    const row = db.prepare('select * from command_log').get();
    assert.strictEqual(row.type, 'engineStop');
    assert.ok(row.created_at);
  });

  await test('comandos: vehículo ajeno -> 404, sin tipo -> 400, sin sesión -> 401', async () => {
    let r = await call('POST', '/command-log', { ...JUAN, body: { deviceId: 20, type: 'engineStop' } });
    assert.strictEqual(r.status, 404);
    r = await call('POST', '/command-log', { ...JUAN, body: { deviceId: 10 } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/command-log', { body: { deviceId: 10, type: 'x' } });
    assert.strictEqual(r.status, 401);
  });

  await test('comandos: el usuario ve solo lo suyo; el admin todo y filtra por usuario', async () => {
    await call('POST', '/command-log', { ...ADMIN, body: { deviceId: 20, type: 'custom', description: 'RELAY,1#', source: 'custom' } });
    let r = await call('GET', '/command-log', JUAN);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.map((x) => x.userId), [5]);
    r = await call('GET', '/command-log', ADMIN);
    assert.strictEqual(r.body.length, 2);
    r = await call('GET', '/command-log?userId=5', ADMIN);
    assert.deepStrictEqual(r.body.map((x) => x.userId), [5]);
    r = await call('GET', '/command-log?userId=1', JUAN);
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/command-log/users', JUAN);
    assert.ok(r.body.some((u) => u.id === 5));
    r = await call('GET', '/command-log/users', ADMIN);
    assert.ok(r.body.length >= 4);
  });

  await test('anuncios: el gerente envía solo a sus usuarios y queda en la bitácora', async () => {
    let r = await call('POST', '/announcements', { ...GERENTE, body: { title: 'Hola', message: 'Revisión mañana', users: [8], channels: ['web'] } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    r = await call('POST', '/announcements', { ...GERENTE, body: { title: 'Hola', message: 'x', users: [5], channels: ['web'] } });
    assert.strictEqual(r.status, 403);
    r = await call('POST', '/announcements', { ...JUAN, body: { title: 'Hola', message: 'x', all: true, channels: ['web'] } });
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/announcements/log', GERENTE);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.length, 1);
    assert.strictEqual(r.body[0].title, 'Hola');
    assert.deepStrictEqual(r.body[0].channels, ['web']);
    assert.strictEqual(r.body[0].recipients, 1);
    r = await call('GET', '/announcements/log', ADMIN);
    assert.strictEqual(r.body.length, 1);
    r = await call('GET', '/announcements/log', JUAN);
    assert.strictEqual(r.status, 403);
  });

  await test('fijar GPS: guarda vzPin en el dispositivo y lo quita', async () => {
    let r = await call('PUT', '/devices/10/pin', { ...JUAN, body: { latitude: -2.19, longitude: -79.88 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.pin.latitude, -2.19);
    const saved = fake.puts.at(-1);
    assert.strictEqual(saved.attributes.vzPin.longitude, -79.88);
    assert.strictEqual(saved.attributes.vzPin.userId, 5);
    r = await call('PUT', '/devices/10/pin', { ...JUAN, body: { latitude: 999, longitude: 0 } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/devices/20/pin', { ...JUAN, body: { latitude: 1, longitude: 1 } });
    assert.strictEqual(r.status, 404);
    r = await call('DELETE', '/devices/10/pin', JUAN);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(fake.puts.at(-1).attributes.vzPin, undefined);
  });

  await test('ícono del vehículo: cualquier usuario con acceso lo guarda (categoría y color)', async () => {
    let r = await call('PUT', '/devices/10/appearance', { ...JUAN, body: { category: 'truck', attributes: { markerColor: '#ff0000' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    let saved = fake.puts.at(-1);
    assert.strictEqual(saved.category, 'truck');
    assert.strictEqual(saved.attributes.markerColor, '#ff0000');
    r = await call('PUT', '/devices/10/appearance', { ...JUAN, body: { attributes: { markerColor: '' } } });
    assert.strictEqual(r.status, 200);
    saved = fake.puts.at(-1);
    assert.strictEqual(saved.attributes.markerColor, undefined);
    r = await call('PUT', '/devices/10/appearance', { ...JUAN, body: { attributes: { markerColor: 'rojo' } } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/devices/20/appearance', { ...JUAN, body: { category: 'car' } });
    assert.strictEqual(r.status, 404);
  });

  await test('ícono del vehículo: tamaño en el mapa y estados sin halo', async () => {
    let r = await call('PUT', '/devices/10/appearance', { ...JUAN, body: { attributes: { iconSize: '1.25', iconNoHalo: 'idle,parking,offline,xx' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    let saved = fake.puts.at(-1);
    assert.strictEqual(saved.attributes.iconSize, '1.25');
    assert.strictEqual(saved.attributes.iconNoHalo, 'idle,parking', 'solo estados válidos (sin conexión siempre lleva halo)');
    // Normal (1) y todos con halo: no se guardan.
    r = await call('PUT', '/devices/10/appearance', { ...JUAN, body: { attributes: { iconSize: '1', iconNoHalo: '' } } });
    saved = fake.puts.at(-1);
    assert.strictEqual(saved.attributes.iconSize, undefined); assert.strictEqual(saved.attributes.iconNoHalo, undefined);
    r = await call('PUT', '/devices/10/appearance', { ...JUAN, body: { attributes: { iconSize: '9' } } });
    assert.strictEqual(r.status, 400);
  });

  await test('combustible: cualquier usuario con acceso guarda rendimiento, costo y tipo', async () => {
    let r = await call('PUT', '/devices/10/fuel', { ...JUAN, body: { measure: 'kmgal', rate: 35, cost: 2.5, type: 'gasoline' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    let saved = fake.puts.at(-1);
    assert.strictEqual(saved.attributes['fuel.measure'], 'kmgal');
    assert.strictEqual(saved.attributes['fuel.rate'], 35);
    assert.strictEqual(saved.attributes['fuel.cost'], 2.5);
    assert.strictEqual(saved.attributes['fuel.type'], 'gasoline');
    r = await call('PUT', '/devices/10/fuel', { ...JUAN, body: { type: '', cost: '' } });
    assert.strictEqual(r.status, 200);
    saved = fake.puts.at(-1);
    assert.strictEqual(saved.attributes['fuel.type'], undefined);
    assert.strictEqual(saved.attributes['fuel.cost'], undefined);
    r = await call('PUT', '/devices/10/fuel', { ...JUAN, body: { measure: 'barriles' } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/devices/10/fuel', { ...JUAN, body: { rate: -3 } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/devices/20/fuel', { ...JUAN, body: { rate: 10 } });
    assert.strictEqual(r.status, 404);
  });

  await test('fijar GPS: con el módulo apagado -> 403', async () => {
    fake.users[5].attributes = { ...(fake.users[5].attributes || {}), 'ui.disablePinGps': true };
    const r = await call('PUT', '/devices/10/pin', { cookie: 'JSESSIONID=juan2', body: { latitude: 1, longitude: 1 } });
    assert.ok([401, 403].includes(r.status), String(r.status));
    delete fake.users[5].attributes['ui.disablePinGps'];
  });

  await test('mis servicios: lista por vehículo con lecturas', async () => {
    const r = await call('GET', '/services/mine', JUAN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(Array.isArray(r.body.services));
    assert.ok(r.body.devices.some((d) => d.id === 10));
  });

  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas OK`);
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`, TEST_UPLOADS]) fs.rmSync(f, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
