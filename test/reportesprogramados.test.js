const assert = require('assert');
// Pruebas de Reportes programados: permisos, retención del historial,
// crear/editar/pausar, generar ahora (PDF y Excel), aviso con botón, correo
// con adjunto, descarga por enlace y programador. Traccar es FALSO.
const os = require('os');
const path = require('path');
const fs = require('fs');
const API = path.join(__dirname, '..', 'src');
const TMP = path.join(os.tmpdir(), `platform-api-reportes-${Date.now()}`);
fs.mkdirSync(TMP, { recursive: true });
fs.writeFileSync(path.join(TMP, 'traccar.xml'), "<?xml version='1.0' encoding='UTF-8'?>\n<!DOCTYPE properties SYSTEM 'http://java.sun.com/dtd/properties.dtd'>\n<properties>\n    <entry key='notificator.types'>web,mail</entry>\n    <entry key='mail.smtp.host'>127.0.0.1</entry>\n    <entry key='mail.smtp.port'>2525</entry>\n    <entry key='mail.smtp.from'>avisos@velozatech.com</entry>\n    <entry key='mail.smtp.fromName'>Velozatech Avisos</entry>\n</properties>\n");
Object.assign(process.env, {
  PORT: '18480', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: path.join(TMP, 'api.db'), UPLOADS_DIR: path.join(TMP, 'up'),
  TRACCAR_CONFIG_FILE: path.join(TMP, 'traccar.xml'), BACKUP_DIR: path.join(TMP, 'b'), TRACCAR_INSTALL_DIR: TMP,
  VIDEO_ENABLED: 'false', VIDEO_EVENTS_DIR: path.join(TMP, 'ev'), VIDEO_RECORD_DIR: path.join(TMP, 'rec'),
  TEMPLATES_MAIL_TRANSPORT: 'memory', COMPANY_NAME: 'Velozatech', SCHEDULED_REPORTS_SERVER_CACHE_MS: '0', PUBLIC_API_URL: 'https://rastreo.ejemplo.com/platform-api',
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const mailer = require(`${API}/modules/templates/mailer`);
const service = require(`${API}/modules/scheduledReports/service`);
const B = 'http://127.0.0.1:18480';
const call = async (method, p, { cookie, body, raw } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (raw) return { status: r.status, type: r.headers.get('content-type'), disposition: r.headers.get('content-disposition'), buffer: Buffer.from(await r.arrayBuffer()) };
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const ADMIN = { cookie: 'JSESSIONID=admin' };
const JUAN = { cookie: 'JSESSIONID=juan' };
const GERENTE = { cookie: 'JSESSIONID=gerente' };

(async () => {
  await sleep(400);
  fake.users[1].email = 'admin@x.com';
  fake.access[7] = [10];
  let reportId;

  await test('reportes programados: migraciones al día (23)', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
  });

  await test('reportes programados: opciones y quién puede programar', async () => {
    let r = await call('GET', '/scheduled-reports/options', ADMIN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.canSchedule, true);
    assert.ok(r.body.types.some((t) => t.id === 'trips') && r.body.formats.includes('excel'));
    assert.deepStrictEqual(r.body.frequencies.map((f) => f.allowed), [true, true, true], 'sin retención, todas las frecuencias');
    r = await call('GET', '/scheduled-reports/options', JUAN);
    assert.strictEqual(r.body.canSchedule, false, 'el operador no programa');
    r = await call('POST', '/scheduled-reports', { ...JUAN, body: { type: 'trips', deviceIds: [10] } });
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/scheduled-reports', JUAN);
    assert.strictEqual(r.status, 403);
  });

  await test('reportes programados: la retención del historial limita la frecuencia', async () => {
    const setRetention = (value) => db.prepare('INSERT OR REPLACE INTO backup_settings (key, value) VALUES (?, ?)').run('retention', JSON.stringify(value));
    setRetention({ enabled: true, days: 7 });
    let r = await call('GET', '/scheduled-reports/options', ADMIN);
    assert.strictEqual(r.body.retentionDays, 7);
    assert.deepStrictEqual(r.body.frequencies.map((f) => f.allowed), [true, true, false], 'con 7 días no hay mensual');
    r = await call('POST', '/scheduled-reports', { ...ADMIN, body: { type: 'trips', frequency: 'monthly', deviceIds: [10] } });
    assert.strictEqual(r.status, 400); assert.match(r.body.error || JSON.stringify(r.body), /7 días/);
    setRetention({ enabled: true, days: 90 });
    r = await call('GET', '/scheduled-reports/options', ADMIN);
    assert.deepStrictEqual(r.body.frequencies.map((f) => f.allowed), [true, true, true]);
  });

  await test('reportes programados: crear, validar y listar', async () => {
    let r = await call('POST', '/scheduled-reports', { ...ADMIN, body: { name: 'Viajes de la semana', type: 'trips', format: 'pdf', frequency: 'weekly', hour: 7, weekday: 1, deviceIds: [10], emails: ['admin@x.com'] } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    reportId = r.body.id;
    assert.strictEqual(r.body.typeLabel, 'Viajes'); assert.match(r.body.schedule, /Cada lunes a las 07:00/); assert.ok(r.body.nextRunAt);
    r = await call('POST', '/scheduled-reports', { ...ADMIN, body: { type: 'nada', deviceIds: [10] } });
    assert.strictEqual(r.status, 400, 'tipo inválido');
    r = await call('POST', '/scheduled-reports', { ...ADMIN, body: { type: 'trips', deviceIds: [] } });
    assert.strictEqual(r.status, 400, 'sin vehículos');
    r = await call('POST', '/scheduled-reports', { ...ADMIN, body: { type: 'trips', deviceIds: [10], emails: ['no-es-correo'] } });
    assert.strictEqual(r.status, 400, 'correo inválido');
    r = await call('POST', '/scheduled-reports', { ...GERENTE, body: { type: 'summary', deviceIds: [20] } });
    assert.strictEqual(r.status, 403, 'el gerente no puede usar un vehículo ajeno');
    r = await call('POST', '/scheduled-reports', { ...GERENTE, body: { name: 'Resumen diario', type: 'summary', format: 'excel', frequency: 'daily', hour: 6, deviceIds: [10] } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    r = await call('GET', '/scheduled-reports', GERENTE);
    assert.strictEqual(r.body.length, 1, 'el gerente solo ve los suyos');
    r = await call('GET', '/scheduled-reports', ADMIN);
    assert.strictEqual(r.body.length, 2, 'el admin ve todos'); assert.ok(r.body.find((x) => x.owner?.name === 'Transportes Ñandú'));
  });

  await test('reportes programados: generar ahora en PDF, aviso con botón, correo con adjunto y descarga', async () => {
    const mails = mailer.outbox.length;
    let r = await call('POST', `/scheduled-reports/${reportId}/run`, ADMIN);
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.status, 'ok', r.body.error); assert.strictEqual(r.body.rows, 1); assert.match(r.body.fileName, /\.pdf$/); assert.ok(r.body.fileSize > 1000);
    assert.ok(r.body.downloadPath.startsWith('scheduled-reports/files/'));
    const last = fake.reportCalls[fake.reportCalls.length - 1];
    assert.strictEqual(last.kind, 'trips'); assert.deepStrictEqual(last.ids, [10]);
    assert.ok((new Date(last.to) - new Date(last.from)) === 7 * 86400000, 'semana completa');
    // Aviso con botón de descarga
    r = await call('GET', '/notifications', ADMIN);
    const notice = r.body.find((n) => /Reporte listo: Viajes de la semana/.test(n.title));
    assert.ok(notice, JSON.stringify(r.body).slice(0, 300));
    assert.match(notice.link, /^https:\/\/rastreo\.ejemplo\.com\/platform-api\/scheduled-reports\/files\//); assert.strictEqual(notice.link_text, 'Descargar PDF');
    // Correo con el archivo adjunto
    assert.strictEqual(mailer.outbox.length, mails + 1, 'un correo');
    const mail = mailer.outbox[mailer.outbox.length - 1];
    assert.strictEqual(mail.to, 'admin@x.com'); assert.match(mail.subject, /Reporte listo: Viajes de la semana/); assert.ok(mail.attachments[0].filename.endsWith('.pdf'));
    assert.match(mail.html, /Descargar reporte/);
    // Descarga por enlace (sin sesión) y por id (con sesión)
    const token = notice.link.split('/').pop();
    const dl = await call('GET', `/scheduled-reports/files/${token}`, { raw: true });
    assert.strictEqual(dl.status, 200); assert.match(dl.type, /pdf/); assert.strictEqual(dl.buffer.slice(0, 4).toString(), '%PDF');
    r = await call('GET', '/scheduled-reports/runs', ADMIN);
    assert.strictEqual(r.body[0].status, 'ok'); assert.strictEqual(r.body[0].trigger, 'manual'); assert.match(r.body[0].emailStatus, /enviado a admin@x.com/);
    const byId = await call('GET', `/scheduled-reports/runs/${r.body[0].id}/download`, { ...ADMIN, raw: true });
    assert.strictEqual(byId.status, 200);
    const juanDl = await call('GET', `/scheduled-reports/runs/${r.body[0].id}/download`, JUAN);
    assert.strictEqual(juanDl.status, 403, 'otro usuario no descarga por id');
    r = await call('POST', `/scheduled-reports/${reportId}/run`, ADMIN);
    assert.strictEqual(r.status, 429, 'un minuto entre generaciones a mano');
  });

  await test('reportes programados: Excel del gerente y período diario', async () => {
    const list = await call('GET', '/scheduled-reports', GERENTE);
    const r = await call('POST', `/scheduled-reports/${list.body[0].id}/run`, GERENTE);
    assert.strictEqual(r.status, 201, JSON.stringify(r.body)); assert.strictEqual(r.body.status, 'ok', r.body.error); assert.match(r.body.fileName, /\.xlsx$/);
    const last = fake.reportCalls[fake.reportCalls.length - 1];
    assert.strictEqual(last.kind, 'summary'); assert.strictEqual(new Date(last.to) - new Date(last.from), 86400000, 'un día completo');
    const dl = await call('GET', `/scheduled-reports/files/${r.body.downloadPath.split('/').pop()}`, { raw: true });
    assert.strictEqual(dl.status, 200); assert.strictEqual(dl.buffer.slice(0, 2).toString(), 'PK');
    const mail = mailer.outbox[mailer.outbox.length - 1];
    assert.strictEqual(mail.to, 'gerente@tn.com', 'sin correos elegidos va al dueño');
  });

  await test('reportes programados: editar, pausar, borrar y archivo vencido', async () => {
    let r = await call('PUT', `/scheduled-reports/${reportId}`, { ...ADMIN, body: { name: 'Viajes', type: 'trips', format: 'excel', frequency: 'daily', hour: 22, deviceIds: [10] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.format, 'excel'); assert.match(r.body.schedule, /Todos los días a las 22:00/);
    r = await call('POST', `/scheduled-reports/${reportId}/toggle`, { ...ADMIN, body: { enabled: false } });
    assert.strictEqual(r.body.enabled, false); assert.strictEqual(r.body.nextRunAt, null);
    r = await call('POST', `/scheduled-reports/${reportId}/toggle`, { ...GERENTE, body: { enabled: true } });
    assert.strictEqual(r.status, 403, 'no es suyo');
    const runs = await call('GET', '/scheduled-reports/runs', ADMIN);
    db.prepare("UPDATE scheduled_report_runs SET expires_at = datetime('now', '-1 day') WHERE id = ?").run(runs.body[0].id);
    await service.tick();
    r = await call('GET', '/scheduled-reports/runs', ADMIN);
    assert.ok(!r.body.some((x) => x.id === runs.body[0].id), 'el vencido se borró');
    r = await call('DELETE', `/scheduled-reports/${reportId}`, ADMIN);
    assert.strictEqual(r.body.deleted, true);
  });

  await test('reportes programados: el programador genera a la hora y no repite el mismo día', async () => {
    const r = await call('POST', '/scheduled-reports', { ...ADMIN, body: { name: 'Eventos diarios', type: 'events', frequency: 'daily', hour: 7, deviceIds: [10] } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const at = new Date(Date.UTC(2026, 9, 12, 12, 0)); // 07:00 en America/Guayaquil
    assert.strictEqual(await service.tick(at), 1, 'una generación');
    assert.strictEqual(await service.tick(new Date(at.getTime() + 60000)), 0, 'no repite');
    const runs = await call('GET', '/scheduled-reports/runs', ADMIN);
    assert.strictEqual(runs.body[0].trigger, 'auto'); assert.strictEqual(runs.body[0].type, 'events'); assert.strictEqual(runs.body[0].rows, 2);
    const p = service.periodFor('monthly', at);
    assert.strictEqual(p.from.toISOString(), '2026-09-01T05:00:00.000Z'); assert.strictEqual(p.to.toISOString(), '2026-10-01T05:00:00.000Z');
  });

  await test('reportes programados: módulo apagado por usuario y por servidor', async () => {
    fake.users[7].attributes['ui.disableScheduledReports'] = true;
    fake.sessions['JSESSIONID=gerente-sin'] = 7;
    let r = await call('GET', '/scheduled-reports', { cookie: 'JSESSIONID=gerente-sin' });
    assert.strictEqual(r.status, 403, 'módulo apagado para el gerente');
    delete fake.users[7].attributes['ui.disableScheduledReports'];
    fake.serverAttributes['ui.disableScheduledReports'] = true;
    r = await call('GET', '/scheduled-reports', ADMIN);
    assert.strictEqual(r.status, 403, 'apagado en Servidor → Módulos para todos');
    fake.serverAttributes['ui.disableScheduledReports'] = false;
    r = await call('GET', '/scheduled-reports', ADMIN);
    assert.strictEqual(r.status, 200);
  });

  const failed = results.filter((r) => r[0] !== 'OK');
  results.forEach((r) => console.log(`# ${r[0]} | ${r[1]}${r[2] ? ` → ${r[2]}` : ''}`));
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
})();
