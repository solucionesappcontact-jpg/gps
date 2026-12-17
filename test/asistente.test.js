const assert = require('assert');
// Pruebas del asistente virtual del chat: ajustes, contacto, menú con
// botones, bloqueo, GPS, reportes, compartir, soporte y pasar a una persona.
// Traccar es FALSO; la IA está apagada (modo botones).
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const TMP = path.join(os.tmpdir(), `platform-api-asistente-${Date.now()}`);
fs.mkdirSync(TMP, { recursive: true });
Object.assign(process.env, {
  PORT: '18380', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: path.join(TMP, 'api.db'), UPLOADS_DIR: path.join(TMP, 'up'),
  TRACCAR_CONFIG_FILE: path.join(TMP, 'traccar.xml'), BACKUP_DIR: path.join(TMP, 'b'), TRACCAR_INSTALL_DIR: TMP,
  VIDEO_ENABLED: 'false', VIDEO_EVENTS_DIR: path.join(TMP, 'ev'), VIDEO_RECORD_DIR: path.join(TMP, 'rec'),
});
delete process.env.ANTHROPIC_API_KEY;
const fake = require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const B = 'http://127.0.0.1:18380';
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
const CLIENTE = { cookie: 'JSESSIONID=cliente8' };
const ids = (r) => (r.body.replies || []).flatMap((m) => (m.meta?.options || []).map((o) => o.id));
const lastReply = (r) => r.body.replies[r.body.replies.length - 1];

(async () => {
  await sleep(400);
  fake.access[8] = [10];

  await test('asistente: migraciones al día (23)', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
  });

  await test('asistente: ajustes de fábrica y guardado (solo admin)', async () => {
    let r = await call('GET', '/assistant/settings', ADMIN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.enabled, true);
    assert.strictEqual(r.body.name, 'Asistente');
    assert.ok(r.body.articles.length >= 5);
    assert.strictEqual(r.body.ai.enabled, false);
    assert.strictEqual(r.body.ai.hasKey, false);
    assert.ok(r.body.models.some((m) => m.id === 'claude-haiku-5-5'));
    assert.strictEqual((await call('GET', '/assistant/settings', JUAN)).status, 403);
    r = await call('PUT', '/assistant/settings', { ...ADMIN, body: { name: 'Vela', ai: { enabled: true } } });
    assert.strictEqual(r.status, 400, 'IA sin clave');
    r = await call('PUT', '/assistant/settings', { ...ADMIN, body: { name: 'Vela', welcome: 'Hola {user}, soy {name}.', options: { door: false }, staleMinutes: 20, ai: { enabled: true, apiKey: 'sk-ant-prueba-1234', model: 'claude-haiku-5-5', monthlyCap: 5 } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.name, 'Vela');
    assert.strictEqual(r.body.ai.apiKeyMasked, '••••1234');
    assert.strictEqual(r.body.ai.apiKey, undefined);
    // Para el resto de pruebas: IA apagada (sin red), nombre Asistente.
    r = await call('PUT', '/assistant/settings', { ...ADMIN, body: { name: 'Asistente', welcome: '¡Hola, {user}! Soy {name}. ¿Qué deseas hacer hoy?', staleMinutes: 20, ai: { enabled: false, clearKey: true } } });
    assert.strictEqual(r.body.ai.hasKey, false);
  });

  await test('asistente: {platform} es el nombre de la marca', async () => {
    let r = await call('PUT', '/branding', { ...ADMIN, body: { appName: 'Rastreo Prueba' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call('GET', '/assistant/settings', ADMIN);
    assert.strictEqual(r.body.platform, 'Rastreo Prueba');
  });

  await test('asistente: el usuario normal solo ve al bot; el gerente y el admin ven a su gente', async () => {
    let r = await call('GET', '/messages/contacts', JUAN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.map((c) => c.id), [0], JSON.stringify(r.body));
    assert.strictEqual(r.body[0].role, 'bot');
    r = await call('GET', '/messages/contacts', GERENTE);
    assert.strictEqual(r.body[0].id, 0);
    assert.ok(r.body.some((c) => c.id === 8), 'el gerente ve a su chofer');
    r = await call('GET', '/messages/contacts', ADMIN);
    assert.strictEqual(r.body[0].id, 0);
    assert.ok(r.body.some((c) => c.id === 5));
  });

  await test('asistente: al abrir el chat saluda con el menú', async () => {
    const r = await call('GET', '/messages/thread/0', JUAN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.contact.role, 'bot');
    assert.strictEqual(r.body.messages.length, 1);
    assert.match(r.body.messages[0].body, /Hola, Juan! Soy Asistente/);
    const options = r.body.messages[0].meta.options.map((o) => o.id);
    assert.ok(options.includes('lock') && options.includes('support') && options.includes('human'));
    assert.ok(!options.includes('door'), 'sin comando de puertas no aparece');
  });

  await test('asistente: bloquear con un solo vehículo pide confirmación y envía engineStop', async () => {
    let r = await call('POST', '/messages/thread/0', { ...JUAN, body: { option: 'lock' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.ok(r.body.typingMs > 0);
    assert.match(lastReply(r).body, /bloquear el motor de Hilux/);
    assert.strictEqual(lastReply(r).meta.card.type, 'vehicle');
    assert.ok(ids(r).includes('confirm'));
    const before = fake.commands.length;
    r = await call('POST', '/messages/thread/0', { ...JUAN, body: { option: 'confirm' } });
    assert.strictEqual(fake.commands.length, before + 1);
    assert.deepStrictEqual(fake.commands.at(-1), { deviceId: 10, type: 'engineStop', attributes: {}, textChannel: false });
    assert.match(lastReply(r).body, /bloqueo/);
    const log = db.prepare("SELECT * FROM command_log WHERE source = 'assistant' ORDER BY id DESC LIMIT 1").get();
    assert.strictEqual(log.type, 'engineStop');
  });

  await test('asistente: con límite de comandos no bloquea', async () => {
    // Sesión nueva para que el API vuelva a leer al usuario (la sesión se recuerda un rato).
    fake.users[5].limitCommands = true;
    fake.sessions['JSESSIONID=juan-limitado'] = 5;
    const LIM = { cookie: 'JSESSIONID=juan-limitado' };
    await call('POST', '/messages/thread/0', { ...LIM, body: { option: 'unlock' } });
    const before = fake.commands.length;
    const r = await call('POST', '/messages/thread/0', { ...LIM, body: { option: 'confirm' } });
    assert.strictEqual(fake.commands.length, before);
    assert.match(lastReply(r).body, /Límite de comandos/);
    fake.users[5].limitCommands = false;
  });

  await test('asistente: «no reporta» pide la posición por datos y por SMS', async () => {
    fake.devices[10].phone = '+593999999999';
    const before = fake.commands.length;
    const r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'la hilux no reporta desde ayer' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.match(lastReply(r).body, /sin reportar/);
    const sent = fake.commands.slice(before);
    assert.ok(sent.some((c) => c.type === 'positionSingle' && !c.textChannel), 'GPRS');
    assert.ok(sent.some((c) => c.type === 'positionSingle' && c.textChannel), 'SMS');
    assert.ok(ids(r).includes('support:no-reporta'));
  });

  // Descarga el archivo del botón del chat (sin sesión: el enlace es secreto).
  const download = async (card) => {
    const r = await fetch(`${B}/${card.path}`);
    return { status: r.status, type: r.headers.get('content-type'), disposition: r.headers.get('content-disposition') || '', bytes: Buffer.from(await r.arrayBuffer()) };
  };
  const { serverTimeZone } = require(`${API}/utils/serverTime`);
  const bot = require(`${API}/modules/assistant/bot`);

  await test('asistente: reporte por botones arma el PDF y se descarga directo', async () => {
    let r = await call('POST', '/messages/thread/0', { ...JUAN, body: { option: 'reports' } });
    assert.ok(ids(r).includes('report:trips') && ids(r).includes('report:geofences'), JSON.stringify(ids(r)));
    assert.ok(!ids(r).includes('report:chart'), 'la gráfica no se puede armar en PDF');
    r = await call('POST', '/messages/thread/0', { ...JUAN, body: { option: 'report:trips' } });
    assert.ok(ids(r).includes('period:today') && ids(r).includes('period:lastMonth'), JSON.stringify(ids(r)));
    r = await call('POST', '/messages/thread/0', { ...JUAN, body: { option: 'period:today' } });
    const card = lastReply(r).meta.card;
    assert.strictEqual(card.type, 'file', JSON.stringify(lastReply(r)));
    assert.strictEqual(card.format, 'pdf');
    assert.match(card.path, /^assistant\/files\/[a-f0-9]{32}$/);
    assert.match(card.title, /Viajes · Hilux <ABC-123> · Hoy/);
    assert.strictEqual(card.rows, 1);
    assert.ok(ids(r).includes('format:excel'), 'ofrece Excel');
    const file = await download(card);
    assert.strictEqual(file.status, 200);
    assert.strictEqual(file.bytes.subarray(0, 5).toString(), '%PDF-');
    assert.match(file.disposition, /attachment; filename="viajes-hilux-abc-123-hoy\.pdf"/);
    const call0 = fake.reportCalls.at(-1);
    assert.strictEqual(call0.kind, 'trips');
    assert.deepStrictEqual(call0.ids, [10]);
  });

  await test('asistente: «Descargarlo en Excel» arma el mismo reporte en Excel', async () => {
    const r = await call('POST', '/messages/thread/0', { ...JUAN, body: { option: 'format:excel' } });
    const card = lastReply(r).meta.card;
    assert.strictEqual(card.type, 'file', JSON.stringify(lastReply(r)));
    assert.strictEqual(card.format, 'excel');
    assert.ok(ids(r).includes('format:pdf'));
    const file = await download(card);
    assert.strictEqual(file.status, 200);
    assert.strictEqual(file.bytes.subarray(0, 2).toString(), 'PK', 'un .xlsx es un zip');
    assert.match(file.disposition, /\.xlsx"/);
  });

  await test('asistente: escrito sin IA («paradas de la hilux de ayer en excel») sale directo', async () => {
    const r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'necesito el reporte de paradas de la hilux de ayer en excel' } });
    const card = lastReply(r).meta.card;
    assert.strictEqual(card?.type, 'file', JSON.stringify(r.body.replies));
    assert.strictEqual(card.format, 'excel');
    assert.match(card.title, /Paradas · .* · Ayer/);
    const c = fake.reportCalls.at(-1);
    assert.strictEqual(c.kind, 'stops');
    assert.ok(new Date(c.to) - new Date(c.from) <= 86_400_000 + 3_600_000, 'un solo día');
  });

  await test('asistente: pide lo que falta y entiende la respuesta escrita', async () => {
    let r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'quiero un informe de alarmas' } });
    assert.ok(ids(r).includes('period:yesterday'), JSON.stringify(r.body.replies));
    r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'de los últimos 3 días' } });
    const card = lastReply(r).meta.card;
    assert.strictEqual(card?.type, 'file', JSON.stringify(r.body.replies));
    assert.match(card.title, /^Eventos · /);
    const c = fake.reportCalls.at(-1);
    assert.strictEqual(c.kind, 'events');
    const days = (new Date(c.to) - new Date(c.from)) / 86_400_000;
    assert.ok(days > 2 && days <= 3.05, String(days));
  });

  await test('asistente: sin datos lo dice y ofrece otro período (no arma un archivo vacío)', async () => {
    const saved = fake.reports.trips;
    fake.reports.trips = [];
    try {
      const r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'reporte de viajes de la semana pasada' } });
      assert.match(lastReply(r).body, /No hay datos de \*\*Viajes\*\*/);
      assert.ok(!lastReply(r).meta.card, 'sin archivo');
      assert.ok(ids(r).includes('period:thisMonth'));
    } finally {
      fake.reports.trips = saved;
    }
  });

  await test('asistente: períodos (semana desde el lunes, mes desde el 1) y fechas exactas', () => {
    const tz = serverTimeZone();
    const wd = (d) => new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(d);
    const dayOf = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, day: '2-digit' }).format(d);
    const now = new Date('2026-10-15T18:00:00Z');
    const week = bot.periodRange('thisWeek', now);
    assert.strictEqual(wd(week.from), 'Mon');
    const last = bot.periodRange('lastWeek', now);
    assert.strictEqual(wd(last.from), 'Mon');
    assert.strictEqual(last.to.getTime(), week.from.getTime());
    assert.strictEqual(dayOf(bot.periodRange('thisMonth', now).from), '01');
    const prev = bot.periodRange('lastMonth', now);
    assert.strictEqual(dayOf(prev.from), '01');
    assert.ok(prev.to - prev.from >= 28 * 86_400_000);
    assert.ok(bot.customRange('2026-09-01', '2026-10-14', now).error, 'más de 31 días');
    assert.ok(bot.customRange('2026-12-01', '2026-12-02', now).error, 'en el futuro');
    const ok = bot.customRange('2026-10-10', '2026-10-03', now);
    assert.ok(!ok.error && (ok.to - ok.from) / 86_400_000 === 8, 'ordena las fechas e incluye el último día');
    const parsed = bot.parseReport('dame el resumen de todos los vehículos de este mes en PDF', []);
    assert.deepStrictEqual(parsed, { report: 'summary', period: 'thisMonth', format: 'pdf', devices: 'all' });
  });

  await test('asistente: enlace de descarga inválido o vencido → 404', async () => {
    assert.strictEqual((await fetch(`${B}/assistant/files/${'0'.repeat(32)}`)).status, 404);
    assert.strictEqual((await fetch(`${B}/assistant/files/..%2F..%2Fapi.db`)).status, 404);
  });

  await test('asistente: sin el módulo Reportes no arma reportes', async () => {
    fake.users[5].disableReports = true;
    fake.sessions['JSESSIONID=juan-sin-reportes'] = 5;
    try {
      const r = await call('POST', '/messages/thread/0', { cookie: 'JSESSIONID=juan-sin-reportes', body: { option: 'report:trips' } });
      assert.match(lastReply(r).body, /no tiene habilitado el módulo \*\*Reportes\*\*/);
      assert.ok(!lastReply(r).meta.card);
    } finally {
      delete fake.users[5].disableReports;
    }
  });

  await test('asistente: compartir ubicación crea el enlace de Traccar', async () => {
    let r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'quiero compartir la ubicacion' } });
    assert.ok(ids(r).includes('share:24'), JSON.stringify(ids(r)));
    r = await call('POST', '/messages/thread/0', { ...JUAN, body: { option: 'share:24' } });
    const card = lastReply(r).meta.card;
    assert.strictEqual(card.type, 'share');
    assert.strictEqual(card.token, 'tok123');
    assert.strictEqual(fake.shares.at(-1).deviceId, '10');
  });

  await test('asistente: soporte por lista y por palabras clave', async () => {
    let r = await call('POST', '/messages/thread/0', { ...JUAN, body: { option: 'support' } });
    assert.ok(ids(r).includes('support:no-reporta'));
    r = await call('POST', '/messages/thread/0', { ...JUAN, body: { option: 'support:no-reporta' } });
    assert.match(lastReply(r).body, /batería/);
    assert.ok(ids(r).includes('support-ok'));
    r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'no me llegan las alertas al telegram' } });
    assert.match(lastReply(r).body, /Alertas/);
    r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'las alarmas de ayer' } });
    assert.strictEqual(lastReply(r).meta.card?.type, 'file', 'con período sí es un reporte');
  });

  await test('asistente: hablar con una persona conecta a Juan con el admin y al chofer con su gerente', async () => {
    let r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'quiero hablar con una persona' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const card = lastReply(r).meta.card;
    assert.strictEqual(card.type, 'contact');
    assert.strictEqual(card.userId, 1);
    // El admin recibe el aviso en su chat con Juan.
    r = await call('GET', '/messages/thread/5', ADMIN);
    assert.ok(r.body.messages.some((m) => /pidió hablar con una persona/.test(m.body) && /quiero hablar/.test(m.body)), JSON.stringify(r.body.messages));
    // Ahora Juan ve al admin en sus contactos.
    r = await call('GET', '/messages/contacts', JUAN);
    assert.ok(r.body.some((c) => c.id === 1));
    // Chofer del gerente → su gerente.
    await call('GET', '/messages/thread/0', CLIENTE);
    r = await call('POST', '/messages/thread/0', { ...CLIENTE, body: { option: 'human' } });
    assert.strictEqual(lastReply(r).meta.card.userId, 7, JSON.stringify(lastReply(r)));
  });

  await test('asistente: el operador ve al bot y a sus subcuentas; el usuario final solo al bot', async () => {
    fake.users[9] = { id: 9, name: 'Operadora Lía', administrator: false, userLimit: 3, attributes: { 'velozatech.role': 'usuario' } };
    fake.users[10] = { id: 10, name: 'Cliente de Lía', administrator: false, userLimit: 0, attributes: { 'velozatech.role': 'cliente' } };
    fake.managed[9] = [10];
    fake.sessions['JSESSIONID=lia'] = 9;
    fake.sessions['JSESSIONID=cli10'] = 10;
    require(`${API}/modules/messages/service`).resetDirectory();
    const LIA = { cookie: 'JSESSIONID=lia' };
    const CLI = { cookie: 'JSESSIONID=cli10' };
    let r = await call('GET', '/messages/contacts', LIA);
    assert.deepStrictEqual(r.body.map((c) => c.id).sort(), [0, 10], JSON.stringify(r.body));
    assert.strictEqual(r.body.find((c) => c.id === 10).role, 'client');
    r = await call('GET', '/messages/contacts', CLI);
    assert.deepStrictEqual(r.body.map((c) => c.id), [0], 'el usuario final no ve ni al admin ni a su operador');
    r = await call('POST', '/messages/thread/1', { ...LIA, body: { body: 'hola admin' } });
    assert.strictEqual(r.status, 403, 'el operador no escribe directo al admin');
    r = await call('POST', '/messages/thread/10', { ...LIA, body: { body: 'hola' } });
    assert.strictEqual(r.status, 201, 'pero sí a su subcuenta');
    r = await call('GET', '/messages/contacts', CLI);
    assert.ok(r.body.some((c) => c.id === 9), 'y desde entonces el usuario final ve a quien le escribió');
    r = await call('GET', '/messages/contacts', ADMIN);
    assert.ok([9, 10].every((id) => r.body.some((c) => c.id === id)), 'el admin ve a los dos');
  });

  await test('asistente: la persona derivada se oculta tras 7 días sin mensajes', async () => {
    let r = await call('GET', '/messages/contacts', JUAN);
    assert.ok(r.body.some((c) => c.id === 1), 'el admin sigue visible tras la derivación');
    db.prepare("UPDATE messages SET created_at = datetime('now', '-8 days') WHERE (from_user = 5 AND to_user = 1) OR (from_user = 1 AND to_user = 5)").run();
    r = await call('GET', '/messages/contacts', JUAN);
    assert.ok(!r.body.some((c) => c.id === 1), 'pasados 7 días vuelve a ver solo al asistente');
    r = await call('POST', '/messages/thread/1', { ...JUAN, body: { body: 'sigues ahí?' } });
    assert.strictEqual(r.status, 403, 'y ya no le escribe directo');
    r = await call('POST', '/messages/thread/5', { ...ADMIN, body: { body: 'Hola Juan, ¿cómo vas?' } });
    assert.strictEqual(r.status, 201);
    r = await call('GET', '/messages/contacts', JUAN);
    assert.ok(r.body.some((c) => c.id === 1), 'si el admin le escribe, vuelve a aparecer');
  });

  await test('asistente: texto que no se entiende vuelve al menú; «hola» saluda', async () => {
    let r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'xyzzy' } });
    assert.match(lastReply(r).body, /No te entendí/);
    r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'hola' } });
    assert.match(lastReply(r).body, /Hola, Juan/);
  });

  await test('asistente: con IA, «Excel de viajes de esta semana» y fechas exactas salen directo', async () => {
    // IA falsa: responde con la herramienta choose_action según lo que se le pida.
    const http = require('http');
    const seen = [];
    let answer = null;
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        seen.push(JSON.parse(raw));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 20 }, content: [{ type: 'tool_use', id: 'tu_1', name: 'choose_action', input: answer }] }));
      });
    }).listen(18399);
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:18399';
    try {
      // Clave nueva → cliente nuevo que usa la IA falsa.
      let r = await call('PUT', '/assistant/settings', { ...ADMIN, body: { ai: { enabled: true, apiKey: 'sk-ant-falsa-9999', monthlyCap: 0 } } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      answer = { action: 'reports', deviceId: 10, allDevices: false, report: 'trips', period: 'thisWeek', dateFrom: null, dateTo: null, format: 'excel', reply: 'Claro, te armo los viajes de esta semana en Excel.' };
      r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'mándame en excel los viajes de la hilux de esta semana' } });
      const card = lastReply(r).meta.card;
      assert.strictEqual(card?.type, 'file', JSON.stringify(r.body.replies));
      assert.strictEqual(card.format, 'excel');
      assert.match(card.title, /Viajes · .* · Esta semana/);
      assert.match(r.body.replies[0].body, /Claro, te armo/);
      const sent = seen.at(-1);
      assert.ok(sent.tools[0].input_schema.required.includes('dateFrom'), 'la IA recibe los campos nuevos');
      assert.ok(sent.tools[0].input_schema.properties.period.enum.includes('thisWeek'), 'mismos períodos que el bot');
      assert.match(sent.system, /Hoy es \d{4}-\d{2}-\d{2}/);
      answer = { action: 'reports', deviceId: null, allDevices: true, report: 'summary', period: null, dateFrom: '2026-10-01', dateTo: '2026-10-05', format: null, reply: '' };
      r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'resumen de toda la flota del 1 al 5 de octubre' } });
      const card2 = lastReply(r).meta.card;
      assert.strictEqual(card2?.type, 'file', JSON.stringify(r.body.replies));
      assert.strictEqual(card2.format, 'pdf');
      const c = fake.reportCalls.at(-1);
      assert.strictEqual(c.kind, 'summary');
      assert.strictEqual((new Date(c.to) - new Date(c.from)) / 86_400_000, 5);
      // «ahora en Excel»: el mismo reporte de recién, en Excel.
      answer = { action: 'reports', deviceId: null, allDevices: false, report: null, period: null, dateFrom: null, dateTo: null, format: 'excel', reply: '' };
      r = await call('POST', '/messages/thread/0', { ...JUAN, body: { body: 'ahora pásamelo en excel' } });
      const card3 = lastReply(r).meta.card;
      assert.strictEqual(card3?.format, 'excel', JSON.stringify(r.body.replies));
      assert.strictEqual(card3.title, card2.title);
    } finally {
      await call('PUT', '/assistant/settings', { ...ADMIN, body: { ai: { enabled: false } } });
      delete process.env.ANTHROPIC_BASE_URL;
      server.close();
    }
  });

  await test('asistente: con el módulo apagado no existe el bot', async () => {
    fake.users[5].attributes['ui.disableAssistant'] = true;
    fake.sessions['JSESSIONID=juan-sin-bot'] = 5;
    const SIN = { cookie: 'JSESSIONID=juan-sin-bot' };
    let r = await call('GET', '/messages/contacts', SIN);
    assert.ok(!r.body.some((c) => c.id === 0), JSON.stringify(r.body));
    assert.ok(r.body.some((c) => c.id === 1), 'sin bot vuelve a ver a los administradores');
    r = await call('GET', '/messages/thread/0', SIN);
    assert.strictEqual(r.status, 403);
    delete fake.users[5].attributes['ui.disableAssistant'];
  });

  const failed = results.filter((r) => r[0] !== 'OK');
  results.forEach((r) => console.log(r.join(' | ')));
  console.log(failed.length ? `${failed.length} FALLARON` : `${results.length}/${results.length} pruebas del asistente OK`);
  process.exit(failed.length ? 1 : 0);
})();
