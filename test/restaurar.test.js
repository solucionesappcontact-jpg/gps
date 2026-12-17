const assert = require('assert');
// Pruebas de Respaldos → Restaurar y Subir respaldo. Traccar y MySQL son
// FALSOS (el «mysql» falso guarda lo que recibe para revisarlo).
const os = require('os');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const API = path.join(__dirname, '..', 'src');
const STAMP = Date.now();
const TEST_DB = path.join(os.tmpdir(), `platform-api-rest-${STAMP}.db`);
const TEST_UPLOADS = path.join(os.tmpdir(), `platform-api-rest-up-${STAMP}`);
const TEST_CONF_DIR = path.join(os.tmpdir(), `platform-api-rest-conf-${STAMP}`);
const TEST_BACKUPS = path.join(TEST_CONF_DIR, 'respaldos');
const FAKE_BIN = path.join(TEST_CONF_DIR, 'bin');
const FAKE_DB_LOG = path.join(TEST_CONF_DIR, 'fake-db.log');
const FAKE_STDIN = path.join(TEST_CONF_DIR, 'fake-mysql-stdin.sql');
fs.mkdirSync(FAKE_BIN, { recursive: true });
const TEST_XML = path.join(TEST_CONF_DIR, 'traccar.xml');
fs.writeFileSync(
  TEST_XML,
  "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n" +
    "    <entry key='database.driver'>org.mariadb.jdbc.Driver</entry>\n" +
    "    <entry key='database.url'>jdbc:mariadb://127.0.0.1:3306/traccar?useSsl=false</entry>\n" +
    "    <entry key='database.user'>traccar</entry>\n    <entry key='database.password'>clave-secreta</entry>\n</properties>\n",
);
// mysqldump falso: un volcado pequeño. mysql falso: con -e responde
// consultas; sin -e guarda lo que llega por la entrada (la restauración).
fs.writeFileSync(path.join(FAKE_BIN, 'mysqldump'), `#!${process.execPath}
process.stdout.write('-- MySQL dump falso (estado actual)\\nCREATE TABLE tc_users (id int);\\n');
`, { mode: 0o755 });
fs.writeFileSync(path.join(FAKE_BIN, 'mysql'), `#!${process.execPath}
const fs = require('fs');
const argv = process.argv.slice(2);
const i = argv.indexOf('-e');
if (i >= 0) {
  const sql = argv[i + 1];
  fs.appendFileSync(process.env.FAKE_DB_LOG, JSON.stringify({ tool: 'mysql', sql, pwd: process.env.MYSQL_PWD }) + '\\n');
  if (/information_schema/.test(sql)) process.stdout.write('1024\\n');
  process.exit(0);
}
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const text = Buffer.concat(chunks).toString();
  fs.writeFileSync(process.env.FAKE_STDIN, text);
  fs.appendFileSync(process.env.FAKE_DB_LOG, JSON.stringify({ tool: 'mysql-stdin', argv, pwd: process.env.MYSQL_PWD }) + '\\n');
  if (/ERROR_FALSO/.test(text)) { process.stderr.write('ERROR 1064 (42000): sintaxis falsa'); process.exit(1); }
  process.exit(0);
});
`, { mode: 0o755 });

Object.assign(process.env, {
  PORT: '18431', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', DATABASE_FILE: TEST_DB, UPLOADS_DIR: TEST_UPLOADS, CORS_ORIGINS: 'https://ok.example',
  TRACCAR_CONFIG_FILE: TEST_XML, TRACCAR_RESTART_COMMAND: 'true', TRACCAR_RESTART_TIMEOUT: '5',
  BACKUP_DIR: TEST_BACKUPS, TRACCAR_INSTALL_DIR: TEST_CONF_DIR, FAKE_DB_LOG, FAKE_STDIN,
  BACKUP_MYSQLDUMP_BIN: path.join(FAKE_BIN, 'mysqldump'), BACKUP_MYSQL_BIN: path.join(FAKE_BIN, 'mysql'),
  BACKUP_RESTORE_EXIT: 'false',
});
require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const B = 'http://127.0.0.1:18431';
const ADMIN = { cookie: 'JSESSIONID=admin' };
const JUAN = { cookie: 'JSESSIONID=juan' };
const call = async (method, p, { cookie, body } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
// Sube un archivo en partes (como la web).
const upload = async (name, buffer, { cookie = ADMIN.cookie, parts = 2 } = {}) => {
  const id = crypto.randomBytes(12).toString('hex');
  const size = Math.ceil(buffer.length / parts);
  let last;
  for (let index = 0; index < parts; index += 1) {
    const chunk = buffer.subarray(index * size, (index + 1) * size);
    const q = new URLSearchParams({ id, index, total: parts, name });
    const r = await fetch(`${B}/backups/upload?${q}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' }, body: chunk });
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
    last = { status: r.status, body: j };
    if (r.status !== 200) return last;
  }
  return last;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitRestore = async () => {
  let r;
  for (let i = 0; i < 200; i += 1) {
    r = await call('GET', '/backups/restore', ADMIN);
    if (r.body && !['running', 'restarting'].includes(r.body.status)) return r.body;
    await sleep(100);
  }
  return r.body;
};
const sqliteBackup = (marker) => {
  const file = path.join(TEST_CONF_DIR, `copia-${marker}.db`);
  const copy = new Database(file);
  copy.exec('CREATE TABLE marca (texto TEXT)');
  copy.prepare('INSERT INTO marca VALUES (?)').run(marker);
  copy.close();
  return zlib.gzipSync(fs.readFileSync(file));
};
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };

(async () => {
  await sleep(300);
  const DUMP = '-- MySQL dump 10.13  Distrib 8.0\n-- Host: viejo\nDROP TABLE IF EXISTS tc_users;\nCREATE TABLE tc_users (id int);\nINSERT INTO tc_users VALUES (1),(2),(3);\n';
  let traccarName;
  let platformName;

  await test('subir: solo el administrador y solo respaldos de la plataforma', async () => {
    let r = await upload('traccar-20260101-0300.sql.gz', zlib.gzipSync(DUMP), { cookie: JUAN.cookie });
    assert.strictEqual(r.status, 403);
    r = await upload('mis-fotos.zip', Buffer.from('hola'));
    assert.strictEqual(r.status, 400);
    assert.match(r.body.error, /traccar-/);
    r = await upload('platform-api-falso.db.gz', zlib.gzipSync('esto no es sqlite'), { parts: 1 });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.error, /no parece un respaldo de la plataforma/);
    assert.ok(!fs.readdirSync(TEST_BACKUPS).some((n) => n.startsWith('platform-api-')), 'no se guarda el archivo malo');
  });

  await test('subir: llega en partes y aparece en la lista', async () => {
    let r = await upload('traccar-20260101-0300.sql.gz', zlib.gzipSync(DUMP), { parts: 3 });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.done, true);
    traccarName = r.body.name;
    assert.strictEqual(traccarName, 'traccar-20260101-0300.sql.gz', 'conserva el nombre original');
    r = await upload('traccar-20260101-0300.sql.gz', zlib.gzipSync(DUMP));
    assert.strictEqual(r.status, 409, 'el mismo nombre no se repite');
    // Renombrado por el usuario: se guarda con un nombre de respaldo nuevo.
    r = await upload('platform-api-del-servidor-viejo.db.gz', sqliteBackup('respaldo-viejo'));
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    platformName = r.body.name;
    assert.match(platformName, /^platform-api-\d{8}-\d{4}(-\d+)?\.db\.gz$/);
    const list = await call('GET', '/backups', ADMIN);
    assert.ok(list.body.files.some((f) => f.name === traccarName && f.kind === 'traccar'));
    assert.ok(list.body.files.some((f) => f.name === platformName && f.kind === 'platform-api'));
  });

  await test('restaurar: pide escribir RESTAURAR y solo el administrador', async () => {
    let r = await call('POST', '/backups/restore', { ...ADMIN, body: { files: [traccarName] } });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.error, /RESTAURAR/);
    r = await call('POST', '/backups/restore', { ...JUAN, body: { files: [traccarName], confirm: 'RESTAURAR' } });
    assert.strictEqual(r.status, 403);
    r = await call('POST', '/backups/restore', { ...ADMIN, body: { files: ['../../etc/passwd'], confirm: 'RESTAURAR' } });
    assert.strictEqual(r.status, 400);
  });

  await test('restaurar: un respaldo de PostgreSQL no se carga en MySQL', async () => {
    let r = await upload('traccar-20260102-0300.sql.gz', zlib.gzipSync('--\n-- PostgreSQL database dump\n--\nCREATE TABLE tc_users (id int);\n'), { parts: 1 });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call('POST', '/backups/restore', { ...ADMIN, body: { files: [r.body.name], confirm: 'RESTAURAR' } });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.error, /PostgreSQL y tu Traccar usa MySQL/);
  });

  await test('restaurar Traccar y plataforma: copia previa, carga en mysql y base lista para el reinicio', async () => {
    let r = await call('POST', '/backups/restore', { ...ADMIN, body: { files: [traccarName, platformName], confirm: 'restaurar' } });
    assert.strictEqual(r.status, 202, JSON.stringify(r.body));
    assert.strictEqual(r.body.status, 'running');
    r = await call('POST', '/backups/run', ADMIN);
    assert.strictEqual(r.status, 409, 'no se puede respaldar mientras restaura');
    const done = await waitRestore();
    assert.strictEqual(done.status, 'ok', JSON.stringify(done));
    assert.strictEqual(done.safety.length, 2, 'respaldo previo de las dos bases');
    done.safety.forEach((name) => assert.ok(fs.existsSync(path.join(TEST_BACKUPS, name)), name));
    // mysql recibió el volcado, con la clave por entorno (no en la línea de comandos).
    assert.strictEqual(fs.readFileSync(FAKE_STDIN, 'utf8'), DUMP);
    const log = fs.readFileSync(FAKE_DB_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.tool === 'mysql-stdin');
    assert.strictEqual(log.at(-1).pwd, 'clave-secreta');
    assert.ok(!log.at(-1).argv.join(' ').includes('clave-secreta'));
    assert.ok(log.at(-1).argv.includes('traccar'), 'en la base de traccar.xml');
    // La base de la plataforma queda lista para cambiarse al reiniciar.
    const pending = new Database(`${TEST_DB}.restaurar`, { readonly: true });
    assert.strictEqual(pending.prepare('SELECT texto FROM marca').get().texto, 'respaldo-viejo');
    pending.close();
    assert.ok(!fs.readdirSync(TEST_BACKUPS).some((n) => n.startsWith('.restaurar-')), 'sin copias de trabajo');
    const list = await call('GET', '/backups', ADMIN);
    assert.ok(list.body.files.some((f) => f.name === traccarName), 'el respaldo elegido sigue en la lista');
    assert.strictEqual(list.body.restore.status, 'ok');
  });

  await test('restaurar: si mysql falla se informa y no queda nada a medias', async () => {
    let r = await upload('traccar-20260103-0300.sql.gz', zlib.gzipSync('-- MySQL dump\nERROR_FALSO;\n'), { parts: 1 });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    fs.rmSync(`${TEST_DB}.restaurar`, { force: true });
    r = await call('POST', '/backups/restore', { ...ADMIN, body: { files: [r.body.name], confirm: 'RESTAURAR' } });
    assert.strictEqual(r.status, 202);
    const done = await waitRestore();
    assert.strictEqual(done.status, 'error');
    assert.match(done.message, /mysql no pudo cargar el respaldo: ERROR 1064/);
    assert.ok(!fs.existsSync(`${TEST_DB}.restaurar`));
  });

  await test('al arrancar: la base restaurada reemplaza a la actual (y la anterior se guarda)', async () => {
    const file = path.join(TEST_CONF_DIR, 'app-prueba.db');
    fs.writeFileSync(file, 'base actual');
    fs.writeFileSync(`${file}-wal`, 'wal actual');
    fs.writeFileSync(`${file}.restaurar`, 'base del respaldo');
    assert.strictEqual(db.vzApplyPendingRestore(file), 'ok');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'base del respaldo');
    assert.strictEqual(fs.readFileSync(`${file}.antes-de-restaurar`, 'utf8'), 'base actual');
    assert.strictEqual(fs.readFileSync(`${file}.antes-de-restaurar-wal`, 'utf8'), 'wal actual');
    assert.ok(!fs.existsSync(`${file}-wal`) && !fs.existsSync(`${file}.restaurar`));
    assert.strictEqual(db.vzApplyPendingRestore(file), null, 'sin nada pendiente no hace nada');
  });

  await test('restaurar: el aviso se puede cerrar', async () => {
    let r = await call('DELETE', '/backups/restore', ADMIN);
    assert.strictEqual(r.status, 200);
    r = await call('GET', '/backups/restore', ADMIN);
    assert.strictEqual(r.body, null);
  });

  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas de restaurar OK`);
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`, `${TEST_DB}.restaurar`, TEST_UPLOADS, TEST_CONF_DIR]) fs.rmSync(f, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
