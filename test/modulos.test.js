const assert = require('assert');
// Pruebas de «Módulos por usuario» (1.1.5): el admin apaga módulos con
// atributos ui.disable…; lo que se apaga a un gerente también vale para
// sus usuarios; la API corta Video y Rutas a quien no los tiene.
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const TMP = path.join(os.tmpdir(), `platform-api-modulos-${Date.now()}`);
fs.mkdirSync(TMP, { recursive: true });
Object.assign(process.env, {
  PORT: '18360', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: path.join(TMP, 'api.db'), UPLOADS_DIR: path.join(TMP, 'up'),
  TRACCAR_CONFIG_FILE: path.join(TMP, 'traccar.xml'), BACKUP_DIR: path.join(TMP, 'b'), TRACCAR_INSTALL_DIR: TMP,
  VIDEO_ENABLED: 'false', VIDEO_EVENTS_DIR: path.join(TMP, 'ev'), VIDEO_RECORD_DIR: path.join(TMP, 'rec'),
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const B = 'http://127.0.0.1:18360';
const call = async (method, p, cookie) => {
  const r = await fetch(B + p, { method, headers: cookie ? { Cookie: cookie } : {} });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };

(async () => {
  await sleep(400);
  // Juan (usuario): sin Rutas ni Reportes. Gerente 7: sin Video → su cliente 8 tampoco.
  fake.users[5].attributes['ui.disableRoutes'] = 'true';
  fake.users[5].disableReports = true;
  fake.users[7].attributes['ui.disableVideo'] = true;
  fake.users[7].attributes['vz.flag'] = 'PE';
  // El gerente entra una vez (se registra su empresa).
  await call('GET', '/branding', 'JSESSIONID=gerente');

  await test('admin: ningún módulo apagado', async () => {
    const r = await call('GET', '/modules/me', 'JSESSIONID=admin');
    assert.strictEqual(r.status, 200); assert.deepStrictEqual(r.body.disabled, {});
  });
  await test('usuario: sus propios módulos apagados (Rutas y Reportes)', async () => {
    const r = await call('GET', '/modules/me', 'JSESSIONID=juan');
    assert.deepStrictEqual(r.body.disabled, { routes: true, reports: true });
  });
  await test('gerente sin Video: su usuario hereda Video apagado', async () => {
    let r = await call('GET', '/modules/me', 'JSESSIONID=gerente');
    assert.deepStrictEqual(r.body.disabled, { video: true });
    r = await call('GET', '/modules/me', 'JSESSIONID=cliente8');
    assert.deepStrictEqual(r.body.disabled, { video: true });
  });
  await test('API: Video bloqueado (403) para el usuario del gerente', async () => {
    const r = await call('GET', '/video/devices/10', 'JSESSIONID=cliente8');
    assert.strictEqual(r.status, 403); assert.match(r.body.error, /no está habilitado/);
    const ev = await call('GET', '/video/events', 'JSESSIONID=cliente8');
    assert.strictEqual(ev.status, 403);
  });
  await test('API: Video sigue para quien sí lo tiene', async () => {
    const r = await call('GET', '/video/devices/10', 'JSESSIONID=juan');
    assert.notStrictEqual(r.status, 403);
  });
  await test('API: alertas de Rutas bloqueadas (403) para Juan', async () => {
    assert.strictEqual((await call('GET', '/route-alerts', 'JSESSIONID=juan')).status, 403);
    assert.notStrictEqual((await call('GET', '/route-alerts', 'JSESSIONID=admin')).status, 403);
  });
  await test('bandera: el usuario del gerente hereda la del gerente; admin y gerente no heredan', async () => {
    let r = await call('GET', '/modules/me', 'JSESSIONID=cliente8');
    assert.strictEqual(r.body.flag, 'PE');
    r = await call('GET', '/modules/me', 'JSESSIONID=gerente');
    assert.strictEqual(r.body.flag, null);
    r = await call('GET', '/modules/me', 'JSESSIONID=admin');
    assert.strictEqual(r.body.flag, null);
    r = await call('GET', '/modules/me', 'JSESSIONID=juan');
    assert.strictEqual(r.body.flag, null);
  });
  await test('sin sesión: 401', async () => {
    assert.strictEqual((await call('GET', '/modules/me')).status, 401);
  });

  const failed = results.filter((r) => r[0] !== 'OK');
  results.forEach((r) => console.log(r.join(' | ')));
  console.log(failed.length ? `${failed.length} FALLARON` : `${results.length}/${results.length} pruebas de módulos OK`);
  process.exit(failed.length ? 1 : 0);
})();
