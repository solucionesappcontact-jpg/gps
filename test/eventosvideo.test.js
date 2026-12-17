const assert = require('assert');
// Pruebas de Video → Eventos: eventos ADAS/DSM desde Traccar y desde la
// pasarela, pedido de fotos (0x9208), servidor de adjuntos (T/JSATL12) con
// una cámara simulada que sube una foto en partes, permisos y resumen.
const os = require('os');
const path = require('path');
const fs = require('fs');
const net = require('net');
const API = path.join(__dirname, '..', 'src');
const STAMP = Date.now();
const TMP = path.join(os.tmpdir(), `platform-api-eventos-${STAMP}`);
fs.mkdirSync(TMP, { recursive: true });
Object.assign(process.env, {
  PORT: '18340', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: path.join(TMP, 'api.db'), UPLOADS_DIR: path.join(TMP, 'up'),
  CORS_ORIGINS: 'https://ok.example', TRACCAR_CONFIG_FILE: path.join(TMP, 'traccar.xml'), BACKUP_DIR: path.join(TMP, 'b'), TRACCAR_INSTALL_DIR: TMP,
  TIMEZONE: 'America/Guayaquil',
  VIDEO_PUBLIC_HOST: '127.0.0.1', VIDEO_MEDIA_PORT: '18645', VIDEO_GATEWAY_PORT: '18646', VIDEO_ATTACHMENT_PORT: '18647',
  VIDEO_HLS_DIR: path.join(TMP, 'hls'), VIDEO_EVENTS_DIR: path.join(TMP, 'eventos'),
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const jt808 = require(`${API}/modules/video/jt808`);
const events = require(`${API}/modules/videoEvents/service`);
const { missingRanges } = require(`${API}/modules/videoEvents/attachments`);
const B = 'http://127.0.0.1:18340';
const call = async (method, p, { cookie, body } = {}) => {
  const r = await fetch(B + p, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const buf = Buffer.from(await r.arrayBuffer()); const t = buf.toString(); let j; try { j = JSON.parse(t); } catch { j = t; }
  return { status: r.status, body: j, raw: buf, headers: r.headers };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const test = async (name, fn) => { try { await fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const JUAN = 'JSESSIONID=juan';
const ADMIN = 'JSESSIONID=admin';

// Identificación del evento: terminal(7) · hora(6) · nº · adjuntos · reservado
const label = (serial, attachments) => Buffer.concat([Buffer.from('ABC1234'), Buffer.from('261008101500', 'hex'), Buffer.from([serial, attachments, 0])]).toString('hex');
const forward = (device, attributes, extra = {}) => call('POST', '/traccar/positions?secret=s3cr3t', {
  body: { device, position: { id: 900, deviceId: device.id, latitude: -2.17, longitude: -79.92, speed: 27, fixTime: new Date().toISOString(), attributes, ...extra } },
});

function cameraFrame({ msgId, idBuf, body, flowId }) {
  const head = Buffer.alloc(4); head.writeUInt16BE(msgId, 0); head.writeUInt16BE(body.length & 0x3ff, 2);
  const serial = Buffer.alloc(2); serial.writeUInt16BE(flowId, 0);
  const content = Buffer.concat([head, idBuf, serial, body]);
  return Buffer.concat([Buffer.from([0x7e]), jt808.escape(Buffer.concat([content, Buffer.from([jt808.xor(content)])])), Buffer.from([0x7e])]);
}

// Conexión al servidor de adjuntos que junta lo que responde.
function attachmentClient(uniqueId) {
  const idBuf = jt808.encodeId(uniqueId, false);
  const socket = net.connect(18647, '127.0.0.1');
  const client = { socket, idBuf, received: [], flow: 1 };
  let rest = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    const { frames, rest: left } = jt808.splitFrames(rest); rest = Buffer.from(left);
    frames.forEach((f) => client.received.push(jt808.parseFrame(f)));
  });
  client.send = (msgId, body) => socket.write(cameraFrame({ msgId, idBuf, body, flowId: client.flow++ }));
  client.data = (name, offset, data) => {
    const head = Buffer.alloc(62); head.write('01cd', 0, 'ascii'); head.write(name, 4, 'utf8');
    head.writeUInt32BE(offset, 54); head.writeUInt32BE(data.length, 58);
    socket.write(Buffer.concat([head, data]));
  };
  client.wait = async (msgId, count = 1) => {
    for (let i = 0; i < 40; i += 1) {
      const list = client.received.filter((m) => m.msgId === msgId);
      if (list.length >= count) return list[count - 1];
      await sleep(50);
    }
    throw new Error(`no llegó 0x${msgId.toString(16)}`);
  };
  return client;
}
const nameField = (name) => Buffer.concat([Buffer.from([Buffer.byteLength(name)]), Buffer.from(name)]);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n, 0); return b; };

(async () => {
  await sleep(400);
  fake.devices[10].model = 'Jimi IoT JC450';
  let first = null;

  await test('migración 18+: tablas de eventos', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'video_event_files'").get());
  });

  await test('Traccar: adasAlarm + alarmLabel → evento y pedido de fotos (0x9208)', async () => {
    const before = fake.commands.length;
    await forward(fake.devices[10], { adasAlarm: 1, alarmLabel: label(1, 2) });
    await sleep(300);
    first = db.prepare('SELECT * FROM video_events ORDER BY id DESC').get();
    assert.strictEqual(first.type, 'fcw'); assert.strictEqual(first.category, 'adas');
    assert.strictEqual(first.attachments_expected, 2); assert.strictEqual(first.attachments_status, 'requested');
    assert.ok(Math.abs(first.speed - 50) < 0.2, `velocidad ${first.speed}`);
    assert.strictEqual(fake.commands.length, before + 1);
    const frame = jt808.parseFrame(Buffer.from(fake.commands[fake.commands.length - 1].attributes.data, 'hex'));
    assert.strictEqual(frame.msgId, 0x9208);
    const b = frame.body;
    assert.strictEqual(b.subarray(1, 1 + b[0]).toString(), '127.0.0.1');
    const o = 1 + b[0];
    assert.strictEqual(b.readUInt16BE(o), 18647);
    assert.strictEqual(b.subarray(o + 4, o + 20).toString('hex'), label(1, 2));
    assert.strictEqual(b.subarray(o + 20, o + 52).toString('ascii'), first.alarm_number);
    assert.strictEqual(b.length, o + 4 + 16 + 32 + 16);
  });

  await test('el mismo evento repetido no se duplica', async () => {
    const before = db.prepare('SELECT COUNT(*) n FROM video_events').get().n;
    await forward(fake.devices[10], { adasAlarm: 1, alarmLabel: label(1, 2) });
    await sleep(200);
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM video_events').get().n, before);
  });

  await test('DSM sin identificación: uno solo en 30 s y sin pedir fotos', async () => {
    const before = fake.commands.length;
    await forward(fake.devices[10], { dmsAlarm: 2 });
    await forward(fake.devices[10], { dmsAlarm: 2 });
    await sleep(300);
    const rows = db.prepare("SELECT * FROM video_events WHERE type = 'phone'").all();
    assert.strictEqual(rows.length, 1); assert.strictEqual(rows[0].attachments_status, 'none');
    assert.strictEqual(fake.commands.length, before);
  });

  await test('adjuntos: la cámara sube una foto en partes y se piden las que faltan', async () => {
    const photo = Buffer.alloc(3000); for (let i = 0; i < photo.length; i += 1) photo[i] = i % 251;
    const name = '00_1_6401_0_test.jpg';
    const c = attachmentClient('8600');
    await sleep(100);
    const info = Buffer.concat([Buffer.from('ABC1234'), Buffer.from(first.alarm_label, 'hex'), Buffer.from(first.alarm_number, 'ascii'), Buffer.from([0, 1]), nameField(name), u32(photo.length)]);
    c.send(0x1210, info);
    const r1 = await c.wait(0x8001);
    assert.strictEqual(r1.body[4], 0, 'acepta el aviso de archivos');
    c.send(0x1211, Buffer.concat([nameField(name), Buffer.from([0]), u32(photo.length)]));
    await c.wait(0x8001, 2);
    c.data(name, 0, photo.subarray(0, 1000));
    c.data(name, 2000, photo.subarray(2000));
    c.send(0x1212, Buffer.concat([nameField(name), Buffer.from([0]), u32(photo.length)]));
    const r2 = await c.wait(0x9212);
    const o = 1 + r2.body[0];
    assert.strictEqual(r2.body[o + 1], 1, 'pide reenviar'); assert.strictEqual(r2.body[o + 2], 1);
    assert.strictEqual(r2.body.readUInt32BE(o + 3), 1000); assert.strictEqual(r2.body.readUInt32BE(o + 7), 1000);
    c.data(name, 1000, photo.subarray(1000, 2000));
    c.send(0x1212, Buffer.concat([nameField(name), Buffer.from([0]), u32(photo.length)]));
    const r3 = await c.wait(0x9212, 2);
    assert.strictEqual(r3.body[1 + r3.body[0] + 1], 0, 'completo');
    await sleep(200);
    const f = db.prepare('SELECT * FROM video_event_files WHERE event_id = ?').get(first.id);
    assert.ok(f.complete); assert.strictEqual(f.kind, 'image'); assert.strictEqual(f.channel, 1);
    const got = await call('GET', `/video/events/${first.id}/files/${f.id}`, { cookie: JUAN });
    assert.strictEqual(got.status, 200); assert.ok(got.raw.equals(photo), 'misma foto');
    assert.match(got.headers.get('content-type'), /image\/jpeg/);
    c.socket.destroy();
  });

  await test('adjuntos: número de alarma desconocido → rechazado', async () => {
    const c = attachmentClient('8600');
    await sleep(100);
    c.send(0x1210, Buffer.concat([Buffer.from('ABC1234'), Buffer.alloc(16), Buffer.alloc(32, 0x41), Buffer.from([0, 0])]));
    const r = await c.wait(0x8001);
    assert.strictEqual(r.body[4], 1);
    c.socket.destroy();
  });

  await test('pasarela: DSM 0x65 completo (nivel, velocidad) desde el servidor 2', async () => {
    const idBuf = jt808.encodeId('9900', false);
    const socket = net.connect(18646, '127.0.0.1');
    await sleep(100);
    const base = Buffer.alloc(28); base.writeUInt32BE(0x0c, 4); base.writeUInt32BE(2170000, 8); base.writeUInt32BE(79920000, 12); base.writeUInt16BE(450, 18);
    const dsm = Buffer.alloc(47); dsm[5] = 0x01; dsm[6] = 2; dsm[12] = 46; Buffer.from(label(7, 0), 'hex').copy(dsm, 31);
    socket.write(cameraFrame({ msgId: 0x0200, idBuf, body: Buffer.concat([base, Buffer.from([0x65, 47]), dsm]), flowId: 3 }));
    await sleep(400);
    const row = db.prepare("SELECT * FROM video_events WHERE source = 'gateway'").get();
    assert.ok(row, 'evento guardado'); assert.strictEqual(row.device_id, 20); assert.strictEqual(row.type, 'fatigue');
    assert.strictEqual(row.level, 2); assert.strictEqual(row.speed, 46);
    assert.ok(row.latitude < 0 && row.longitude < 0, 'sur y oeste');
    socket.destroy();
  });

  await test('pasarela: conducta del conductor por la norma JT/T 1078 (extra 0x18): un evento al encenderse, no en cada posición', async () => {
    const idBuf = jt808.encodeId('9900', false);
    const socket = net.connect(18646, '127.0.0.1');
    await sleep(100);
    const pos = (bits, level) => {
      const base = Buffer.alloc(28); base.writeUInt32BE(0x0c, 4); base.writeUInt32BE(2170000, 8); base.writeUInt32BE(79920000, 12); base.writeUInt16BE(300, 18);
      const x18 = Buffer.alloc(3); x18.writeUInt16BE(bits, 0); x18[2] = level;
      return Buffer.concat([base, Buffer.from([0x14, 4]), Buffer.from([0, 0, 0, bits ? 0x20 : 0]), Buffer.from([0x18, 3]), x18]);
    };
    const count = (type) => db.prepare("SELECT COUNT(*) AS n FROM video_events WHERE device_id = 20 AND type = ? AND source = 'gateway'").get(type).n;
    const phoneBefore = count('phone'); const smokeBefore = count('smoking');
    let flow = 10;
    // Llamada (bit 1) por 3 posiciones seguidas → 1 solo evento; luego también fuma (bit 2) → otro.
    for (const [bits, level] of [[0x02, 0], [0x02, 0], [0x02, 0], [0x06, 0], [0, 0]]) {
      socket.write(cameraFrame({ msgId: 0x0200, idBuf, body: pos(bits, level), flowId: flow++ }));
      await sleep(120);
    }
    await sleep(300);
    assert.strictEqual(count('phone') - phoneBefore, 1, 'una llamada');
    assert.strictEqual(count('smoking') - smokeBefore, 1, 'fumando');
    const row = db.prepare("SELECT * FROM video_events WHERE device_id = 20 AND type = 'phone' ORDER BY id DESC").get();
    assert.strictEqual(row.category, 'dsm'); assert.strictEqual(row.speed, 30); assert.ok(row.latitude < 0);
    // No cuentan para las pruebas de resumen de abajo.
    db.prepare("DELETE FROM video_events WHERE device_id = 20 AND type IN ('phone', 'smoking') AND source = 'gateway'").run();
    socket.destroy();
  });

  await test('lectura de 0x0200 con varios extras', () => {
    const base = Buffer.alloc(28);
    const adas = Buffer.alloc(47); adas[5] = 0x02; Buffer.from(label(2, 1), 'hex').copy(adas, 31);
    const list = events.parseLocationEvents(Buffer.concat([base, Buffer.from([0x01, 4]), Buffer.alloc(4), Buffer.from([0x64, 47]), adas]));
    assert.strictEqual(list.length, 1); assert.strictEqual(list[0].category, 'adas'); assert.strictEqual(list[0].code, 2);
    assert.deepStrictEqual(missingRanges([[0, 10], [20, 30]], 40), [[10, 10], [30, 10]]);
  });

  await test('lista: cada usuario ve solo sus vehículos; con fotos y tipos', async () => {
    const juan = await call('GET', '/video/events', { cookie: JUAN });
    assert.strictEqual(juan.status, 200);
    assert.ok(juan.body.items.every((e) => e.deviceId === 10));
    const withPhoto = juan.body.items.find((e) => e.id === first.id);
    assert.strictEqual(withPhoto.label, 'Riesgo de choque frontal');
    assert.strictEqual(withPhoto.files.length, 1); assert.ok(withPhoto.files[0].url.startsWith(`video/events/${first.id}/files/`));
    assert.ok(juan.body.types.some((t) => t.type === 'phone' && t.label === 'Uso del celular'));
    const admin = await call('GET', '/video/events', { cookie: ADMIN });
    assert.ok(admin.body.items.some((e) => e.deviceId === 20));
    const gw = admin.body.items.find((e) => e.deviceId === 20);
    assert.strictEqual((await call('GET', `/video/events/${gw.id}`, { cookie: JUAN })).status, 404);
    const only = await call('GET', '/video/events?category=dsm&type=phone', { cookie: JUAN });
    assert.ok(only.body.items.length === 1 && only.body.items[0].type === 'phone');
    const photos = await call('GET', '/video/events?withFiles=1', { cookie: JUAN });
    assert.deepStrictEqual(photos.body.items.map((e) => e.id), [first.id]);
    assert.strictEqual((await call('GET', '/video/events')).status, 401);
  });

  await test('revisar un evento y resumen para reportes', async () => {
    let r = await call('PATCH', `/video/events/${first.id}`, { cookie: JUAN, body: { status: 'reviewed', note: 'Conductor avisado' } });
    assert.strictEqual(r.body.status, 'reviewed'); assert.strictEqual(r.body.note, 'Conductor avisado'); assert.ok(r.body.reviewedAt);
    r = await call('GET', '/video/events/summary', { cookie: ADMIN });
    assert.strictEqual(r.body.total, 3); assert.strictEqual(r.body.reviewed, 1); assert.strictEqual(r.body.withFiles, 1);
    assert.deepStrictEqual(r.body.byCategory, { adas: 1, dsm: 2, bsd: 0 });
    assert.strictEqual(r.body.byDevice.length, 2); assert.ok(r.body.byDay.length >= 1);
    r = await call('GET', '/video/events/summary', { cookie: JUAN });
    assert.strictEqual(r.body.total, 2);
    r = await call('GET', '/video/events/types', { cookie: JUAN });
    assert.ok(r.body.some((t) => t.type === 'ldw'));
  });

  await test('volver a pedir las fotos y limpieza de eventos viejos', async () => {
    const before = fake.commands.length;
    const r = await call('POST', `/video/events/${first.id}/attachments`, { cookie: JUAN });
    assert.strictEqual(r.status, 200); assert.strictEqual(fake.commands.length, before + 1);
    db.prepare("UPDATE video_events SET event_time = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(first.id);
    assert.ok(events.cleanup() >= 1);
    assert.ok(!db.prepare('SELECT 1 FROM video_events WHERE id = ?').get(first.id));
    assert.ok(!db.prepare('SELECT 1 FROM video_event_files WHERE event_id = ?').get(first.id), 'borra sus archivos');
  });

  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas de eventos de video OK`);
  fs.rmSync(TMP, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
