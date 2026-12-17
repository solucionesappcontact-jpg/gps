const assert = require('assert');
// Pruebas de mensajes: la lista de contactos solo trae cuentas de personas.
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const TEST_DB = path.join(os.tmpdir(), `platform-api-msg-${Date.now()}.db`);
const TEST_UPLOADS = path.join(os.tmpdir(), `platform-api-msg-up-${Date.now()}`);
const TEST_CONF_DIR = path.join(os.tmpdir(), `platform-api-msg-conf-${Date.now()}`);
fs.mkdirSync(TEST_CONF_DIR, { recursive: true });
const TEST_XML = path.join(TEST_CONF_DIR, 'traccar.xml');
fs.writeFileSync(TEST_XML, "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n</properties>\n");
Object.assign(process.env, {
  PORT: '18141', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: TEST_DB, UPLOADS_DIR: TEST_UPLOADS,
  CORS_ORIGINS: 'https://ok.example', TRACCAR_CONFIG_FILE: TEST_XML, BACKUP_DIR: path.join(TEST_CONF_DIR, 'b'), TRACCAR_INSTALL_DIR: TEST_CONF_DIR,
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const messages = require(`${API}/modules/messages/service`);
const B = 'http://127.0.0.1:18141';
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
  // cuentas que NO son personas
  Object.assign(fake.users, {
    20: { id: 20, name: 'Temporal', email: 't@x.com', administrator: false, temporary: true, attributes: {} },
    21: { id: 21, name: 'Apagado', email: 'a@x.com', administrator: false, disabled: true, attributes: {} },
    22: { id: 22, name: '', email: '', administrator: false, attributes: {} },
  });
  fake.managed[7] = [8, 20, 21, 22];
  messages.resetDirectory();

  await test('mensajes: el admin solo ve cuentas de personas', async () => {
    const r = await call('GET', '/messages/contacts', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 200);
    const ids = r.body.map((c) => c.id).sort((a, b) => a - b);
    assert.deepStrictEqual(ids, [0, 5, 6, 7, 8], 'el asistente (0) y las personas');
    assert.ok(r.body.every((c) => ['manager', 'user', 'client', 'admin', 'bot'].includes(c.role)));
  });
  await test('mensajes: el gerente no ve cuentas que no son personas', async () => {
    const r = await call('GET', '/messages/contacts', { cookie: 'JSESSIONID=gerente' });
    assert.deepStrictEqual(r.body.map((c) => c.id).sort((a, b) => a - b), [0, 1, 8]);
  });
  await test('mensajes: no se puede escribir a una cuenta que no es persona', async () => {
    let r = await call('POST', '/messages/thread/20', { cookie: 'JSESSIONID=admin', body: { body: 'hola' } });
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/messages/thread/22', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 403);
  });
  await test('mensajes: una conversación vieja con una cuenta que ya no es persona no rompe', async () => {
    db.prepare('INSERT INTO messages (from_user, to_user, body) VALUES (?, ?, ?)').run(21, 1, 'mensaje viejo');
    db.prepare('INSERT INTO messages (from_user, to_user, body) VALUES (?, ?, ?)').run(1, 21, 'respuesta vieja');
    messages.resetDirectory();
    let r = await call('GET', '/messages/contacts', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 200);
    assert.ok(!r.body.some((c) => c.id === 21));
    r = await call('GET', '/messages/unread', { cookie: 'JSESSIONID=admin' });
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.latest.every((m) => typeof m.fromName === 'string'));
  });

  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas OK`);
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`, TEST_UPLOADS, TEST_CONF_DIR]) fs.rmSync(f, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
