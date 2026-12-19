const assert = require('assert');
// Pruebas del RNDC (tiempos logísticos) contra el simulador del web service.
// Uso: node test/rndc.test.js   (API 18230, Traccar falso 18231, RNDC simulado 18232)
const os = require('os');
const path = require('path');
const http = require('http');
const API = path.join(__dirname, '..', 'src');
const STAMP = Date.now();
Object.assign(process.env, {
  PORT: '18230', TRACCAR_URL: 'http://127.0.0.1:18231', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: path.join(os.tmpdir(), `platform-api-rndc-${STAMP}.db`),
  UPLOADS_DIR: path.join(os.tmpdir(), `platform-api-rndc-up-${STAMP}`), BACKUP_DIR: path.join(os.tmpdir(), `platform-api-rndc-b-${STAMP}`),
  RNDC_SECRET_KEY: 'clave-de-pruebas-para-cifrar', RNDC_INTEGRATION_KEY: 'llave-de-integracion-de-prueba', RNDC_URL_PRUEBAS: 'http://127.0.0.1:18232/soap/IBPMServices', RNDC_URL_PRODUCCION: 'http://127.0.0.1:18232/soap/IBPMServices',
});
const { createSimulator } = require('./rndcSimulator');
const sim = createSimulator();
sim.server.listen(18232);

// ---------- Traccar falso ----------
const users = {
  1: { id: 1, name: 'Admin', administrator: true, attributes: {} },
  7: { id: 7, name: 'Transportes A', administrator: false, userLimit: 5, attributes: {} },
  9: { id: 9, name: 'Transportes B', administrator: false, userLimit: 5, attributes: {} },
  8: { id: 8, name: 'Chofer', administrator: false, attributes: {} },
};
const sessions = { admin: 1, gerenteA: 7, gerenteB: 9, chofer: 8 };
const devices = {
  7: [
    { id: 101, name: 'Camión 1', uniqueId: '8601', attributes: { placa: 'abc-123' } },
    { id: 102, name: 'Hilux <DEF456>', uniqueId: '8602', attributes: {} },
  ],
  9: [{ id: 201, name: 'Otro', uniqueId: '8701', attributes: { placa: 'ZZZ999' } }],
};
const send = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const cookie = /JSESSIONID=(\w+)/.exec(req.headers.cookie || '')?.[1];
  const uid = (req.headers.authorization === 'Bearer svc') ? 1 : sessions[cookie];
  if (u.pathname === '/api/server') return send(res, 200, { id: 1 });
  if (u.pathname === '/api/session') return uid && cookie ? send(res, 200, users[uid]) : send(res, 404, '');
  if (!uid) return send(res, 401, '');
  if (u.pathname === '/api/devices') {
    if (u.searchParams.get('all')) return send(res, 200, Object.values(devices).flat());
    return send(res, 200, devices[u.searchParams.get('userId')] || []);
  }
  return send(res, 404, '');
}).listen(18231);

require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const rndc = require(`${API}/modules/rndc/service`);
const B = 'http://127.0.0.1:18230';
const call = async (method, p, { cookie, body } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.stack.split('\n').slice(0, 3).join(' | ')]); } };
const A = 'JSESSIONID=gerenteA';
const Bm = 'JSESSIONID=gerenteB';
const day = (offsetDays) => { const d = new Date(Date.now() + offsetDays * 86400_000 - 5 * 3600_000); return d.toISOString().slice(0, 10).replace(/-/g, '/'); };
const LOAD = { lat: 6.2442, lon: -75.5812 }; // cargue
const DROP = { lat: 6.3, lon: -75.5 };
const pos = (device, lat, lon, ms) => rndc.onPosition({ device: { id: device }, position: { latitude: lat, longitude: lon, fixTime: new Date(ms).toISOString() } });
const eventsOf = (status) => db.prepare('SELECT * FROM rndc_events WHERE status = ? ORDER BY id').all(status);
const manifestRow = (radicado) => db.prepare('SELECT * FROM rndc_manifests WHERE radicado = ?').get(radicado);
const pointRow = (radicado, code) => db.prepare('SELECT p.* FROM rndc_points p JOIN rndc_manifests m ON m.id = p.manifest_id WHERE m.radicado = ? AND p.code = ?').get(radicado, code);

(async () => {
  await sleep(400);

  await test('fechas: cita en hora de Colombia y formato dd/mm/yyyy', async () => {
    assert.strictEqual(rndc.parseAppointment('2026/03/05', '08:30'), '2026-03-05T13:30:00.000Z');
    assert.strictEqual(rndc.parseAppointment('2026/03/05', ''), '2026-03-06T04:59:00.000Z');
    assert.strictEqual(rndc.parseAppointment('basura', '08:30'), null);
    assert.deepStrictEqual(rndc.localParts('2026-03-05T13:30:00.000Z'), { fecha: '05/03/2026', hora: '08:30' });
  });

  await test('placas: atributo y nombre', async () => {
    assert.strictEqual(rndc.plateOfDevice({ attributes: { placa: 'abc-123' } }), 'ABC123');
    assert.strictEqual(rndc.plateOfDevice({ name: 'Hilux <DEF-456>', attributes: {} }), 'DEF456');
    assert.strictEqual(rndc.plateOfDevice({ name: 'Camión', attributes: {} }), '');
  });

  await test('configuración: permisos, validación y cifrado', async () => {
    assert.strictEqual((await call('GET', '/rndc/account', { cookie: 'JSESSIONID=chofer' })).status, 403);
    assert.strictEqual((await call('GET', '/rndc/account')).status, 401);
    let r = await call('PUT', '/rndc/account', { cookie: A, body: { enabled: true } });
    assert.strictEqual(r.status, 400); // sin credenciales no se activa
    r = await call('PUT', '/rndc/account', { cookie: A, body: { environment: 'otro' } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/rndc/account', { cookie: A, body: { radiusM: 5 } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/rndc/account', { cookie: A, body: { enabled: true, environment: 'pruebas', username: 'usuario@900123456', password: 'clave-simulada', nit: '900.123.456', radiusM: 200, minDwellMinutes: 1 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.nit, '900123456');
    assert.strictEqual(r.body.minDwellMinutes, 1);
    assert.ok(r.body.configured && r.body.hasPassword);
    assert.ok(!JSON.stringify(r.body).includes('clave-simulada'));
    assert.ok(!JSON.stringify(r.body).includes('usuario@900123456'));
    const raw = db.prepare('SELECT * FROM rndc_accounts WHERE manager_id = 7').get();
    assert.ok(raw.username.startsWith('v1:') && raw.password.startsWith('v1:'));
    assert.ok(!raw.username.includes('usuario') && !raw.password.includes('clave'));
    // Actualizar otros datos sin reenviar la clave la conserva.
    r = await call('PUT', '/rndc/account', { cookie: A, body: { radiusM: 250 } });
    assert.strictEqual(r.body.radiusM, 250);
    assert.ok(r.body.hasPassword);
    await call('PUT', '/rndc/account', { cookie: A, body: { radiusM: 200 } });
  });

  await test('consulta de manifiestos: ingresa, liga la placa y respeta los 15 minutos', async () => {
    sim.state.manifests.push({
      radicado: '5001', number: 'M-5001', plate: 'ABC123',
      points: [
        { code: 1, date: day(0), time: '23:00', latitude: LOAD.lat, longitude: LOAD.lon, address: 'Bodega Norte' },
        { code: 2, date: day(1), time: '', latitude: DROP.lat, longitude: DROP.lon, address: 'Cliente' },
      ],
    }, {
      radicado: '5002', plate: 'QQQ111', // placa sin vehículo
      points: [{ code: 1, date: day(0), time: '00:30', latitude: LOAD.lat, longitude: LOAD.lon }],
    });
    const r = await call('POST', '/rndc/poll', { cookie: A, body: {} });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.ok, r.body.received, r.body.new], [true, 2, 2]);
    assert.strictEqual(manifestRow('5001').device_id, 101);
    assert.strictEqual(manifestRow('5002').device_id, null);
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM rndc_points').get().c, 3);
    const again = await call('POST', '/rndc/poll', { cookie: A, body: {} });
    assert.strictEqual(again.body.ok, false);
    assert.strictEqual(again.body.code, 'GPS200');
    sim.state.rateLimit = false;
  });

  await test('credenciales malas: el error del RNDC se muestra', async () => {
    db.prepare('UPDATE rndc_accounts SET nit = ? WHERE manager_id = 7').run('900123456');
    const bad = await call('PUT', '/rndc/account', { cookie: Bm, body: { enabled: true, username: 'x@1', password: 'mala', nit: '900999999' } });
    assert.strictEqual(bad.status, 200);
    const r = await call('POST', '/rndc/poll', { cookie: Bm, body: {} });
    assert.strictEqual(r.body.ok, false);
    assert.ok(/inválidos/.test(r.body.error));
    await call('DELETE', '/rndc/account', { cookie: Bm });
  });

  await test('llegada y salida de la geocerca → RMM con horas reales', async () => {
    const t0 = Date.now() + 1000;
    await pos(101, 6.20, -75.60, t0); // lejos
    assert.strictEqual(pointRow('5001', 1).state, 'pending');
    await pos(101, LOAD.lat + 0.0005, LOAD.lon, t0 + 60_000); // ~55 m: llegó
    const p = pointRow('5001', 1);
    assert.strictEqual(p.state, 'inside');
    assert.strictEqual(p.arrived_at, new Date(t0 + 60_000).toISOString());
    await pos(101, LOAD.lat + 0.001, LOAD.lon, t0 + 120_000); // sigue dentro
    await pos(101, LOAD.lat + 0.004, LOAD.lon, t0 + 180_000); // fuera (1.ª)
    assert.strictEqual(pointRow('5001', 1).state, 'inside'); // aún no se confirma
    await pos(101, LOAD.lat + 0.005, LOAD.lon, t0 + 240_000); // fuera (2.ª): salió
    const out = pointRow('5001', 1);
    assert.strictEqual(out.state, 'departed');
    assert.strictEqual(out.departed_at, new Date(t0 + 180_000).toISOString());
    assert.strictEqual(eventsOf('pending').length, 1);
    await rndc.sendDue();
    const sent = eventsOf('sent');
    assert.strictEqual(sent.length, 1);
    assert.ok(sent[0].rndc_id);
    const got = sim.state.received.find((x) => x.procesoid === 60).variables;
    assert.strictEqual(got.numidgps, '900123456');
    assert.strictEqual(got.ingresoidmanifiesto, '5001');
    assert.strictEqual(got.numplaca, 'ABC123');
    assert.strictEqual(got.codpuntocontrol, '1');
    assert.strictEqual(got.fechallegada, rndc.localParts(t0 + 60_000).fecha);
    assert.strictEqual(got.horallegada, rndc.localParts(t0 + 60_000).hora);
    assert.strictEqual(got.horasalida, rndc.localParts(t0 + 180_000).hora);
    assert.strictEqual(got.sinsalida, undefined);
    assert.strictEqual(manifestRow('5001').status, 'active'); // falta el descargue
  });

  await test('una posición vieja (antes de estar informados) se ignora', async () => {
    await pos(101, DROP.lat, DROP.lon, Date.now() - 3600_000);
    assert.strictEqual(pointRow('5001', 2).state, 'pending');
  });

  await test('permanencia larga → RMM «sin salida» antes de las 72 h', async () => {
    await pos(101, DROP.lat, DROP.lon, Date.now() + 5000);
    assert.strictEqual(pointRow('5001', 2).state, 'inside');
    db.prepare("UPDATE rndc_points SET arrived_at = ? WHERE state = 'inside'").run(new Date(Date.now() - 69 * 3600_000).toISOString());
    rndc.checkLongStays();
    assert.strictEqual(pointRow('5001', 2).state, 'no_exit');
    await rndc.sendDue();
    const got = sim.state.received.filter((x) => x.procesoid === 60).at(-1).variables;
    assert.strictEqual(got.sinsalida, 'S');
    assert.strictEqual(got.fechasalida, undefined);
    assert.strictEqual(manifestRow('5001').status, 'done');
  });

  await test('RNMM novedad 2 (placa sin vehículo): una sola vez', async () => {
    rndc.checkNovelties();
    rndc.checkNovelties();
    const novelties = db.prepare("SELECT * FROM rndc_events WHERE kind = 'rnmm'").all();
    assert.strictEqual(novelties.length, 1);
    assert.strictEqual(JSON.parse(novelties[0].payload).codnovedad, 2);
    assert.strictEqual(JSON.parse(novelties[0].payload).codpuntocontrol, undefined);
    await rndc.sendDue();
    assert.strictEqual(sim.state.received.filter((x) => x.procesoid === 46).length, 1);
  });

  await test('RNMM novedad 1 (nunca llegó) dentro de la ventana de 24 a 25 h', async () => {
    sim.state.manifests.push({ radicado: '5003', plate: 'DEF456', points: [{ code: 1, date: day(0), time: '10:00', latitude: LOAD.lat, longitude: LOAD.lon }] });
    await rndc.pollAccount(7);
    assert.strictEqual(manifestRow('5003').device_id, 102); // placa escrita en el nombre
    rndc.checkNovelties();
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM rndc_events WHERE manifest_id = ? AND kind = 'rnmm'").get(manifestRow('5003').id).c, 0); // aún es pronto
    db.prepare('UPDATE rndc_points SET appointment_at = ? WHERE manifest_id = ?').run(new Date(Date.now() - 24.5 * 3600_000).toISOString(), manifestRow('5003').id);
    rndc.checkNovelties();
    const e = db.prepare("SELECT * FROM rndc_events WHERE manifest_id = ? AND kind = 'rnmm'").all(manifestRow('5003').id);
    assert.strictEqual(e.length, 1);
    assert.deepStrictEqual([JSON.parse(e[0].payload).codnovedad, JSON.parse(e[0].payload).codpuntocontrol], [1, 1]);
    await rndc.sendDue();
    assert.strictEqual(pointRow('5003', 1).state, 'novelty');
    assert.strictEqual(manifestRow('5003').status, 'done');
  });

  await test('si pasó la ventana sin reportar, el punto vence', async () => {
    sim.state.manifests.push({ radicado: '5004', plate: 'DEF456', points: [{ code: 1, date: day(0), time: '10:00', latitude: LOAD.lat, longitude: LOAD.lon }] });
    await rndc.pollAccount(7);
    db.prepare('UPDATE rndc_points SET appointment_at = ? WHERE manifest_id = ?').run(new Date(Date.now() - 30 * 3600_000).toISOString(), manifestRow('5004').id);
    rndc.checkNovelties();
    assert.strictEqual(pointRow('5004', 1).state, 'expired');
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM rndc_events WHERE manifest_id = ?").get(manifestRow('5004').id).c, 0);
  });

  await test('errores del RNDC: rechazo, reintento manual, duplicado y caída', async () => {
    const m = manifestRow('5001');
    const point1 = pointRow('5001', 1);
    // Rechazo (error de datos): no se reintenta solo.
    db.prepare('DELETE FROM rndc_events').run();
    sim.state.seen.clear();
    db.prepare('UPDATE rndc_points SET state = ? WHERE id = ?').run('departed', point1.id);
    const manual = await call('POST', `/rndc/points/${point1.id}/report`, { cookie: A, body: { arrivedAt: new Date(Date.now() - 7200_000).toISOString(), departedAt: new Date(Date.now() - 3600_000).toISOString() } });
    assert.strictEqual(manual.status, 409); // ya reportado
    db.prepare('UPDATE rndc_points SET state = ? WHERE id = ?').run('pending', point1.id);
    const ok = await call('POST', `/rndc/points/${point1.id}/report`, { cookie: A, body: { arrivedAt: new Date(Date.now() - 7200_000).toISOString(), departedAt: new Date(Date.now() - 3600_000).toISOString() } });
    assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
    sim.state.failNext = 'error rmm020: la hora de llegada no es válida';
    await rndc.sendDue();
    const rejected = eventsOf('rejected');
    assert.strictEqual(rejected.length, 1);
    assert.ok(/rmm020/.test(rejected[0].last_error));
    assert.strictEqual((await call('POST', `/rndc/events/${rejected[0].id}/retry`, { cookie: Bm })).status, 404); // otro gerente no puede
    assert.strictEqual((await call('POST', `/rndc/events/${rejected[0].id}/retry`, { cookie: A })).status, 204);
    // El RNDC está caído: queda pendiente con reintento.
    sim.state.down = true;
    await rndc.sendDue();
    let e = db.prepare('SELECT * FROM rndc_events WHERE id = ?').get(rejected[0].id);
    assert.strictEqual(e.status, 'pending');
    assert.ok(e.attempts >= 2 && /conectar|503/.test(e.last_error));
    assert.ok(e.next_attempt_at > new Date().toISOString());
    sim.state.down = false;
    db.prepare('UPDATE rndc_events SET next_attempt_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), e.id);
    await rndc.sendDue();
    e = db.prepare('SELECT * FROM rndc_events WHERE id = ?').get(rejected[0].id);
    assert.strictEqual(e.status, 'sent');
    // Duplicado: ya existía en el RNDC → se da por enviado.
    db.prepare('UPDATE rndc_events SET status = ?, rndc_id = NULL WHERE id = ?').run('pending', e.id);
    await rndc.sendDue();
    e = db.prepare('SELECT * FROM rndc_events WHERE id = ?').get(e.id);
    assert.strictEqual(e.status, 'sent');
    assert.ok(/Duplicado/.test(e.last_error));
    assert.ok(m);
  });

  await test('plazo vencido: el envío expira', async () => {
    const e = db.prepare("SELECT * FROM rndc_events WHERE kind = 'rmm' ORDER BY id DESC").get();
    db.prepare("UPDATE rndc_events SET status = 'pending', deadline_at = ?, next_attempt_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), new Date(Date.now() - 1000).toISOString(), e.id);
    await rndc.sendDue();
    assert.strictEqual(db.prepare('SELECT status FROM rndc_events WHERE id = ?').get(e.id).status, 'expired');
  });

  await test('anular un RMM (proceso 68)', async () => {
    const e = db.prepare("SELECT * FROM rndc_events WHERE kind = 'rmm' ORDER BY id DESC").get();
    db.prepare("UPDATE rndc_events SET status = 'sent', rndc_id = '777' WHERE id = ?").run(e.id);
    assert.strictEqual((await call('POST', `/rndc/events/${e.id}/annul`, { cookie: A, body: { observaciones: 'x' } })).status, 400);
    const r = await call('POST', `/rndc/events/${e.id}/annul`, { cookie: A, body: { observaciones: 'Se reportó la hora equivocada' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    await rndc.sendDue();
    const got = sim.state.received.filter((x) => x.procesoid === 68).at(-1).variables;
    assert.strictEqual(got.ingresoidrmm, '777');
    assert.strictEqual(got.codpuntocontrol, '1');
  });

  await test('ajuste 4 (manifiesto anulado) suspende el monitoreo', async () => {
    sim.state.manifests.push({ radicado: '5009', plate: 'ABC123', points: [{ code: 1, date: day(2), time: '09:00', latitude: LOAD.lat, longitude: LOAD.lon }] });
    await rndc.pollAccount(7);
    assert.strictEqual(manifestRow('5009').status, 'active');
    sim.state.manifests.find((m) => m.radicado === '5009').ajuste = 4;
    await rndc.pollAccount(7);
    assert.strictEqual(manifestRow('5009').status, 'suspended');
    await pos(101, LOAD.lat, LOAD.lon, Date.now() + 9000);
    assert.strictEqual(pointRow('5009', 1).state, 'pending'); // ya no se sigue
  });

  await test('ajuste de cita (1) actualiza solo puntos pendientes', async () => {
    sim.state.manifests.push({ radicado: '5010', plate: 'ABC123', points: [{ code: 1, date: day(3), time: '09:00', latitude: LOAD.lat, longitude: LOAD.lon }] });
    await rndc.pollAccount(7);
    const before = pointRow('5010', 1).appointment_at;
    const m = sim.state.manifests.find((x) => x.radicado === '5010');
    m.points[0].time = '15:00'; m.points[0].ajuste = 1;
    await rndc.pollAccount(7);
    assert.notStrictEqual(pointRow('5010', 1).appointment_at, before);
    assert.strictEqual(pointRow('5010', 1).appointment_at, rndc.parseAppointment(day(3), '15:00'));
  });

  await test('solo pasar por la geocerca (menos de la permanencia mínima) no cuenta como llegada', async () => {
    const id = manifestRow('5010').id;
    const t = Date.now() + 20_000;
    await pos(101, LOAD.lat, LOAD.lon, t); // entra
    assert.strictEqual(pointRow('5010', 1).state, 'inside');
    await pos(101, LOAD.lat + 0.01, LOAD.lon, t + 10_000); // sale a los 10 s
    await pos(101, LOAD.lat + 0.011, LOAD.lon, t + 20_000);
    assert.strictEqual(pointRow('5010', 1).state, 'pending');
    assert.strictEqual(pointRow('5010', 1).arrived_at, null);
    assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM rndc_events WHERE manifest_id = ? AND kind = 'rmm'").get(id).c, 0);
    assert.strictEqual((await call('PUT', '/rndc/account', { cookie: A, body: { minDwellMinutes: 500 } })).status, 400);
  });

  await test('los puntos pendientes vencen aunque las novedades automáticas estén apagadas o la cita sea ilegible', async () => {
    sim.state.manifests.push({ radicado: '5020', plate: 'ABC123', points: [{ code: 1, date: day(0), time: '10:00', latitude: LOAD.lat, longitude: LOAD.lon }, { code: 2, date: 'sin-fecha', latitude: DROP.lat, longitude: DROP.lon }] });
    await rndc.pollAccount(7);
    assert.strictEqual(pointRow('5020', 2).appointment_at, null);
    await call('PUT', '/rndc/account', { cookie: A, body: { autoNovelties: false } });
    db.prepare('UPDATE rndc_points SET appointment_at = ? WHERE manifest_id = ? AND code = 1').run(new Date(Date.now() - 30 * 3600_000).toISOString(), manifestRow('5020').id);
    db.prepare('UPDATE rndc_manifests SET informed_at = ? WHERE radicado = ?').run(new Date(Date.now() - 60 * 3600_000).toISOString(), '5020');
    const before = db.prepare('SELECT COUNT(*) c FROM rndc_events').get().c;
    rndc.checkNovelties();
    assert.strictEqual(pointRow('5020', 1).state, 'expired');
    assert.strictEqual(pointRow('5020', 2).state, 'expired');
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM rndc_events').get().c, before); // sin novedades
    await call('PUT', '/rndc/account', { cookie: A, body: { autoNovelties: true } });
  });

  await test('aislamiento entre empresas y novedades manuales', async () => {
    const mine = await call('GET', '/rndc/manifests', { cookie: A });
    assert.ok(mine.body.length >= 5 && mine.body.every((m) => m.managerId === 7));
    assert.strictEqual((await call('GET', '/rndc/manifests', { cookie: Bm })).body.length, 0);
    const id = manifestRow('5010').id;
    assert.strictEqual((await call('POST', `/rndc/manifests/${id}/novelty`, { cookie: Bm, body: { codnovedad: 3 } })).status, 404);
    assert.strictEqual((await call('POST', `/rndc/manifests/${id}/novelty`, { cookie: A, body: { codnovedad: 9 } })).status, 400);
    assert.strictEqual((await call('POST', `/rndc/manifests/${id}/novelty`, { cookie: A, body: { codnovedad: 1 } })).status, 400); // pide punto
    assert.strictEqual((await call('POST', `/rndc/manifests/${id}/novelty`, { cookie: A, body: { codnovedad: 3 } })).status, 201);
    assert.strictEqual((await call('POST', `/rndc/manifests/${id}/novelty`, { cookie: A, body: { codnovedad: 3 } })).status, 409);
    const admin = await call('GET', '/rndc/manifests', { cookie: 'JSESSIONID=admin' });
    assert.ok(admin.body.length >= mine.body.length);
    const ev = await call('GET', '/rndc/events', { cookie: A });
    assert.ok(ev.body.length > 0 && !JSON.stringify(ev.body).includes('clave-simulada'));
  });

  await test('integración: otra plataforma consulta por radicado con la llave (solo lectura)', async () => {
    const get = async (qs, key) => {
      const r = await fetch(`${B}/integration/rndc/manifests?${qs}`, { headers: key ? { 'X-Integration-Key': key } : {} });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const KEY = 'llave-de-integracion-de-prueba';
    assert.strictEqual((await get('managerId=7&radicado=5001')).status, 401);
    assert.strictEqual((await get('managerId=7&radicado=5001', 'otra-llave-cualquiera-1234')).status, 401);
    assert.strictEqual((await get('radicado=5001', KEY)).status, 400);
    assert.strictEqual((await get('managerId=7', KEY)).status, 400);
    const ok = await get('managerId=7&radicado=5001', KEY);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.length, 1);
    assert.strictEqual(ok.body[0].plate, 'ABC123');
    assert.strictEqual(ok.body[0].points.length, 2);
    assert.ok(ok.body[0].points[0].arrivedAt && ok.body[0].events.length >= 1);
    assert.ok(!JSON.stringify(ok.body).includes('payload') && !JSON.stringify(ok.body).includes('password'));
    // Otra empresa no ve manifiestos ajenos, y por placa también se encuentra.
    assert.strictEqual((await get('managerId=9&radicado=5001', KEY)).body.length, 0);
    assert.strictEqual((await get('managerId=7&plate=abc-123', KEY)).body.length >= 1, true);
    // Sin llave configurada el servicio no responde.
    const config = require(`${API}/config/env`);
    const saved = config.rndc.integrationKey;
    config.rndc.integrationKey = '';
    assert.strictEqual((await get('managerId=7&radicado=5001', KEY)).status, 503);
    config.rndc.integrationKey = saved;
  });

  await test('sin RNDC_SECRET_KEY no se guardan credenciales', async () => {
    const config = require(`${API}/config/env`);
    const key = config.rndc.secretKey;
    config.rndc.secretKey = '';
    const r = await call('PUT', '/rndc/account', { cookie: Bm, body: { username: 'a@1', password: 'b' } });
    config.rndc.secretKey = key;
    assert.strictEqual(r.status, 503);
  });

  const failed = results.filter((r) => r[0] !== 'OK');
  results.forEach((r) => console.log(r[0], r[1], r[2] || ''));
  console.log(`\n${results.length - failed.length}/${results.length} pruebas OK`);
  process.exit(failed.length ? 1 : 0);
})();
