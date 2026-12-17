const assert = require('assert');
// Pruebas de las alertas asignadas (admin / gerente → usuario) y de los
// canales y plantillas propios del gerente. Traccar y Telegram son FALSOS.
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const STAMP = Date.now();
const TEST_DB = path.join(os.tmpdir(), `platform-api-asig-${STAMP}.db`);
const TEST_UPLOADS = path.join(os.tmpdir(), `platform-api-asig-up-${STAMP}`);
const TEST_CONF_DIR = path.join(os.tmpdir(), `platform-api-asig-conf-${STAMP}`);
fs.mkdirSync(TEST_CONF_DIR, { recursive: true });
const TEST_XML = path.join(TEST_CONF_DIR, 'traccar.xml');
fs.writeFileSync(TEST_XML, "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n</properties>\n");
Object.assign(process.env, {
  PORT: '18181', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'TKN', TELEGRAM_API_URL: 'http://127.0.0.1:18090',
  DATABASE_FILE: TEST_DB, UPLOADS_DIR: TEST_UPLOADS, CORS_ORIGINS: 'https://ok.example', TRACCAR_CONFIG_FILE: TEST_XML,
  BACKUP_DIR: path.join(TEST_CONF_DIR, 'b'), TRACCAR_INSTALL_DIR: TEST_CONF_DIR,
  TEMPLATES_MAIL_TRANSPORT: 'memory',
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const B = 'http://127.0.0.1:18181';
const call = async (method, p, { cookie, body } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const ADMIN = { cookie: 'JSESSIONID=admin' };
const JUAN = { cookie: 'JSESSIONID=juan' };
const GERENTE = { cookie: 'JSESSIONID=gerente' };

const kn = (kmh) => kmh / 1.852;
const T0 = Date.parse('2026-10-07T12:00:00Z');
const pos = (seconds, kmh) => ({ id: seconds, deviceId: 10, latitude: -2.17, longitude: -79.92, speed: kn(kmh), course: 0, valid: true, fixTime: new Date(T0 + seconds * 1000).toISOString(), attributes: {} });
const forward = async (position) => {
  await call('POST', '/traccar/positions?secret=s3cr3t', { body: { device: fake.devices[10], position } });
  await sleep(150);
};
const telegramTo = (chatId) => db.prepare("select payload from outbox where channel = 'telegram' and recipient = ? order by id").all(String(chatId)).map((r) => JSON.parse(r.payload).text);

(async () => {
  await sleep(300);

  await test('asignaciones: migración 17', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
  });

  await test('asignaciones: solo admin o gerente asignan', async () => {
    let r = await call('GET', '/users/6/alert-assignments', JUAN);
    assert.strictEqual(r.status, 403);
    // el gerente solo a sus usuarios (8), no a Ana (6)
    r = await call('GET', '/users/6/alert-assignments', GERENTE);
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/users/8/alert-assignments', GERENTE);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.available, []);
  });

  await test('asignaciones: el admin asigna su frenado brusco a Ana', async () => {
    let r = await call('PUT', '/eco-alerts/harshBraking', { ...ADMIN, body: { enabled: true, channels: ['web', 'telegram'] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call('GET', '/users/6/alert-assignments', ADMIN);
    assert.deepStrictEqual(r.body.available.map((a) => `${a.kind}:${a.type}`), ['eco:harshBraking']);
    // lo que no está encendido en la cuenta del admin no se puede asignar
    r = await call('PUT', '/users/6/alert-assignments', { ...ADMIN, body: { items: [{ kind: 'eco', type: 'harshBraking' }, { kind: 'route', type: 'routeStart' }] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.assigned, [{ kind: 'eco', type: 'harshBraking' }]);
    r = await call('GET', '/alert-assignments/mine', { cookie: 'JSESSIONID=x' });
    assert.strictEqual(r.status, 401);
  });

  await test('asignaciones: Ana recibe el aviso por su Telegram', async () => {
    await forward(pos(0, 80));
    await forward(pos(5, 30)); // -10 km/h por segundo
    const texts = telegramTo(666);
    assert.strictEqual(texts.length, 1, JSON.stringify(texts));
    assert.ok(texts[0].includes('FRENADO BRUSCO'), texts[0]);
  });

  await test('asignaciones: al quitarla ya no avisa', async () => {
    const r = await call('PUT', '/users/6/alert-assignments', { ...ADMIN, body: { items: [] } });
    assert.deepStrictEqual(r.body.assigned, []);
    await forward(pos(20, 80));
    await forward(pos(25, 30));
    assert.strictEqual(telegramTo(666).length, 1);
  });

  // ---------- Canales y plantillas propios del gerente ----------
  const GERENTE8 = { cookie: 'JSESSIONID=cliente8' };

  await test('gerente: solo el gerente maneja sus canales', async () => {
    let r = await call('GET', '/tenant/me/channels', JUAN);
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/tenant/me/channels', GERENTE);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.telegram.active, false);
    r = await call('PUT', '/tenant/me/channels/telegram', { ...GERENTE, body: { enabled: true, config: {} } });
    assert.strictEqual(r.status, 400);
  });

  await test('gerente: guarda su bot y la clave queda oculta', async () => {
    let r = await call('PUT', '/tenant/me/channels/telegram', { ...GERENTE, body: { enabled: true, config: { botToken: 'BOT-GERENTE' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.telegram.active, true);
    assert.notStrictEqual(r.body.telegram.config.botToken, 'BOT-GERENTE');
    // volver a guardar con la clave enmascarada la conserva
    r = await call('PUT', '/tenant/me/channels/telegram', { ...GERENTE, body: { enabled: true, config: { botToken: r.body.telegram.config.botToken } } });
    assert.strictEqual(r.status, 200);
    const row = db.prepare("select config from tenant_channels where manager_id = 7 and channel = 'telegram'").get();
    assert.strictEqual(JSON.parse(row.config).botToken, 'BOT-GERENTE');
  });

  await test('gerente: sus usuarios reciben por SU bot; los demás por el general', async () => {
    const membership = require(`${API}/modules/tenants/membership`);
    const delivery = require(`${API}/modules/delivery/service`);
    const outbox = require(`${API}/outbox/outbox`);
    await membership.refresh();
    assert.strictEqual(membership.managerOf(8), 7);
    assert.strictEqual(membership.managerOf(6), null);
    fake.users[8].attributes = { telegramChatId: '888' };
    db.prepare('delete from outbox').run();
    delivery.deliver({ users: [fake.users[8], fake.users[6]], channels: ['telegram'], title: 'T', message: 'M', type: 'test' });
    const rows = db.prepare("select recipient, payload from outbox where channel = 'telegram' order by recipient").all();
    assert.deepStrictEqual(rows.map((r) => [r.recipient, JSON.parse(r.payload).tenant ?? null]), [['666', null], ['888', 7]]);
    fake.telegramPaths.length = 0;
    await outbox.processBatch();
    await sleep(80);
    assert.ok(fake.telegramPaths.some((p) => p.includes('/botBOT-GERENTE/')), JSON.stringify(fake.telegramPaths));
    assert.ok(fake.telegramPaths.some((p) => p.includes('/botTKN/')), JSON.stringify(fake.telegramPaths));
  });

  await test('gerente: alertas nativas solo por Web y Push', async () => {
    let r = await call('GET', '/delivery/native-channels', GERENTE);
    assert.deepStrictEqual(r.body, { restricted: true, allowed: ['web', 'firebase'] });
    r = await call('GET', '/delivery/native-channels', GERENTE8);
    assert.strictEqual(r.body.restricted, true);
    r = await call('GET', '/delivery/native-channels', JUAN);
    assert.strictEqual(r.body.restricted, false);
  });

  await test('gerente: plantillas propias encima de las del administrador', async () => {
    let r = await call('GET', '/templates', JUAN);
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/templates', GERENTE);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body).slice(0, 200));
    assert.strictEqual(r.body.scope, 'manager');
    assert.strictEqual(r.body.short, undefined);
    assert.ok(r.body.email.some((e) => e.id === 'scheduledReport'));
    r = await call('PUT', '/templates/short/deviceOnline', { ...GERENTE, body: { body: 'x' } });
    assert.strictEqual(r.status, 403);
    r = await call('PUT', '/templates/route/routeStart', { ...GERENTE, body: { title: 'Salida de {{vehicle}} (Ñandú)' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const store = require(`${API}/modules/templates/store`);
    assert.ok(store.get('route', 'routeStart', 7).title.includes('Ñandú'));
    assert.ok(!store.get('route', 'routeStart').title.includes('Ñandú'));
    const { routeMessage } = require(`${API}/modules/routes/messages`);
    assert.ok(routeMessage({ type: 'routeStart', vehicleName: 'Hilux', routeName: 'Centro', managerId: 7 }).title.includes('Ñandú'));
    r = await call('DELETE', '/templates/route/routeStart', GERENTE);
    assert.strictEqual(r.status, 200);
    assert.ok(!store.get('route', 'routeStart', 7).title.includes('Ñandú'));
  });

  await test('gerente: WhatsApp propio con el formulario tipo gateway y prueba a un número', async () => {
    const http = require('http');
    const got = [];
    const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { got.push({ url: req.url, body: b }); res.end('ok'); }); }).listen(18183);
    let r = await call('PUT', '/tenant/me/channels/whatsapp', { ...GERENTE, body: { enabled: true, config: { method: 'POST', encoding: 'json', auth: 'none', url: 'http://127.0.0.1:18183/api/message?token=TK9&to=%NUMBER%&message=%MESSAGE%' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.whatsapp.active, true);
    assert.ok(!JSON.stringify(r.body).includes('TK9'), 'el token no vuelve al navegador');
    r = await call('POST', '/tenant/me/channels/whatsapp/test', { ...GERENTE, body: { phone: '593 99 000 1111' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    srv.close();
    assert.strictEqual(got.length, 1);
    assert.ok(got[0].url.startsWith('/api/message?token=TK9&to=593990001111&message='), got[0].url);
    assert.strictEqual(JSON.parse(got[0].body).to, '593990001111');
  });


  // ---------- Alertas de Traccar asignadas (copia propia del usuario) ----------
  await test('alertas Traccar: solo admin o gerente (a los suyos) asignan', async () => {
    assert.strictEqual((await call('GET', '/users/6/notification-assignments', JUAN)).status, 403);
    assert.strictEqual((await call('POST', '/users/6/notification-assignments', { ...GERENTE, body: { key: 'preset:sos', template: { type: 'alarm', alarms: 'sos' } } })).status, 403);
    const r = await call('GET', '/users/5/notification-assignments', ADMIN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.assigned, [], 'las alertas propias de Juan no cuentan como asignadas');
  });
  let sosCopy;
  await test('alertas Traccar: asignar una recomendada apagada crea la copia de Juan', async () => {
    const r = await call('POST', '/users/5/notification-assignments', { ...ADMIN, body: { key: 'preset:sos', template: { type: 'alarm', alarms: 'sos', description: 'Botón de pánico' } } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    sosCopy = fake.notifications.find((n) => n.id === r.body.notificationId);
    assert.strictEqual(sosCopy.userId, 5, 'queda vinculada solo a Juan');
    assert.strictEqual(sosCopy.type, 'alarm'); assert.strictEqual(sosCopy.attributes.alarms, 'sos');
    assert.strictEqual(sosCopy.attributes.assignedFrom, 'preset:sos'); assert.strictEqual(sosCopy.always, true);
    assert.strictEqual((await call('POST', '/users/5/notification-assignments', { ...ADMIN, body: { key: 'preset:sos', template: { type: 'alarm', alarms: 'sos' } } })).status, 409);
  });
  await test('alertas Traccar: copia de una personalizada apagada (sin comando ni horario del admin)', async () => {
    fake.notifications.push({ id: 80, userId: 1, type: 'vzPaused', always: false, notificators: 'web,command', commandId: 3, calendarId: 9, description: 'Motor', attributes: { vzOff: true, vzType: 'ignitionOn', geofenceIds: '4' }, devices: [] });
    const r = await call('POST', '/users/5/notification-assignments', { ...ADMIN, body: { key: 'notification:80' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const copy = fake.notifications.find((n) => n.id === r.body.notificationId);
    assert.strictEqual(copy.type, 'ignitionOn', 'la copia empieza encendida con su tipo real');
    assert.strictEqual(copy.notificators, 'web'); assert.strictEqual(copy.commandId, 0); assert.strictEqual(copy.calendarId, 0);
    assert.ok(!copy.attributes.vzOff && !copy.attributes.geofenceIds);
    assert.strictEqual((await call('POST', '/users/5/notification-assignments', { ...ADMIN, body: { key: 'notification:999' } })).status, 404);
    const list = await call('GET', '/users/5/notification-assignments', ADMIN);
    assert.deepStrictEqual(list.body.assigned.map((a) => a.key).sort(), ['notification:80', 'preset:sos']);
  });
  await test('alertas Traccar: quitar la asignación borra solo la copia', async () => {
    const r = await call('DELETE', `/users/5/notification-assignments/${sosCopy.id}`, ADMIN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(!fake.notifications.some((n) => n.id === sosCopy.id));
    assert.ok(fake.notifications.some((n) => n.id === 70), 'las alertas propias de Juan siguen');
    assert.strictEqual((await call('DELETE', '/users/5/notification-assignments/70', ADMIN)).status, 403, 'no borra las alertas propias del usuario');
  });

  for (const [status, name, error] of results) console.log(status === 'OK' ? '✔' : '✘', name, error || '');
  const failed = results.filter((r) => r[0] !== 'OK').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas OK`);
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`, TEST_UPLOADS, TEST_CONF_DIR]) fs.rmSync(f, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
