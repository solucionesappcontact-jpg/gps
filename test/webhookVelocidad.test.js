const assert = require('assert');
// Prueba: la alerta de exceso de velocidad de Traccar sale por webhook.
// Uso: node test/webhookVelocidad.test.js  (API 18240, Traccar falso 18241, receptor 18242)
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const API = path.join(__dirname, '..', 'src');
const STAMP = Date.now();
Object.assign(process.env, {
  PORT: '18240', TRACCAR_URL: 'http://127.0.0.1:18241', TRACCAR_SERVICE_TOKEN: 'svc', FORWARD_SECRET: 's3cr3t',
  TELEGRAM_ENABLED: 'false', DATABASE_FILE: path.join(os.tmpdir(), `platform-api-wh-${STAMP}.db`),
  UPLOADS_DIR: path.join(os.tmpdir(), `platform-api-wh-up-${STAMP}`), BACKUP_DIR: path.join(os.tmpdir(), `platform-api-wh-b-${STAMP}`),
  WEBHOOK_ALLOW_PRIVATE: 'true',
});

const user = { id: 5, name: 'Juan', administrator: false, attributes: {} };
const notification = { id: 70, type: 'deviceOverspeed', always: false, attributes: {}, notificators: 'web' };
const device = { id: 10, name: 'Hilux ABC123', uniqueId: '8600', attributes: {} };
const send = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const cookie = /JSESSIONID=(\w+)/.exec(req.headers.cookie || '')?.[1];
  if (u.pathname === '/api/server') return send(res, 200, { id: 1 });
  if (u.pathname === '/api/session') return cookie === 'juan' ? send(res, 200, user) : send(res, 404, '');
  if (u.pathname === '/api/notifications') {
    if (u.searchParams.get('deviceId')) return send(res, 200, [notification]);
    return send(res, 200, [notification]);
  }
  if (u.pathname === '/api/users/5') return send(res, 200, user);
  if (u.pathname === '/api/devices') return send(res, 200, [device]);
  return send(res, 404, '');
}).listen(18241);

const received = [];
http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => { received.push({ headers: req.headers, body }); res.writeHead(200); res.end('ok'); });
}).listen(18242);

const server = require(`${API}/server.js`);
const outbox = require(`${API}/outbox/outbox`);
const B = 'http://127.0.0.1:18240';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (method, p, body) => {
  const r = await fetch(B + p, { method, headers: { Cookie: 'JSESSIONID=juan', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};

(async () => {
  await sleep(400);
  try {
    const saved = await call('PUT', '/alert-webhooks/notification:70', { url: 'http://127.0.0.1:18242/hook', enabled: true });
    assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
    const secret = saved.body.secret;

    // Lo que reenvía Traccar cuando un vehículo supera el límite (72 nudos ≈ 133,3 km/h).
    const r = await fetch(`${B}/traccar/events?secret=s3cr3t`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: { id: 99, type: 'deviceOverspeed', attributes: { speed: 38.9, speedLimit: 22.2 } }, device, position: { latitude: 6.2442, longitude: -75.5812, speed: 38.9, course: 90, fixTime: '2026-12-18T20:00:00Z' } }),
    });
    assert.strictEqual(r.status, 202);
    await sleep(600);
    await outbox.processBatch();
    await sleep(200);

    assert.strictEqual(received.length, 1, `se esperaba 1 webhook y llegaron ${received.length}`);
    const { headers, body } = received[0];
    const json = JSON.parse(body);
    assert.strictEqual(headers['x-velozatech-event'], 'deviceOverspeed');
    assert.strictEqual(headers['x-velozatech-signature'], `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`);
    assert.strictEqual(json.alert.title, 'Exceso de velocidad');
    assert.strictEqual(json.device.name.includes('ABC123'), true);
    assert.strictEqual(json.position.speedKmh, 72);
    console.log('JSON recibido:', JSON.stringify(json, null, 2));

    console.log('\nOK  el exceso de velocidad de Traccar llega por webhook, firmado y con la velocidad en km/h');
    process.exit(0);
  } catch (error) {
    console.log('FAIL', error.message);
    process.exit(1);
  }
})();
