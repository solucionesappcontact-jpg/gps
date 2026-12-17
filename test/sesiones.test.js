const assert = require('assert');
// Pruebas de sesiones: usuario deshabilitado/vencido, cambio de contraseña
// (cierra las otras sesiones), renovación de la cookie y ajustes de traccar.xml.
// Uso: node test/sesiones.test.js  (Traccar falso propio en el 18221)
const os = require('os');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const API = path.join(__dirname, '..', 'src');
const STAMP = Date.now();
const TEST_DB = path.join(os.tmpdir(), `platform-api-sesiones-${STAMP}.db`);
const TEST_CONF_DIR = path.join(os.tmpdir(), `platform-api-sesiones-conf-${STAMP}`);
fs.mkdirSync(TEST_CONF_DIR, { recursive: true });
const TEST_XML = path.join(TEST_CONF_DIR, 'traccar.xml');
fs.writeFileSync(TEST_XML, "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n    <entry key='gt06.port'>5023</entry>\n</properties>\n");
Object.assign(process.env, {
  PORT: '18220', TRACCAR_URL: 'http://127.0.0.1:18221', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: TEST_DB,
  UPLOADS_DIR: path.join(os.tmpdir(), `platform-api-sesiones-up-${STAMP}`),
  TRACCAR_CONFIG_FILE: TEST_XML, TRACCAR_RESTART_COMMAND: 'true', TRACCAR_RESTART_TIMEOUT: '5',
  BACKUP_DIR: path.join(TEST_CONF_DIR, 'b'), TRACCAR_INSTALL_DIR: TEST_CONF_DIR,
});

// ---------- Traccar falso ----------
const past = new Date(Date.now() - 86400000).toISOString();
const users = {
  1: { id: 1, name: 'Admin', administrator: true, attributes: {} },
  5: { id: 5, name: 'Juan', administrator: false, attributes: {} },
  7: { id: 7, name: 'Gerente', administrator: false, userLimit: 5, attributes: {} },
  8: { id: 8, name: 'Chofer', administrator: false, attributes: {}, email: 'chofer@x.com' },
  9: { id: 9, name: 'Bloqueado', administrator: false, disabled: true, attributes: {} },
  10: { id: 10, name: 'Vencido', administrator: false, expirationTime: past, attributes: {} },
};
const managed = { 7: [8] };
const sessions = { admin: 1, juan: 5, gerente: 7, chofer: 8, bloqueado: 9, vencido: 10 };
const revoked = [];
const puts = [];
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
    const u = new URL(req.url, 'http://x'); const p = u.pathname;
    const cookie = /JSESSIONID=(\w+)/.exec(req.headers.cookie || '')?.[1];
    const bearer = (req.headers.authorization || '').replace('Bearer ', '');
    let uid = cookie ? sessions[cookie] : null;
    if (bearer === 'svc') uid = 1;
    if (bearer === 'reset-ok' && !revoked.includes('reset-ok')) uid = 8;
    if (p === '/api/server') return send(res, 200, { id: 1 });
    if (p === '/api/session' && u.searchParams.get('token')) {
      const t = u.searchParams.get('token');
      return t === 'reset-ok' && !revoked.includes(t) ? send(res, 200, users[8]) : send(res, 401, '', 'text/plain');
    }
    // Como Traccar: GET /api/session devuelve el usuario aunque esté deshabilitado.
    if (p === '/api/session') return uid && cookie ? send(res, 200, users[uid]) : send(res, 404, '', 'text/plain');
    if (!uid || users[uid].disabled) return send(res, 401, 'HTTP 401 Unauthorized', 'text/plain');
    if (p === '/api/session/token/revoke') { revoked.push(new URLSearchParams(body).get('token')); res.writeHead(204); return res.end(); }
    if (p === '/api/users' && req.method === 'GET') {
      if (users[uid].administrator) return send(res, 200, Object.values(users));
      return send(res, 200, (managed[uid] || []).map((id) => users[id]));
    }
    let m;
    if ((m = p.match(/^\/api\/users\/(\d+)$/)) && req.method === 'GET') return send(res, 200, users[m[1]]);
    if ((m = p.match(/^\/api\/users\/(\d+)$/)) && req.method === 'PUT') { puts.push(JSON.parse(body)); return send(res, 200, users[m[1]]); }
    send(res, 404, 'nf', 'text/plain');
  });
}).listen(18221);

require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const B = 'http://127.0.0.1:18220';
const call = async (method, p, { cookie, body, headers = {} } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j, cookie: r.headers.get('set-cookie') };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const C = (name) => `JSESSIONID=${name}`;

(async () => {
  await sleep(300);

  await test('migración 14: tabla user_session_epochs', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
    const cols = db.prepare('PRAGMA table_info(user_session_epochs)').all().map((c) => c.name);
    assert.deepStrictEqual(cols.slice(0, 3), ['user_id', 'password_changed_at', 'changed_by']);
  });

  await test('check: sin cookie -> sesión terminada', async () => {
    const r = await call('GET', '/auth/check');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, false);
    assert.strictEqual(r.body.reason, 'session');
  });

  await test('check: cookie inválida -> sesión terminada y se borra la cookie', async () => {
    const r = await call('GET', '/auth/check', { cookie: C('nadie') });
    assert.strictEqual(r.body.reason, 'session');
    assert.ok(/JSESSIONID=;.*Max-Age=0/.test(r.cookie), r.cookie);
  });

  await test('check: sesión válida -> ok, sin renovar cookie si Traccar no tiene vencimiento', async () => {
    const r = await call('GET', '/auth/check', { cookie: C('juan') });
    assert.strictEqual(r.body.ok, true);
    assert.strictEqual(r.body.userId, 5);
    assert.ok(r.body.now > 0);
    assert.strictEqual(r.cookie, null);
  });

  await test('check: usuario deshabilitado -> reason disabled, datos mínimos y cookie borrada', async () => {
    const r = await call('GET', '/auth/check', { cookie: C('bloqueado') });
    assert.strictEqual(r.body.ok, false);
    assert.strictEqual(r.body.reason, 'disabled');
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['now', 'ok', 'reason', 'userId']);
    assert.ok(/Max-Age=0/.test(r.cookie));
  });

  await test('check: cuenta vencida -> reason expired', async () => {
    const r = await call('GET', '/auth/check', { cookie: C('vencido') });
    assert.strictEqual(r.body.reason, 'expired');
  });

  await test('ajustes de sesión: solo administrador', async () => {
    assert.strictEqual((await call('GET', '/sessions/settings')).status, 401);
    assert.strictEqual((await call('GET', '/sessions/settings', { cookie: C('gerente') })).status, 403);
    assert.strictEqual((await call('PUT', '/sessions/settings', { cookie: C('juan'), body: { days: 30 } })).status, 403);
    const r = await call('GET', '/sessions/settings', { cookie: C('admin') });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.days, 0);
    assert.strictEqual(r.body.persistSession, false);
    assert.deepStrictEqual(r.body.defaults, { days: 30, persistSession: true });
  });

  await test('ajustes de sesión: valida los días', async () => {
    assert.strictEqual((await call('PUT', '/sessions/settings', { cookie: C('admin'), body: { days: 0 } })).status, 400);
    assert.strictEqual((await call('PUT', '/sessions/settings', { cookie: C('admin'), body: { days: 400 } })).status, 400);
    assert.strictEqual((await call('PUT', '/sessions/settings', { cookie: C('admin'), body: { days: 2.5 } })).status, 400);
  });

  await test('ajustes de sesión: escribe traccar.xml y pide reiniciar', async () => {
    const r = await call('PUT', '/sessions/settings', { cookie: C('admin'), body: { days: 30, persistSession: true } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const text = fs.readFileSync(TEST_XML, 'utf8');
    assert.ok(text.includes("<entry key='web.sessionTimeout'>2592000</entry>"), text);
    assert.ok(text.includes("<entry key='web.persistSession'>true</entry>"), text);
    assert.ok(text.includes("<entry key='gt06.port'>5023</entry>"));
    assert.strictEqual(r.body.restart.pending, true);
    assert.strictEqual(r.body.sessions.days, 30);
    assert.strictEqual(r.body.sessions.persistSession, true);
  });

  await test('ajustes de sesión: apagar "conservar al reiniciar" quita la clave', async () => {
    const r = await call('PUT', '/sessions/settings', { cookie: C('admin'), body: { days: 45, persistSession: false } });
    assert.strictEqual(r.status, 200);
    const text = fs.readFileSync(TEST_XML, 'utf8');
    assert.ok(text.includes("<entry key='web.sessionTimeout'>3888000</entry>"));
    assert.ok(!text.includes('web.persistSession'));
    await call('PUT', '/sessions/settings', { cookie: C('admin'), body: { days: 30, persistSession: true } });
  });

  await test('check: con vencimiento configurado se renueva la cookie (30 días desde ahora)', async () => {
    const r = await call('GET', '/auth/check', { cookie: C('juan'), headers: { 'X-Forwarded-Proto': 'https' } });
    assert.strictEqual(r.body.ok, true);
    assert.ok(/^JSESSIONID=juan; Path=\/; Max-Age=2592000; Expires=.+; HttpOnly; Secure$/.test(r.cookie), r.cookie);
  });

  await test('password-changed: sin sesión 401', async () => {
    assert.strictEqual((await call('POST', '/auth/password-changed', { body: { userId: 5 } })).status, 401);
  });

  await test('password-changed: el propio usuario puede', async () => {
    const r = await call('POST', '/auth/password-changed', { cookie: C('juan'), body: { userId: 5 } });
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.at > 0);
  });

  await test('password-changed: el administrador puede con cualquiera', async () => {
    assert.strictEqual((await call('POST', '/auth/password-changed', { cookie: C('admin'), body: { userId: 7 } })).status, 200);
  });

  await test('password-changed: el gerente puede con SUS usuarios, no con otros', async () => {
    assert.strictEqual((await call('POST', '/auth/password-changed', { cookie: C('gerente'), body: { userId: 8 } })).status, 200);
    assert.strictEqual((await call('POST', '/auth/password-changed', { cookie: C('gerente'), body: { userId: 5 } })).status, 403);
  });

  await test('password-changed: un usuario normal no puede con otro', async () => {
    assert.strictEqual((await call('POST', '/auth/password-changed', { cookie: C('juan'), body: { userId: 8 } })).status, 403);
    assert.strictEqual((await call('POST', '/auth/password-changed', { cookie: C('juan'), body: { userId: 'x' } })).status, 400);
  });

  await test('check: sesión iniciada ANTES del cambio de contraseña -> reason password', async () => {
    const epoch = db.prepare('SELECT password_changed_at AS at FROM user_session_epochs WHERE user_id = 8').get().at;
    const before = await call('GET', `/auth/check?since=${epoch - 5000}`, { cookie: C('chofer') });
    assert.strictEqual(before.body.ok, false);
    assert.strictEqual(before.body.reason, 'password');
    const after = await call('GET', `/auth/check?since=${epoch + 1}`, { cookie: C('chofer') });
    assert.strictEqual(after.body.ok, true);
    // Sin "since" (sesión recién iniciada) no se cierra.
    assert.strictEqual((await call('GET', '/auth/check', { cookie: C('chofer') })).body.ok, true);
  });

  await test('password-reset-done: token válido cierra sesiones y anula el token', async () => {
    db.prepare('DELETE FROM user_session_epochs WHERE user_id = 8').run();
    const r = await call('POST', '/auth/password-reset-done', { body: { token: 'reset-ok' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(db.prepare('SELECT 1 FROM user_session_epochs WHERE user_id = 8').get());
    assert.ok(revoked.includes('reset-ok'));
    assert.strictEqual((await call('POST', '/auth/password-reset-done', { body: { token: 'reset-ok' } })).status, 400);
    assert.strictEqual((await call('POST', '/auth/password-reset-done', { body: {} })).status, 400);
  });

  await test('recuperar contraseña (enlace de la plataforma) también cierra sesiones', async () => {
    db.prepare('DELETE FROM user_session_epochs WHERE user_id = 5').run();
    const token = 'tok-plataforma';
    db.prepare('INSERT INTO password_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(crypto.createHash('sha256').update(token).digest('hex'), 5, Date.now() + 3600_000);
    const r = await call('POST', '/password/reset', { body: { token, password: 'nueva123' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(puts.at(-1).password, 'nueva123');
    assert.ok(db.prepare('SELECT 1 FROM user_session_epochs WHERE user_id = 5').get());
  });

  await test('check: límite de consultas por sesión', async () => {
    let last;
    for (let i = 0; i < 45; i += 1) last = await call('GET', '/auth/check', { cookie: C('admin') });
    assert.strictEqual(last.status, 429);
  });

  const failed = results.filter((r) => r[0] !== 'OK');
  results.forEach((r) => console.log(r[0], r[1], r[2] || ''));
  console.log(`\n${results.length - failed.length}/${results.length} pruebas OK`);
  process.exit(failed.length ? 1 : 0);
})();
