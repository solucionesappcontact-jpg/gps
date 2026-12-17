const assert = require('assert');
// Pruebas de Ecodriving: umbrales generales del Modo de conducción.
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const TEST_DB = path.join(os.tmpdir(), `platform-api-eco-${Date.now()}.db`);
const TEST_UPLOADS = path.join(os.tmpdir(), `platform-api-eco-up-${Date.now()}`);
const TEST_CONF_DIR = path.join(os.tmpdir(), `platform-api-eco-conf-${Date.now()}`);
fs.mkdirSync(TEST_CONF_DIR, { recursive: true });
const TEST_XML = path.join(TEST_CONF_DIR, 'traccar.xml');
fs.writeFileSync(TEST_XML, "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n</properties>\n");
Object.assign(process.env, {
  PORT: '18151', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: TEST_DB, UPLOADS_DIR: TEST_UPLOADS,
  CORS_ORIGINS: 'https://ok.example', TRACCAR_CONFIG_FILE: TEST_XML, BACKUP_DIR: path.join(TEST_CONF_DIR, 'b'), TRACCAR_INSTALL_DIR: TEST_CONF_DIR,
});
require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const B = 'http://127.0.0.1:18151';
const call = async (method, p, { cookie, body } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };

(async () => {
  await sleep(300);

  await test('ecodriving: base de datos en la versión 16', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
  });

  await test('ecodriving: sin sesión -> 401', async () => {
    const r = await call('GET', '/ecodriving');
    assert.strictEqual(r.status, 401);
  });

  await test('ecodriving: valores de fábrica (los que estaban quemados)', async () => {
    const r = await call('GET', '/platform-api/ecodriving', { cookie: 'JSESSIONID=juan' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.customized, false);
    assert.strictEqual(r.body.settings.speedingLimit, 95);
    assert.strictEqual(r.body.settings.accelerationThreshold, 5);
    assert.strictEqual(r.body.settings.brakingThreshold, 5);
    assert.strictEqual(r.body.settings.corneringCourseChange, 45);
    assert.strictEqual(r.body.settings.stopMinimumDuration, 120);
    assert.strictEqual(r.body.settings.penaltySpeeding, 6);
    assert.strictEqual(r.body.settings.useDeviceSpeedLimit, false);
    assert.deepStrictEqual(r.body.limits.speedingLimit, { min: 10, max: 300 });
  });

  await test('ecodriving: usuario normal NO puede cambiarlos', async () => {
    let r = await call('PUT', '/ecodriving', { cookie: 'JSESSIONID=juan', body: { speedingLimit: 80 } });
    assert.strictEqual(r.status, 403);
    r = await call('DELETE', '/ecodriving', { cookie: 'JSESSIONID=gerente' });
    assert.strictEqual(r.status, 403);
  });

  await test('ecodriving: admin guarda y todos ven el cambio', async () => {
    let r = await call('PUT', '/ecodriving', { cookie: 'JSESSIONID=admin', body: { speedingLimit: 80, penaltyBraking: 7.5, useDeviceSpeedLimit: true } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.customized, true);
    r = await call('GET', '/ecodriving', { cookie: 'JSESSIONID=juan' });
    assert.strictEqual(r.body.settings.speedingLimit, 80);
    assert.strictEqual(r.body.settings.penaltyBraking, 7.5);
    assert.strictEqual(r.body.settings.useDeviceSpeedLimit, true);
    assert.strictEqual(r.body.settings.accelerationThreshold, 5);
    const row = db.prepare("select updated_by from settings where key='ecodriving'").get();
    assert.strictEqual(row.updated_by, 1);
  });

  await test('ecodriving: valida rangos, tipos y claves', async () => {
    let r = await call('PUT', '/ecodriving', { cookie: 'JSESSIONID=admin', body: { speedingLimit: 5000 } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/ecodriving', { cookie: 'JSESSIONID=admin', body: { speedingLimit: 'rápido' } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/ecodriving', { cookie: 'JSESSIONID=admin', body: { hackeo: 1 } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/ecodriving', { cookie: 'JSESSIONID=admin', body: { useDeviceSpeedLimit: 'si' } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/ecodriving', { cookie: 'JSESSIONID=admin', body: [1, 2] });
    assert.strictEqual(r.status, 400);
    // nada de lo inválido quedó guardado
    r = await call('GET', '/ecodriving', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.body.settings.speedingLimit, 80);
  });

  await test('ecodriving: calificaciones en orden y parada < movimiento', async () => {
    let r = await call('PUT', '/ecodriving', { cookie: 'JSESSIONID=admin', body: { scoreGood: 95 } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/ecodriving', { cookie: 'JSESSIONID=admin', body: { stopSpeed: 10, minimumMovingSpeed: 5 } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/ecodriving', { cookie: 'JSESSIONID=admin', body: { scoreExcellent: 95, scoreVeryGood: 85, scoreGood: 75, scoreRegular: 65 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  });

  await test('ecodriving: restaurar valores de fábrica', async () => {
    const r = await call('DELETE', '/ecodriving', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.customized, false);
    assert.strictEqual(r.body.settings.speedingLimit, 95);
    assert.strictEqual(r.body.settings.scoreExcellent, 90);
  });

  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas OK`);
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`, TEST_UPLOADS, TEST_CONF_DIR]) fs.rmSync(f, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
