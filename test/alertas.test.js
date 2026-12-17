const assert = require('assert');
// Pruebas de las alertas de ruta con horario y comando.  Uso: node test/alertas.test.js
// Usa su propio Traccar falso (puerto 18211) y su propia base: no choca con e2e.test.js.
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const API = path.join(__dirname, '..', 'src');
const TEST_DB = path.join(os.tmpdir(), `platform-api-alertas-${Date.now()}.db`);
Object.assign(process.env, {
  PORT: '18210', TRACCAR_URL: 'http://127.0.0.1:18211', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: TEST_DB,
  UPLOADS_DIR: path.join(os.tmpdir(), `platform-api-alertas-up-${Date.now()}`),
});

const commands = [];
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
const users = { 5: { id: 5, name: 'Juan', administrator: false, attributes: {} } };
const device = { id: 10, name: 'Hilux', uniqueId: '8600', attributes: {} };
const route = { id: 30, name: 'Ruta Centro', area: 'LINESTRING (-2.17 -79.92, -2.16 -79.91, -2.15 -79.90)', attributes: { route: true } };
http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
    const p = new URL(req.url, 'http://x').pathname;
    const auth = req.headers.authorization === 'Bearer svc';
    const juan = (req.headers.cookie || '').includes('JSESSIONID=juan');
    if (p === '/api/server') return send(res, 200, { id: 1 });
    if (p === '/api/session') return juan ? send(res, 200, users[5]) : send(res, 404, 'no', 'text/plain');
    if (!auth && !juan) return send(res, 401, 'no', 'text/plain');
    if (p === '/api/geofences') return send(res, 200, [route]);
    if (p === '/api/devices') return send(res, 200, [device]);
    if (p === '/api/users/5') return send(res, 200, users[5]);
    if (p === '/api/server/geocode') return send(res, 200, 'Guayaquil', 'text/plain');
    if (p === '/api/commands/send') { commands.push(JSON.parse(body)); return send(res, 200, {}); }
    send(res, 404, 'nf', 'text/plain');
  });
}).listen(18211);

require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const service = require(`${API}/modules/routes/service`);
const B = 'http://127.0.0.1:18210';
const call = async (method, p, { body } = {}) => {
  const r = await fetch(B + p, { method, headers: { Cookie: 'JSESSIONID=juan', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const grid = (days, from, to) => Array.from({ length: 168 }, (_, i) => (days.includes(Math.floor(i / 24)) && i % 24 >= from && i % 24 < to ? '1' : '0')).join('');

(async () => {
  await sleep(300);
  await test('columnas schedule y command creadas sin migración nueva', () => {
    const cols = db.prepare('PRAGMA table_info(route_alerts)').all().map((c) => c.name);
    assert.ok(cols.includes('schedule') && cols.includes('command'));
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
  });
  await test('inSchedule respeta día y hora de la zona horaria', () => {
    const sch = { grid: grid([0, 1, 2, 3, 4], 8, 18), tz: 'America/Guayaquil' };
    assert.strictEqual(service.inSchedule(sch, new Date('2026-10-05T15:00:00Z')), true, 'lunes 10:00 Ecuador');
    assert.strictEqual(service.inSchedule(sch, new Date('2026-10-05T12:59:00Z')), false, 'lunes 07:59 Ecuador');
  });
  await test('inSchedule: sábado y fuera de horas', () => {
    const sch = { grid: grid([0, 1, 2, 3, 4], 8, 18), tz: 'America/Guayaquil' };
    assert.strictEqual(service.inSchedule(sch, new Date('2026-10-10T17:00:00Z')), false, 'sábado');
    assert.strictEqual(service.inSchedule(sch, new Date('2026-10-06T03:00:00Z')), false, 'lunes 22:00');
    assert.strictEqual(service.inSchedule(null, new Date()), true, 'sin horario = siempre');
  });
  await test('guardar horario y comando; GET los devuelve', async () => {
    const r = await call('PUT', '/route-alerts/routeStart', { body: { routeIds: [30], channels: ['web'], schedule: { grid: grid([0, 1, 2, 3, 4, 5, 6], 0, 24).replace(/1/g, (m, i) => (i % 24 < 6 ? '1' : '0')), tz: 'America/Guayaquil' }, command: { type: 'engineStop', attributes: {}, description: 'Bloquear' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.alerts.routeStart.schedule.tz, 'America/Guayaquil');
    assert.strictEqual(r.body.alerts.routeStart.command.type, 'engineStop');
    assert.strictEqual(r.body.alerts.routeEnd.schedule, null);
  });
  await test('un PUT sin schedule/command conserva lo guardado', async () => {
    const r = await call('PUT', '/route-alerts/routeStart', { body: { enabled: true, routeIds: [30], channels: ['web'] } });
    assert.ok(r.body.alerts.routeStart.schedule && r.body.alerts.routeStart.command);
  });
  await test('validaciones: horario, comando y canales', async () => {
    let r = await call('PUT', '/route-alerts/routeEnd', { body: { channels: ['web'], schedule: { grid: 'abc' } } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/route-alerts/routeEnd', { body: { channels: ['web'], command: { type: 'rm -rf' } } }); assert.strictEqual(r.status, 400);
    r = await call('PUT', '/route-alerts/routeEnd', { body: { channels: [] } }); assert.strictEqual(r.status, 400, 'sin canal ni comando');
    r = await call('PUT', '/route-alerts/routeEnd', { body: { channels: [], command: { type: 'engineResume' } } }); assert.strictEqual(r.status, 200, 'solo comando vale');
    r = await call('PUT', '/route-alerts/routeEnd', { body: { channels: ['web'], schedule: { grid: '1'.repeat(168) }, command: null } });
    assert.strictEqual(r.body.alerts.routeEnd.schedule, null, 'todo encendido = sin horario');
    assert.strictEqual(r.body.alerts.routeEnd.command, null);
  });
  const pos = async (lat, lon, i, fixTime) => {
    await fetch(`${B}/traccar/positions?secret=s3cr3t`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device, position: { id: 800 + i, deviceId: 10, latitude: lat, longitude: lon, fixTime, attributes: {} } }) });
    await sleep(300);
  };
  const countAlerts = () => db.prepare("SELECT n.type FROM notifications n JOIN notification_recipients r ON r.notification_id = n.id WHERE r.user_id = 5 AND n.type LIKE 'route%'").all().length;
  await test('inicio dentro del horario avisa y envía el comando; fin fuera de horario no hace nada', async () => {
    const night = grid([0, 1, 2, 3, 4, 5, 6], 0, 6); // 00–06 hora Ecuador; el recorrido ocurre a las 12:00
    let r = await call('PUT', '/route-alerts/routeStart', { body: { routeIds: [30], channels: ['web'], schedule: null, command: { type: 'engineStop', attributes: {}, description: 'Bloquear' } } });
    assert.strictEqual(r.status, 200);
    r = await call('PUT', '/route-alerts/routeEnd', { body: { routeIds: [30], channels: ['web'], schedule: { grid: night, tz: 'America/Guayaquil' }, command: { type: 'engineResume', attributes: {} } } });
    assert.strictEqual(r.status, 200);
    service._forgetCaches();
    await sleep(5200); // la lista de alertas activas se refresca cada 5 s
    const track = [[-2.1699, -79.9199], [-2.165, -79.915], [-2.155, -79.905], [-2.1501, -79.9001]];
    for (let i = 0; i < track.length; i += 1) await pos(track[i][0], track[i][1], i, new Date(Date.UTC(2026, 9, 6, 17, i)).toISOString());
    await sleep(800);
    assert.strictEqual(countAlerts(), 1, 'solo el inicio');
    assert.deepStrictEqual(commands.map((c) => [c.deviceId, c.type]), [[10, 'engineStop']]);
  });
  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas OK`);
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) fs.rmSync(f, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
