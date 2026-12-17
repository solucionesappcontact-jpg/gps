const assert = require('assert');
// Pruebas de "Puertos de dispositivos" y plantillas de activación.
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const STAMP = Date.now();
const TEST_DB = path.join(os.tmpdir(), `platform-api-puertos-${STAMP}.db`);
const TEST_UPLOADS = path.join(os.tmpdir(), `platform-api-puertos-up-${STAMP}`);
const TEST_CONF_DIR = path.join(os.tmpdir(), `platform-api-puertos-conf-${STAMP}`);
fs.mkdirSync(TEST_CONF_DIR, { recursive: true });
const TEST_XML = path.join(TEST_CONF_DIR, 'traccar.xml');
// Tu servidor escucha Teltonika en un puerto propio (no el de fábrica 5027).
fs.writeFileSync(TEST_XML, "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n    <entry key='teltonika.port'>6027</entry>\n</properties>\n");
Object.assign(process.env, {
  PORT: '18215', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: TEST_DB, UPLOADS_DIR: TEST_UPLOADS,
  CORS_ORIGINS: 'https://ok.example', TRACCAR_CONFIG_FILE: TEST_XML, BACKUP_DIR: path.join(TEST_CONF_DIR, 'b'), TRACCAR_INSTALL_DIR: TEST_CONF_DIR,
});
require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const B = 'http://127.0.0.1:18215';
const call = async (method, p, { cookie, body } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const ADMIN = 'JSESSIONID=admin';
const MANAGER = 'JSESSIONID=gerente';
const USER = 'JSESSIONID=juan';
const PROTOCOLS = ['gps103', 'gl200', 'suntech', 'jt600', 'jt808', 'meitrack', 'gt06', 'teltonika', 'topflytech', 'osmand', 't800x', 'at2000', 'dualcam', 'jt1078', 'h02'];

(async () => {
  await sleep(300);

  await test('puertos: datos con todos los protocolos y muchos modelos', () => {
    const ports = require(`${API}/modules/deviceCatalog/ports.json`);
    const devices = require(`${API}/modules/deviceCatalog/devices.json`);
    PROTOCOLS.forEach((p) => assert.ok(ports[p], `falta puerto de ${p}`));
    assert.strictEqual(ports.gt06, 5023); assert.strictEqual(ports.osmand, 5055); assert.strictEqual(ports.jt1078, 5263);
    assert.ok(devices.length > 1000, `solo ${devices.length} modelos`);
    PROTOCOLS.forEach((p) => assert.ok(devices.some((d) => d.protocol === p), `sin modelos de ${p}`));
  });

  await test('puertos: sin sesión -> 401 y usuario normal -> 403', async () => {
    assert.strictEqual((await call('GET', '/device-catalog/search?q=gt06')).status, 401);
    assert.strictEqual((await call('GET', '/device-catalog/search?q=gt06', { cookie: USER })).status, 403);
    assert.strictEqual((await call('GET', '/device-catalog/activation', { cookie: USER })).status, 403);
  });

  await test('puertos: búsqueda exacta de modelo devuelve protocolo y puerto', async () => {
    const r = await call('GET', '/device-catalog/search?q=GT06N', { cookie: MANAGER });
    assert.strictEqual(r.status, 200);
    const first = r.body.results[0];
    assert.ok(/GT06N/i.test(first.model), first.model);
    assert.strictEqual(first.protocol, 'gt06'); assert.strictEqual(first.port, 5023);
    assert.strictEqual(first.configuredPort, null);
    assert.ok(first.templateId, 'debería tener plantilla');
  });

  await test('puertos: búsqueda sin mayúsculas, con espacios/guiones y tildes', async () => {
    let r = await call('GET', '/device-catalog/search?q=fmb%20920', { cookie: ADMIN });
    assert.ok(r.body.results.some((x) => x.model === 'Teltonika FMB920'), JSON.stringify(r.body.results.slice(0, 3)));
    r = await call('GET', `/device-catalog/search?q=${encodeURIComponent('TELTÓNIKA fmb920')}`, { cookie: ADMIN });
    assert.strictEqual(r.body.results[0].protocol, 'teltonika');
    r = await call('GET', '/device-catalog/search?q=st-901', { cookie: ADMIN });
    assert.ok(r.body.results.length > 0);
    // h02 (Sinotrack, Boxtrack, Cantrack) ya trae su plantilla de fábrica.
    assert.ok(r.body.results.some((x) => x.protocol === 'h02'));
  });

  await test('puertos: tolera un error de tipeo', async () => {
    const r = await call('GET', '/device-catalog/search?q=queclnk%20gv300', { cookie: ADMIN });
    assert.ok(r.body.results.some((x) => x.protocol === 'gl200'), JSON.stringify(r.body.results.slice(0, 3)));
  });

  await test('puertos: el puerto de traccar.xml manda ("configurado en tu servidor")', async () => {
    const r = await call('GET', '/device-catalog/search?q=teltonika%20fmb920', { cookie: ADMIN });
    const hit = r.body.results.find((x) => x.protocol === 'teltonika');
    assert.strictEqual(hit.port, 6027); assert.strictEqual(hit.configuredPort, 6027); assert.strictEqual(hit.defaultPort, 5027);
  });

  await test('puertos: máximo 30 resultados y consulta corta vacía', async () => {
    let r = await call('GET', '/device-catalog/search?q=queclink', { cookie: ADMIN });
    assert.ok(r.body.results.length <= 30 && r.body.total > 30);
    r = await call('GET', '/device-catalog/search?q=a', { cookie: ADMIN });
    assert.strictEqual(r.body.results.length, 0);
  });

  await test('puertos: escribir un protocolo lo muestra primero', async () => {
    const r = await call('GET', '/device-catalog/search?q=osmand', { cookie: ADMIN });
    assert.strictEqual(r.body.results[0].protocol, 'osmand'); assert.strictEqual(r.body.results[0].port, 5055);
  });

  await test('puertos: modelos de un protocolo (Dispositivo → Modelo)', async () => {
    assert.strictEqual((await call('GET', '/device-catalog/models?protocol=jt808', { cookie: USER })).status, 403);
    let r = await call('GET', '/device-catalog/models?protocol=JT808', { cookie: MANAGER });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.protocol, 'jt808');
    assert.ok(r.body.models.length > 20 && r.body.models.every((m) => m.protocol === 'jt808' && m.port === 5015));
    assert.ok(r.body.models.some((m) => m.model === 'Jimi IoT JC450'));
    const names = r.body.models.map((m) => m.model.toLowerCase());
    assert.strictEqual(new Set(names).size, names.length, 'sin repetidos');
    r = await call('GET', '/device-catalog/models', { cookie: ADMIN });
    assert.ok(r.body.models.length > 1000 && r.body.protocol === null);
    r = await call('GET', '/device-catalog/models?protocol=teltonika', { cookie: ADMIN });
    assert.ok(r.body.models.every((m) => m.port === 6027), 'usa el puerto de traccar.xml');
  });

  let templates;
  await test('plantillas: se siembran las 15 de fábrica con pasos', async () => {
    const r = await call('GET', '/device-catalog/activation', { cookie: MANAGER });
    assert.strictEqual(r.status, 200);
    templates = r.body;
    assert.strictEqual(templates.length, 15);
    PROTOCOLS.forEach((p) => assert.ok(templates.some((t) => t.protocol === p), `sin plantilla ${p}`));
    templates.forEach((t) => { assert.ok(t.steps.length >= 2, t.name); assert.ok(t.factory); assert.ok(t.source); });
    const gt06 = templates.find((t) => t.protocol === 'gt06');
    assert.ok(gt06.steps.some((s) => s.command === 'SERVER,1,{{server}},{{port}},0#'));
    assert.strictEqual(templates.find((t) => t.protocol === 'teltonika').effectivePort, 6027);
  });

  await test('plantillas: el gerente no puede editar', async () => {
    const id = templates[0].id;
    assert.strictEqual((await call('PUT', `/device-catalog/activation/${id}`, { cookie: MANAGER, body: { protocol: 'gt06', name: 'x' } })).status, 403);
    assert.strictEqual((await call('POST', '/device-catalog/activation', { cookie: MANAGER, body: { protocol: 'gt06', name: 'x' } })).status, 403);
    assert.strictEqual((await call('DELETE', `/device-catalog/activation/${id}`, { cookie: MANAGER })).status, 403);
    assert.strictEqual((await call('PUT', '/device-catalog/settings', { cookie: MANAGER, body: { gpsHost: 'x.com' } })).status, 403);
  });

  let customId;
  await test('plantillas: crear, validar, leer, editar y borrar', async () => {
    let r = await call('POST', '/device-catalog/activation', { cookie: ADMIN, body: { protocol: '', name: '' } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/device-catalog/activation', { cookie: ADMIN, body: { protocol: 'xexun', name: 'Xexun XT-009', port: 99999 } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/device-catalog/activation', { cookie: ADMIN, body: { protocol: 'XEXUN', name: 'Xexun XT-009', password: '123456', steps: [{ title: 'Servidor', command: 'adminip{{password}} {{server}} {{port}}', note: '' }, { title: '', command: '', note: '' }] } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    customId = r.body.id;
    assert.strictEqual(r.body.protocol, 'xexun'); assert.strictEqual(r.body.effectivePort, 5006); assert.strictEqual(r.body.steps.length, 1); assert.strictEqual(r.body.factory, false);
    r = await call('PUT', `/device-catalog/activation/${customId}`, { cookie: ADMIN, body: { protocol: 'xexun', name: 'Xexun', port: 7013, steps: [{ title: 'A', command: 'B', note: 'C' }, { title: 'D', command: 'E' }] } });
    assert.strictEqual(r.body.effectivePort, 7013); assert.deepStrictEqual(r.body.steps.map((s) => s.title), ['A', 'D']);
    r = await call('GET', `/device-catalog/activation/${customId}`, { cookie: MANAGER });
    assert.strictEqual(r.body.name, 'Xexun');
    r = await call('GET', '/device-catalog/search?q=xexun', { cookie: ADMIN });
    assert.ok(r.body.results.some((x) => x.protocol === 'xexun' && x.templateId === customId));
    r = await call('POST', `/device-catalog/activation/${customId}/restore`, { cookie: ADMIN });
    assert.strictEqual(r.status, 400);
    r = await call('DELETE', `/device-catalog/activation/${customId}`, { cookie: ADMIN });
    assert.strictEqual(r.body.deleted, true);
    assert.strictEqual((await call('GET', `/device-catalog/activation/${customId}`, { cookie: ADMIN })).status, 404);
  });

  await test('plantillas: restaurar valores de fábrica', async () => {
    const gt06 = templates.find((t) => t.protocol === 'gt06');
    let r = await call('PUT', `/device-catalog/activation/${gt06.id}`, { cookie: ADMIN, body: { protocol: 'gt06', name: 'Cambiado', steps: [] } });
    assert.strictEqual(r.body.name, 'Cambiado'); assert.strictEqual(r.body.steps.length, 0);
    r = await call('POST', `/device-catalog/activation/${gt06.id}/restore`, { cookie: ADMIN });
    assert.strictEqual(r.body.name, gt06.name); assert.deepStrictEqual(r.body.steps, gt06.steps);
  });

  await test('plantillas: borrar una de fábrica y recuperarla; no se vuelve a sembrar sola', async () => {
    const osm = templates.find((t) => t.protocol === 'osmand');
    await call('DELETE', `/device-catalog/activation/${osm.id}`, { cookie: ADMIN });
    // Reiniciar el módulo no debe volver a sembrar (ya se sembró una vez).
    const before = db.prepare('SELECT COUNT(*) n FROM activation_templates').get().n;
    delete require.cache[require.resolve(`${API}/modules/deviceCatalog/service`)];
    require(`${API}/modules/deviceCatalog/service`);
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM activation_templates').get().n, before);
    const r = await call('POST', '/device-catalog/activation/restore-missing', { cookie: ADMIN });
    assert.strictEqual(r.body.created, 1); assert.strictEqual(r.body.templates.length, 15);
  });

  await test('plantillas nuevas (h02): se agregan una sola vez en instalaciones existentes', async () => {
    const load = () => {
      delete require.cache[require.resolve(`${API}/modules/deviceCatalog/service`)];
      require(`${API}/modules/deviceCatalog/service`);
    };
    const h02 = () => db.prepare("SELECT COUNT(*) n FROM activation_templates WHERE seed_key = 'h02'").get().n;
    // Instalación vieja: sin h02 y sin la marca de «ya ofrecida».
    db.prepare("DELETE FROM activation_templates WHERE seed_key = 'h02'").run();
    db.prepare("DELETE FROM settings WHERE key = 'deviceCatalog.laterSeeds'").run();
    load();
    assert.strictEqual(h02(), 1, 'se agrega al actualizar');
    const t = db.prepare("SELECT * FROM activation_templates WHERE seed_key = 'h02'").get();
    assert.strictEqual(t.protocol, 'h02');
    assert.ok(JSON.parse(t.steps).some((s) => s.command === '804{{password}} {{server}} {{port}}'));
    // Si el administrador la borra, no vuelve sola.
    db.prepare("DELETE FROM activation_templates WHERE seed_key = 'h02'").run();
    load();
    assert.strictEqual(h02(), 0);
    const r = await call('POST', '/device-catalog/activation/restore-missing', { cookie: ADMIN });
    assert.strictEqual(r.body.created, 1);
  });

  await test('ajustes: dominio del servidor GPS', async () => {
    let r = await call('GET', '/device-catalog/settings', { cookie: MANAGER });
    assert.strictEqual(r.body.gpsHost, ''); assert.strictEqual(r.body.traccarXmlReadable, true); assert.strictEqual(r.body.configuredPorts.teltonika, 6027);
    r = await call('PUT', '/device-catalog/settings', { cookie: ADMIN, body: { gpsHost: 'https://gps.midominio.com/' } });
    assert.strictEqual(r.body.gpsHost, 'gps.midominio.com');
    r = await call('PUT', '/device-catalog/settings', { cookie: ADMIN, body: { gpsHost: 'mal dominio' } });
    assert.strictEqual(r.status, 400);
    r = await call('GET', '/device-catalog/settings', { cookie: ADMIN });
    assert.strictEqual(r.body.gpsHost, 'gps.midominio.com');
  });

  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas OK`);
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`, TEST_UPLOADS, TEST_CONF_DIR]) fs.rmSync(f, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
