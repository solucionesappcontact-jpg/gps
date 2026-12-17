const assert = require('assert');
// Pruebas del módulo de Video: tramas JT808/JT1078, perfiles por modelo,
// API con permisos, pasarela (servidor 2) y video+audio real hasta HLS
// (con una cámara simulada; necesita ffmpeg instalado).
const os = require('os');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { execFileSync } = require('child_process');
const API = path.join(__dirname, '..', 'src');
const STAMP = Date.now();
const TMP = path.join(os.tmpdir(), `platform-api-video-${STAMP}`);
fs.mkdirSync(TMP, { recursive: true });
Object.assign(process.env, {
  PORT: '18320', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: path.join(TMP, 'api.db'), UPLOADS_DIR: path.join(TMP, 'up'),
  CORS_ORIGINS: 'https://ok.example', TRACCAR_CONFIG_FILE: path.join(TMP, 'traccar.xml'), BACKUP_DIR: path.join(TMP, 'b'), TRACCAR_INSTALL_DIR: TMP,
  TIMEZONE: 'America/Guayaquil',
  VIDEO_PUBLIC_HOST: '127.0.0.1', VIDEO_MEDIA_PORT: '18625', VIDEO_GATEWAY_PORT: '18626', VIDEO_HLS_DIR: path.join(TMP, 'hls'),
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const jt808 = require(`${API}/modules/video/jt808`);
const cmd = require(`${API}/modules/video/commands`);
const gwSessions = require(`${API}/modules/video/gateway`)._sessions;
const { buildPackets, readPackets } = require(`${API}/modules/video/jt1078`);
const { splitNals } = require(`${API}/modules/video/flv`);
const g711 = require(`${API}/modules/video/g711`);
const talk = require(`${API}/modules/video/talk`);
const profiles = require(`${API}/modules/video/profiles`);
const B = 'http://127.0.0.1:18320';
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
const lastCommand = () => jt808.parseFrame(Buffer.from(fake.commands[fake.commands.length - 1].attributes.data, 'hex'));
let hasFfmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { hasFfmpeg = false; }

// Trama de la cámara (con subpaquetes si hace falta).
function cameraFrame({ msgId, idBuf, body, flowId, sub = null }) {
  const head = Buffer.alloc(4); head.writeUInt16BE(msgId, 0); head.writeUInt16BE((body.length & 0x3ff) | (sub ? 0x2000 : 0), 2);
  const serial = Buffer.alloc(2); serial.writeUInt16BE(flowId, 0);
  const subBuf = sub ? Buffer.from([sub.total >> 8, sub.total & 0xff, sub.index >> 8, sub.index & 0xff]) : Buffer.alloc(0);
  const content = Buffer.concat([head, idBuf, serial, subBuf, body]);
  return Buffer.concat([Buffer.from([0x7e]), jt808.escape(Buffer.concat([content, Buffer.from([jt808.xor(content)])])), Buffer.from([0x7e])]);
}

// Cámara falsa conectada a la pasarela (servidor 2).
function fakeCamera(uniqueId, { answer = 0 } = {}) {
  const idBuf = jt808.encodeId(uniqueId, false);
  const socket = net.connect(18626, '127.0.0.1');
  const cam = { socket, received: [], flow: 1, answer, wakeMode: 0x01 };
  let rest = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    const { frames, rest: left } = jt808.splitFrames(rest); rest = Buffer.from(left);
    frames.forEach((f) => {
      const msg = jt808.parseFrame(f); cam.received.push(msg);
      // En reposo no contesta nada; si «wakesByText», el texto WAKEUP por internet la despierta.
      if (cam.asleep) {
        if (msg.msgId !== 0x8300 || !cam.wakesByText || !msg.body.toString('latin1').includes('WAKEUP')) return;
        cam.asleep = false;
      }
      if (msg.msgId === 0x9201 && cam.playbackReply === 'list') {
        // Como dice la norma: contesta «reproducir» con la lista 0x1205 (cam.playbackFiles grabaciones).
        const count = cam.playbackFiles ?? 1;
        const head = Buffer.alloc(6); head.writeUInt16BE(msg.flowId, 0); head.writeUInt32BE(count, 2);
        const items = Array.from({ length: count }, () => Buffer.concat([Buffer.from([1]), jt808.bcdTime(new Date('2026-10-06T14:00:00Z'), 0), jt808.bcdTime(new Date('2026-10-06T14:10:00Z'), 0), Buffer.alloc(8), Buffer.from([0, 1, 1]), Buffer.from([0, 0, 1, 0])]));
        socket.write(cameraFrame({ msgId: 0x1205, idBuf, body: Buffer.concat([head, ...items]), flowId: cam.flow++ }));
        return;
      }
      if (msg.msgId === 0x9201 && cam.playbackReply === 'none') return;
      if ([0x9101, 0x9102, 0x9201, 0x9202].includes(msg.msgId)) {
        const body = Buffer.alloc(5); body.writeUInt16BE(msg.flowId, 0); body.writeUInt16BE(msg.msgId, 2); body[4] = cam.answer;
        socket.write(cameraFrame({ msgId: 0x0001, idBuf, body, flowId: cam.flow++ }));
      }
      if (msg.msgId === 0x8106) {
        // Responde 0x0104 con el parámetro 0x007C (20 bytes, solo «por condición»).
        const value = Buffer.alloc(20); value[0] = cam.wakeMode;
        const body = Buffer.concat([Buffer.from([msg.flowId >> 8, msg.flowId & 0xff, 1, 0, 0, 0, 0x7c, 20]), value]);
        socket.write(cameraFrame({ msgId: 0x0104, idBuf, body, flowId: cam.flow++ }));
      }
      if (msg.msgId === 0x8300) {
        // Acepta el texto y contesta como un SMS (0x6006: codificación + texto).
        const body = Buffer.alloc(5); body.writeUInt16BE(msg.flowId, 0); body.writeUInt16BE(msg.msgId, 2); body[4] = 0;
        socket.write(cameraFrame({ msgId: 0x0001, idBuf, body, flowId: cam.flow++ }));
        if (cam.textReply) socket.write(cameraFrame({ msgId: 0x6006, idBuf, body: Buffer.concat([Buffer.from([1]), Buffer.from(cam.textReply, 'ascii')]), flowId: cam.flow++ }));
      }
      if (msg.msgId === 0x8103) {
        const body = Buffer.alloc(5); body.writeUInt16BE(msg.flowId, 0); body.writeUInt16BE(msg.msgId, 2); body[4] = 0;
        socket.write(cameraFrame({ msgId: 0x0001, idBuf, body, flowId: cam.flow++ }));
      }
      if (msg.msgId === 0x9205) {
        // 3 grabaciones, enviadas en 2 partes
        const item = (start, end, size) => Buffer.concat([Buffer.from([1]), jt808.bcdTime(start, -300), jt808.bcdTime(end, -300), Buffer.alloc(8), Buffer.from([0, 1, 1]), Buffer.from([size >> 24, (size >> 16) & 255, (size >> 8) & 255, size & 255])]);
        const head = Buffer.alloc(6); head.writeUInt16BE(msg.flowId, 0); head.writeUInt32BE(3, 2);
        const all = Buffer.concat([head,
          item(new Date('2026-10-06T15:00:00Z'), new Date('2026-10-06T15:10:00Z'), 1000),
          item(new Date('2026-10-06T13:00:00Z'), new Date('2026-10-06T13:05:00Z'), 2000),
          item(new Date('2026-10-06T14:00:00Z'), new Date('2026-10-06T14:30:00Z'), 3000)]);
        socket.write(cameraFrame({ msgId: 0x1205, idBuf, body: all.subarray(0, 40), flowId: cam.flow++, sub: { total: 2, index: 1 } }));
        socket.write(cameraFrame({ msgId: 0x1205, idBuf, body: all.subarray(40), flowId: cam.flow++, sub: { total: 2, index: 2 } }));
      }
    });
  });
  cam.register = () => socket.write(cameraFrame({ msgId: 0x0100, idBuf, body: Buffer.alloc(30), flowId: cam.flow++ }));
  // Posición 0x0200 con el extra 0x2A (estado de sueño): bits = 1 profundo, 2 dormida.
  cam.position = (sleepBits, acc = 0) => {
    const body = Buffer.alloc(28); body.writeUInt32BE(acc ? 1 : 0, 4); body.writeUInt32BE(2170000, 8); body.writeUInt32BE(79920000, 12);
    socket.write(cameraFrame({ msgId: 0x0200, idBuf, body: Buffer.concat([body, Buffer.from([0x2a, 2, 0, sleepBits])]), flowId: cam.flow++ }));
  };
  return cam;
}

// Pasarela SMS falsa (HTTP GET) para el despertar de cámaras.
const smsLog = [];
const smsServer = require('http').createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  smsLog.push({ to: u.searchParams.get('to'), text: u.searchParams.get('text') });
  res.writeHead(200); res.end('OK');
});
smsServer.listen(18627, '127.0.0.1');
const wake = require(`${API}/modules/video/wake`);
Object.assign(wake.timing, { gprsAckMs: 500, gprsWaitMs: 50, probeMs: 500 });

(async () => {
  await sleep(400);

  // ---------- Tramas ----------
  await test('JT808: IMEI de 15 dígitos ida y vuelta', () => {
    const frame = jt808.buildFrame({ msgId: 0x9101, uniqueId: '866496071705407', body: Buffer.from([0x7e, 0x7d, 1]), flowId: 9 });
    const msg = jt808.parseFrame(frame);
    assert.ok(msg.valid); assert.strictEqual(msg.msgId, 0x9101); assert.strictEqual(msg.flowId, 9);
    assert.ok(msg.ids.includes('866496071705407')); assert.deepStrictEqual([...msg.body], [0x7e, 0x7d, 1]);
    assert.strictEqual(frame.subarray(1, -1).indexOf(0x7e), -1, '7E escapado');
  });
  await test('JT808 2019: id de 10 bytes', () => {
    const msg = jt808.parseFrame(jt808.buildFrame({ msgId: 0x9102, uniqueId: '12345678901234567890', version: 2019, flowId: 1 }));
    assert.ok(msg.valid); assert.strictEqual(msg.version, 2019); assert.strictEqual(msg.idBuf.length, 10);
  });
  await test('0x9101 en vivo: servidor, puerto, canal, audio+video, subflujo', () => {
    const body = cmd.liveRequest({ host: '1.2.3.4', port: 6025, channel: 2, type: 'av', stream: 'sub' });
    assert.strictEqual(body[0], 7); assert.strictEqual(body.subarray(1, 8).toString(), '1.2.3.4');
    assert.strictEqual(body.readUInt16BE(8), 6025); assert.deepStrictEqual([...body.subarray(12)], [2, 0, 1]);
  });
  await test('0x9201 grabación: horas en BCD con la zona horaria', () => {
    const body = cmd.playbackRequest({ host: 'a', port: 1, channel: 1, from: new Date('2026-10-06T15:00:00Z'), to: new Date('2026-10-06T15:10:00Z'), tz: -300 });
    const times = body.subarray(-12).toString('hex');
    assert.strictEqual(times, '261006100000261006101000');
  });
  await test('despertar: 0x2A dice si la cámara duerme; 0x8103/0x8106/0x0104 y WAKEUP', () => {
    const base = Buffer.alloc(28); base.writeUInt32BE(1, 4);
    assert.deepStrictEqual(cmd.sleepState(Buffer.concat([base, Buffer.from([0x2a, 2, 0, 2])])), { state: 'sleep', ignition: true });
    assert.strictEqual(cmd.sleepState(Buffer.concat([base, Buffer.from([0x2a, 2, 0, 1])])).state, 'deep');
    assert.strictEqual(cmd.sleepState(Buffer.concat([base, Buffer.from([0x30, 1, 9, 0x2a, 2, 0, 0])])).state, 'awake');
    assert.strictEqual(cmd.sleepState(base).state, null);
    assert.strictEqual(cmd.queryParams([0x7c]).toString('hex'), '010000007c');
    const value = cmd.wakeModeWithManual(Buffer.from([0x01, 0x02, 0x7f]));
    assert.strictEqual(value.length, 20); assert.strictEqual(value[0], 0x05); assert.strictEqual(value[1], 0x02); assert.strictEqual(value[2], 0x7f);
    assert.deepStrictEqual(cmd.parseWakeMode(value), { conditional: true, timed: false, manual: true, raw: value.toString('hex') });
    const body = cmd.setParams([{ id: 0x7c, value }]);
    assert.strictEqual(body.toString('hex').slice(0, 12), '010000007c14');
    const resp = cmd.parseParamsResponse(Buffer.concat([Buffer.from([0, 9, 1, 0, 0, 0, 0x7c, 20]), value]));
    assert.strictEqual(resp.replyTo, 9); assert.strictEqual(resp.params[0].id, 0x7c); assert.strictEqual(resp.params[0].value.toString('hex'), value.toString('hex'));
    assert.strictEqual(cmd.wakeSms(10), 'WAKEUP10'); assert.strictEqual(cmd.wakeSms(0), 'WAKEUP0'); assert.strictEqual(cmd.wakeSms(99999), 'WAKEUP65535');
    assert.ok(wake.unreachable({ status: 504, message: 'no respondió' })); assert.ok(!wake.unreachable({ status: 409, message: 'La cámara rechazó el pedido' }));
    assert.strictEqual(profiles.resolve({ model: 'ST600', attributes: { 'video.wake': 'true', 'video.wakeMinutes': '5' } }).wake.minutes, 5);
    assert.strictEqual(profiles.resolve({ model: 'ST600', attributes: {} }).wake.enabled, false);
  });
  await test('reloj de la cámara: se deduce su zona horaria de la hora de la posición', () => {
    const now = Date.parse('2026-10-12T05:58:30Z');
    const body = (offsetMin, late = 0) => { const b = Buffer.alloc(28); jt808.bcdTime(new Date(now - late), offsetMin).copy(b, 22); return b; };
    assert.strictEqual(cmd.clockOffset(body(480), now), 480, 'GMT+8');
    assert.strictEqual(cmd.clockOffset(body(-300), now), -300, 'Ecuador');
    assert.strictEqual(cmd.clockOffset(body(0, 40000), now), 0, 'unos segundos de atraso');
    assert.strictEqual(cmd.clockOffset(body(0, 7 * 60000), now), null, 'posición vieja');
    assert.strictEqual(cmd.clockOffset(Buffer.alloc(28), now), null, 'sin hora');
  });
  await test('hora de la cámara: diferencia fija con UTC (lista mundial) y zonas IANA antiguas', () => {
    assert.strictEqual(profiles.tzOffsetMinutes(new Date(), '+08:00'), 480);
    assert.strictEqual(profiles.tzOffsetMinutes(new Date(), '-05:00'), -300);
    assert.strictEqual(profiles.tzOffsetMinutes(new Date(), '+05:45'), 345);
    assert.strictEqual(profiles.tzOffsetMinutes(new Date('2026-01-10T00:00:00Z'), 'Asia/Shanghai'), 480);
    assert.strictEqual(profiles.resolve({ model: 'X', attributes: { 'video.timezone': 'UTC+8' } }).timezone, '+08:00');
    assert.strictEqual(profiles.resolve({ model: 'X', attributes: { 'video.timezone': '+15:00' } }).timezone, '');
  });
  await test('JT1078: paquetes partidos se vuelven a unir', () => {
    const data = Buffer.alloc(3000, 7);
    const pk = buildPackets({ simBuf: jt808.encodeId('8600', false), channel: 1, payloadType: 98, dataType: 0, timestamp: 5, data });
    assert.ok(pk.length > 2);
    const { packets } = readPackets(Buffer.concat(pk));
    assert.strictEqual(packets.length, pk.length); assert.strictEqual(packets[0].channel, 1); assert.ok(packets[0].ids.includes('8600'));
  });

  await test('JT1078: si se pierde un paquete, ese cuadro y los que dependen de él no se entregan hasta el siguiente I', () => {
    const { FrameAssembler } = require(`${API}/modules/video/jt1078`);
    const sim = jt808.encodeId('8600', false);
    // GOP de 10 cuadros (1 I + 9 P), cada uno en 3 paquetes; audio entre cuadros.
    const stream = (shared, loseAt = null) => {
      let seq = 0; let audioSeq = 0; const out = [];
      for (let f = 0; f < 60; f += 1) {
        const key = f % 10 === 0;
        const pk = buildPackets({ simBuf: sim, channel: 1, payloadType: 98, dataType: key ? 0 : 1, timestamp: f * 40, data: Buffer.alloc(2500, f), sequenceStart: seq, maxBody: 900 });
        seq += pk.length;
        pk.forEach((p, i) => { if (!(f === loseAt && i === 1)) out.push(p); });
        const a = buildPackets({ simBuf: sim, channel: 1, payloadType: 6, dataType: 3, timestamp: f * 40, data: Buffer.alloc(160, 1), sequenceStart: shared ? seq : audioSeq });
        if (shared) seq += 1; else audioSeq += 1;
        out.push(...a);
      }
      const { packets } = readPackets(Buffer.concat(out));
      const got = [];
      const asm = new FrameAssembler((fr) => { if (fr.kind === 'video') got.push(fr.data[0]); });
      packets.forEach((p) => asm.push(p));
      return { got, asm };
    };
    for (const shared of [true, false]) {
      let r = stream(shared);
      assert.strictEqual(r.got.length, 60, `sin pérdidas llegan todos (numeración ${shared ? 'común' : 'por tipo'})`);
      // Se pierde el paquete del medio del cuadro 33 (P): se pierden 33..39 y sigue en el I del 40.
      r = stream(shared, 33);
      assert.deepStrictEqual(r.got.filter((n) => n >= 30 && n < 42), [30, 31, 32, 40, 41]);
      assert.strictEqual(r.got.length, 53); assert.strictEqual(r.asm.dropped, 7);
    }
    // Equipo que no numera bien (siempre 0): no se descarta nada por eso.
    const asm = new FrameAssembler(() => {}); let n = 0; asm.onFrame = (fr) => { if (fr.kind === 'video') n += 1; };
    for (let f = 0; f < 40; f += 1) {
      const { packets } = readPackets(Buffer.concat(buildPackets({ simBuf: sim, channel: 1, payloadType: 98, dataType: f % 10 ? 1 : 0, timestamp: f, data: Buffer.alloc(2000, 1), sequenceStart: 0, maxBody: 900 })));
      packets.forEach((p) => { p.sequence = 0; asm.push(p); });
    }
    assert.strictEqual(n, 40);
  });

  // ---------- Perfiles ----------
  await test('perfiles: el modelo elige la forma de conexión', () => {
    assert.ok(profiles.matches('JC*, JIMI*', 'jc450'));
    assert.ok(!profiles.matches('ST600*', 'ST6'));
    assert.strictEqual(profiles.resolve({ model: 'ST600-4G', attributes: {} }).mode, 'gateway');
    const jimi = profiles.resolve({ model: 'Jimi JC450', attributes: { 'video.model': 'JC450' } });
    assert.strictEqual(jimi.mode, 'traccar'); assert.strictEqual(jimi.channels, 4, 'sin canales en el vehículo: 4');
    assert.strictEqual(profiles.resolve({ model: 'X', attributes: { 'video.channels': '8', 'video.mode': 'gateway' } }).channels, 8);
    const named = profiles.resolve({ model: 'X', attributes: { 'video.channels': 3, 'video.channelNames': '["Frontal","Cabina"]' } });
    assert.deepStrictEqual(named.channelNames, ['Frontal', 'Cabina', 'Canal 3']);
    assert.deepStrictEqual(profiles.channelNamesOf('Frente, Atrás', 2), ['Frente', 'Atrás']);
    assert.strictEqual(profiles.resolve({ model: 'X', attributes: {} }, null).channels, 4);
    assert.strictEqual(profiles.resolve({ model: 'X', attributes: {} }).mode, 'auto');
  });
  await test('perfiles: «Perfil de video» elegido en el dispositivo manda sobre el modelo', () => {
    const elegido = profiles.resolve({ model: 'Jimi IoT JC450', attributes: { 'video.profile': 'st600' } });
    assert.strictEqual(elegido.profileId, 'st600'); assert.strictEqual(elegido.mode, 'gateway'); assert.strictEqual(elegido.profileChosen, true);
    const porModelo = profiles.resolve({ model: 'Jimi IoT JC450', attributes: { 'video.profile': 'no-existe' } });
    assert.strictEqual(porModelo.profileId, 'jimi'); assert.strictEqual(porModelo.profileChosen, false);
  });
  await test('perfiles: solo el admin los ve y cambia', async () => {
    assert.strictEqual((await call('GET', '/video/profiles', { cookie: JUAN })).status, 403);
    let r = await call('PUT', '/video/profiles', { cookie: ADMIN, body: { defaults: { mode: 'x', channels: 99 }, models: [{ label: 'Mi cámara', match: 'MDVR*', mode: 'gateway', channels: 8 }, ...profiles.DEFAULTS.models] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.defaults.mode, 'auto'); assert.ok(!('channels' in r.body.defaults), 'los canales ya no van en el perfil');
    assert.ok(!('channels' in r.body.models[0]));
    r = await call('PUT', '/video/profiles', { cookie: ADMIN, body: { models: [{ label: '', match: 'x' }] } });
    assert.strictEqual(r.status, 400);
  });
  await test('perfiles: se recuerdan ya leídos, pero un cambio en la base se nota al instante', () => {
    const db = require(`${API}/database/database`);
    const a = profiles.getAll();
    assert.strictEqual(profiles.getAll(), a, 'misma lectura: no se vuelve a armar');
    const saved = db.prepare("SELECT value FROM settings WHERE key = 'video.profiles'").get().value;
    const changed = JSON.parse(saved); changed.models[0].mode = 'traccar';
    db.prepare("UPDATE settings SET value = ? WHERE key = 'video.profiles'").run(JSON.stringify(changed));
    assert.strictEqual(profiles.resolve({ model: 'MDVR-8', attributes: {} }).mode, 'traccar');
    db.prepare("UPDATE settings SET value = ? WHERE key = 'video.profiles'").run(saved);
    assert.strictEqual(profiles.resolve({ model: 'MDVR-8', attributes: {} }).mode, 'gateway');
  });
  await test('JT1078 y JT808: identificadores en caché y tramas con 7E/7D', () => {
    const sim = jt808.encodeId('013800138000', false);
    const { packets } = readPackets(Buffer.concat(buildPackets({ simBuf: sim, channel: 2, payloadType: 98, dataType: 0, timestamp: 1, data: Buffer.alloc(10, 1) })));
    assert.deepStrictEqual(packets[0].ids, packets[0].ids, 'mismo resultado');
    assert.ok(packets[0].ids.includes('13800138000'));
    assert.ok(!('ids' in { ...packets[0] }), 'los ids no se copian con cada cuadro');
    const body = Buffer.from([0x7e, 0x7d, 0x01, 0x02, 0x7e]);
    const msg = jt808.parseFrame(jt808.buildFrame({ msgId: 0x0200, uniqueId: '8600', body, flowId: 9 }));
    assert.ok(msg.valid); assert.deepStrictEqual([...msg.body], [...body]); assert.strictEqual(msg.uniqueId, '000000008600');
  });
  await test('perfiles: la lista corta la ve cualquier usuario con sesión', async () => {
    assert.strictEqual((await call('GET', '/video/profiles/list')).status, 401);
    const r = await call('GET', '/video/profiles/list', { cookie: JUAN });
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.models.some((m) => m.label === 'Mi cámara' && m.mode === 'gateway'));
    // Lo que el dispositivo muestra como «Según el perfil»; los comandos solo como cantidad.
    const at603 = r.body.models.find((m) => m.id === 'at603');
    assert.ok(at603); assert.strictEqual(at603.mode, 'gateway'); assert.strictEqual(at603.setupCount, 1); assert.ok(!('setup' in at603));
    assert.ok(r.body.models.every((m) => 'stream' in m && 'talkChannel' in m && 'timezone' in m));
  });
  await test('perfiles del gerente: propios, sin tocar los del admin; usuarios normales no entran', async () => {
    const GERENTE = 'JSESSIONID=gerente';
    fake.access[7] = [20];
    let r = await call('GET', '/video/profiles', { cookie: JUAN }); assert.strictEqual(r.status, 403);
    r = await call('GET', '/video/status', { cookie: JUAN }); assert.strictEqual(r.status, 403);
    r = await call('GET', '/video/profiles', { cookie: GERENTE });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.inherited, true, 'empieza con los del admin');
    const mine = [...r.body.models, { label: 'Mi MDVR', match: 'XMDVR*', mode: 'gateway', talkChannel: 36 }];
    r = await call('PUT', '/video/profiles', { cookie: GERENTE, body: { defaults: r.body.defaults, models: mine } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.inherited, false);
    assert.ok(r.body.models.some((m) => m.label === 'Mi MDVR'));
    r = await call('GET', '/video/profiles', { cookie: ADMIN });
    assert.ok(!r.body.models.some((m) => m.label === 'Mi MDVR'), 'los del admin no cambian');
    // Su vehículo usa sus perfiles; los demás, los del admin.
    await require(`${API}/modules/video/owners`).ready();
    fake.devices[20].model = 'XMDVR-8';
    const own = profiles.resolve(fake.devices[20]);
    assert.strictEqual(own.profileLabel, 'Mi MDVR'); assert.strictEqual(own.talkChannel, 36);
    assert.strictEqual(profiles.resolve({ id: 99, model: 'XMDVR-8', attributes: {} }).profileLabel, 'General');
    r = await call('GET', '/video/profiles/list?deviceId=20', { cookie: ADMIN });
    assert.ok(r.body.models.some((m) => m.label === 'Mi MDVR'), 'la ficha del vehículo muestra los perfiles de su gerente');
    // Estado: solo sus cámaras, sin datos del servidor.
    r = await call('GET', '/video/status', { cookie: GERENTE });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.limited, true); assert.ok(!r.body.cloud.disk && !r.body.config.mediaPort);
    delete fake.devices[20].model; delete fake.access[7];
  });
  await test('perfiles: AT603 de fábrica con hora, canal para conversar y comandos (el vehículo puede cambiarlos)', async () => {
    const at = profiles.resolve({ model: 'AT603', attributes: {} });
    assert.strictEqual(at.profileId, 'at603'); assert.strictEqual(at.mode, 'gateway'); assert.strictEqual(at.talkChannel, 1);
    assert.strictEqual(at.timezone, ''); assert.strictEqual(at.setup.length, 1); assert.ok(at.setup[0].startsWith('CONFIGS,@DMSSW'));
    const own = profiles.resolve({ model: 'AT603', attributes: { 'video.talkChannel': '36', 'video.timezone': 'Asia/Shanghai' } });
    assert.strictEqual(own.talkChannel, 36); assert.strictEqual(own.timezone, 'Asia/Shanghai');
    assert.strictEqual(profiles.resolve({ model: 'AT603', attributes: { 'video.timezone': 'No/Existe' } }).timezone, '');
    // Guardar: zona y canal se validan; comandos con tildes o vacíos se descartan.
    const models = (await call('GET', '/video/profiles', { cookie: ADMIN })).body.models;
    const edited = models.map((m) => (m.id === 'at603' ? { ...m, timezone: 'Asia/Shanghai', talkChannel: 36, setup: 'VOLUME,3\n\nVolumen ñ\nDMSVSP,0' } : m));
    let r = await call('PUT', '/video/profiles', { cookie: ADMIN, body: { models: edited } });
    const saved = r.body.models.find((m) => m.id === 'at603');
    assert.strictEqual(saved.timezone, 'Asia/Shanghai'); assert.strictEqual(saved.talkChannel, 36); assert.deepStrictEqual(saved.setup, ['VOLUME,3', 'DMSVSP,0']);
    // Borrar el de fábrica: no vuelve a aparecer.
    r = await call('PUT', '/video/profiles', { cookie: ADMIN, body: { models: models.filter((m) => m.id !== 'at603') } });
    assert.ok(!r.body.models.some((m) => m.id === 'at603'));
    assert.ok(!(await call('GET', '/video/profiles', { cookie: ADMIN })).body.models.some((m) => m.id === 'at603'));
    // Lo restauro para las pruebas que siguen.
    r = await call('PUT', '/video/profiles', { cookie: ADMIN, body: { models } });
    assert.ok(r.body.models.some((m) => m.id === 'at603'));
  });

  // ---------- API ----------
  await test('video: sin sesión 401, vehículo ajeno 404', async () => {
    assert.strictEqual((await call('POST', '/video/devices/10/live', { body: { channel: 1 } })).status, 401);
    assert.strictEqual((await call('POST', '/video/devices/20/live', { cookie: JUAN, body: { channel: 1 } })).status, 404);
    assert.strictEqual((await call('GET', '/video/devices/20', { cookie: JUAN })).status, 404);
  });
  await test('video: canal fuera de rango 400', async () => {
    const r = await call('POST', '/video/devices/10/live', { cookie: JUAN, body: { channel: 9 } });
    assert.strictEqual(r.status, hasFfmpeg ? 400 : 503);
  });
  await test('modelo «JC450» en Traccar: avisa cómo arreglarlo', async () => {
    if (!hasFfmpeg) return;
    fake.devices[10].model = 'JC450';
    const info = await call('GET', '/video/devices/10', { cookie: JUAN });
    assert.ok(info.body.warnings.some((w) => w.includes('Jimi IoT JC450')));
    const r = await call('POST', '/video/devices/10/live', { cookie: JUAN, body: { channel: 1 } });
    assert.strictEqual(r.status, 409); assert.ok(r.body.error.includes('Jimi IoT JC450'));
    fake.devices[10].model = 'Jimi IoT JC450'; fake.devices[10].attributes['video.model'] = 'JC450';
    const ok = await call('GET', '/video/devices/10', { cookie: JUAN });
    assert.strictEqual(ok.body.profile, 'Jimi IoT (JC400, JC450, JC181…)'); assert.strictEqual(ok.body.channels, fake.devices[10].attributes['video.channels'] ? Number(fake.devices[10].attributes['video.channels']) : 4); assert.deepStrictEqual(ok.body.warnings, []);
  });

  let live;
  await test('en vivo por Traccar: comando «custom» con la trama 0x9101', async () => {
    if (!hasFfmpeg) return;
    const before = fake.commands.length;
    const r = await call('POST', '/video/devices/10/live', { cookie: JUAN, body: { channel: 1 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    live = r.body; assert.strictEqual(live.status, 'waiting'); assert.ok(live.token);
    assert.strictEqual(fake.commands.length, before + 1);
    assert.strictEqual(fake.commands[before].type, 'custom'); assert.strictEqual(fake.commands[before].deviceId, 10);
    const msg = lastCommand();
    assert.strictEqual(msg.msgId, 0x9101); assert.ok(msg.ids.includes('8600'));
    assert.strictEqual(msg.body.readUInt16BE(10), 18625); assert.strictEqual(msg.body[13], 0, 'audio y video');
  });
  await test('otro usuario ve el MISMO video (no pide dos veces a la cámara)', async () => {
    if (!hasFfmpeg) return;
    const before = fake.commands.length;
    const r = await call('POST', '/video/devices/10/live', { cookie: ADMIN, body: { channel: 1 } });
    assert.strictEqual(r.body.id, live.id); assert.notStrictEqual(r.body.token, live.token);
    assert.strictEqual(fake.commands.length, before);
  });
  await test('HLS: token falso 404; sesión ajena 404', async () => {
    if (!hasFfmpeg) return;
    assert.strictEqual((await call('GET', `/video/hls/${live.id}/${'0'.repeat(32)}/index.m3u8`)).status, 404);
    assert.strictEqual((await call('GET', `/video/hls/${live.id}/${live.token}/../../x`)).status, 404);
    fake.sessions['JSESSIONID=ana'] = 6; fake.access[6] = [];
    assert.strictEqual((await call('POST', `/video/sessions/${live.id}/keepalive`, { cookie: 'JSESSIONID=ana' })).status, 404);
  });
  await test('cámara simulada: video H.264 + audio G.711 → HLS con audio AAC', async () => {
    if (!hasFfmpeg) return;
    const h264 = path.join(TMP, 't.h264'); const alaw = path.join(TMP, 't.alaw');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-t', '5', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-profile:v', 'baseline', '-g', '15', '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', h264]);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=8000', '-t', '5', '-ac', '1', '-f', 'alaw', alaw]);
    const nals = splitNals(fs.readFileSync(h264)); const frames = []; let cur = [];
    for (const n of nals) { cur.push(n); const t = n[0] & 0x1f; if (t === 1 || t === 5) { frames.push({ key: t === 5, data: Buffer.concat(cur.flatMap((x) => [Buffer.from([0, 0, 0, 1]), x])) }); cur = []; } }
    const audio = fs.readFileSync(alaw); const sim = jt808.encodeId('8600', false);
    const sock = net.connect(18625, '127.0.0.1'); let seq = 0;
    for (let i = 0; i < frames.length; i += 1) {
      const ts = 500000 + Math.round((i * 1000) / 15);
      for (const p of buildPackets({ simBuf: sim, channel: 1, payloadType: 98, dataType: frames[i].key ? 0 : 1, timestamp: ts, data: frames[i].data, sequenceStart: seq })) { sock.write(p); seq += 1; }
      const a = audio.subarray(Math.round((i * 8000) / 15), Math.round(((i + 1) * 8000) / 15));
      if (a.length % 2 === 0) for (const p of buildPackets({ simBuf: sim, channel: 1, payloadType: 6, dataType: 3, timestamp: ts, data: Buffer.concat([Buffer.from([0, 1, a.length / 2, 0]), a]), sequenceStart: seq })) { sock.write(p); seq += 1; }
      if (i % 5 === 0) await sleep(20);
    }
    let r;
    for (let i = 0; i < 40; i += 1) {
      await sleep(250);
      r = await call('POST', `/video/sessions/${live.id}/keepalive`, { cookie: JUAN });
      if (r.body.status === 'streaming') break;
    }
    assert.strictEqual(r.body.status, 'streaming', JSON.stringify(r.body));
    assert.strictEqual(r.body.audio, true); assert.strictEqual(r.body.videoCodec, 'h264'); assert.strictEqual(r.body.audioCodec, 'g711a');
    const pl = await call('GET', `/video/hls/${live.id}/${r.body.token}/index.m3u8`);
    assert.strictEqual(pl.status, 200); assert.ok(pl.headers.get('content-type').includes('mpegurl'));
    const seg = String(pl.body).split('\n').find((l) => l.endsWith('.ts'));
    const ts = await call('GET', `/video/hls/${live.id}/${r.body.token}/${seg}`);
    assert.strictEqual(ts.status, 200);
    fs.writeFileSync(path.join(TMP, 'seg.ts'), ts.raw);
    const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', path.join(TMP, 'seg.ts')]).toString();
    assert.ok(probe.includes('h264') && probe.includes('aac'), probe);
    sock.destroy();
  });
  await test('cerrar: el video sigue para el otro; al salir el último se apaga la cámara', async () => {
    if (!hasFfmpeg) return;
    await call('DELETE', `/video/sessions/${live.id}`, { cookie: JUAN });
    let r = await call('GET', `/video/sessions/${live.id}`, { cookie: ADMIN });
    assert.notStrictEqual(r.body.status, 'ended');
    const before = fake.commands.length;
    await call('DELETE', `/video/sessions/${live.id}`, { cookie: ADMIN });
    await sleep(200);
    assert.strictEqual(fake.commands.length, before + 1);
    const msg = lastCommand(); assert.strictEqual(msg.msgId, 0x9102); assert.deepStrictEqual([...msg.body.subarray(0, 2)], [1, 0]);
  });
  await test('lista de grabaciones sin pasarela: explica qué falta', async () => {
    const r = await call('GET', '/video/devices/10/files?from=2026-10-06T00:00:00Z&to=2026-10-07T00:00:00Z', { cookie: JUAN });
    assert.strictEqual(r.status, 409); assert.ok(r.body.error.includes('pasarela'));
  });

  // ---------- Pasarela (cámaras con 2 servidores) ----------
  delete fake.devices[10].attributes['video.model']; fake.devices[10].model = 'ST600';
  const cam = fakeCamera('8600');
  await test('pasarela: la cámara se registra y recibe su código', async () => {
    cam.register(); await sleep(300);
    assert.ok(cam.received.some((m) => m.msgId === 0x8100));
    const r = await call('GET', '/video/devices/10', { cookie: JUAN });
    assert.strictEqual(r.body.gatewayConnected, true); assert.strictEqual(r.body.via, 'gateway'); assert.strictEqual(r.body.fileList, true);
    const st = await call('GET', '/video/status', { cookie: ADMIN });
    assert.strictEqual(st.status, 200); assert.ok(st.body.gateway[0].ids.includes('8600'));
  });
  await test('pasarela: lista de grabaciones (en 2 partes, ordenada, hora local)', async () => {
    const r = await call('GET', '/video/devices/10/files?from=2026-10-06T05:00:00Z&to=2026-10-07T05:00:00Z&channel=1', { cookie: JUAN });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.files.length, 3);
    assert.deepStrictEqual(r.body.files.map((f) => f.start), ['2026-10-06T13:00:00.000Z', '2026-10-06T14:00:00.000Z', '2026-10-06T15:00:00.000Z']);
    assert.strictEqual(r.body.files[2].size, 1000);
    const q = cam.received.find((m) => m.msgId === 0x9205);
    assert.strictEqual(q.body.subarray(1, 7).toString('hex'), '261006000000');
  });
  await test('pasarela: la lista se pide con la hora del reloj de la cámara (visto en su posición)', async () => {
    const t = Date.now(); const body = Buffer.alloc(28); jt808.bcdTime(new Date(t), 480).copy(body, 22);
    cam.socket.write(cameraFrame({ msgId: 0x0200, idBuf: jt808.encodeId('8600', false), body, flowId: cam.flow++ }));
    await sleep(200);
    const st = await call('GET', '/video/status', { cookie: ADMIN });
    assert.strictEqual(st.body.gateway[0].clockOffset, 480);
    const r = await call('GET', '/video/devices/10/files?from=2026-10-06T05:00:00Z&to=2026-10-07T05:00:00Z&channel=2', { cookie: JUAN });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    // 05:00→05:00 UTC = 13:00→13:00 en la cámara: se pide en 2 días.
    const q = cam.received.filter((m) => m.msgId === 0x9205).slice(-2)[0];
    assert.strictEqual(q.body.subarray(1, 7).toString('hex'), '261006130000', 'GMT+8');
    // La cámara falsa escribe sus horas en UTC-5: leídas como UTC+8 quedan 13 h antes.
    assert.strictEqual(r.body.files[0].start, '2026-10-06T00:00:00.000Z');
    gwSessions.forEach((x) => { x.clockOffset = null; });
  });
  await test('pasarela: la lista de la SD se pide día por día del reloj de la cámara', async () => {
    gwSessions.forEach((x) => { x.clockOffset = 480; });
    const before = cam.received.filter((m) => m.msgId === 0x9205).length;
    // 15:00–17:00 UTC = 23:00–01:00 en la cámara (UTC+8): pasa su medianoche.
    const r = await call('GET', '/video/devices/10/files?from=2026-10-06T15:00:00Z&to=2026-10-06T17:00:00Z&channel=3', { cookie: JUAN });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const asks = cam.received.filter((m) => m.msgId === 0x9205).slice(before).map((m) => m.body.subarray(1, 13).toString('hex'));
    assert.deepStrictEqual(asks, ['261006230000261006235959', '261007000000261007010000']);
    assert.strictEqual(r.body.files.length, 3, 'las grabaciones repetidas en las 2 respuestas se juntan');
    gwSessions.forEach((x) => { x.clockOffset = null; });
  });
  let play;
  await test('pasarela: reproducir grabación y controlar (pausa, 4x, saltar)', async () => {
    if (!hasFfmpeg) return;
    const before = fake.commands.length;
    let r = await call('POST', '/video/devices/10/playback', { cookie: JUAN, body: { channel: 1, from: '2026-10-06T14:00:00Z', to: '2026-10-06T14:30:00Z' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); play = r.body;
    assert.strictEqual(fake.commands.length, before, 'no pasa por Traccar');
    assert.ok(cam.received.some((m) => m.msgId === 0x9201));
    r = await call('POST', `/video/sessions/${play.id}/control`, { cookie: JUAN, body: { action: 'pause' } });
    assert.strictEqual(r.status, 200);
    r = await call('POST', `/video/sessions/${play.id}/control`, { cookie: JUAN, body: { action: 'forward', speed: 4 } });
    assert.strictEqual(r.body.meta.speed, 4);
    const fwd = cam.received.filter((m) => m.msgId === 0x9202).pop(); assert.deepStrictEqual([...fwd.body.subarray(0, 3)], [1, 3, 3]);
    r = await call('POST', `/video/sessions/${play.id}/control`, { cookie: JUAN, body: { action: 'seek', at: '2026-10-07T00:00:00Z' } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', `/video/sessions/${play.id}/control`, { cookie: JUAN, body: { action: 'seek', at: '2026-10-06T14:10:00Z' } });
    assert.strictEqual(r.status, 200);
  });
  await test('pasarela: «reproducir» contestado con la lista 0x1205 (como la norma) también vale', async () => {
    if (!hasFfmpeg) return;
    cam.playbackReply = 'list';
    const r = await call('POST', '/video/devices/10/playback', { cookie: JUAN, body: { channel: 3, from: '2026-10-06T14:00:00Z', to: '2026-10-06T14:20:00Z' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.ok(r.body.id);
    await call('DELETE', `/video/sessions/${r.body.id}`, { cookie: JUAN });
    // Lista vacía: la cámara no tiene nada en ese período (se avisa al tiro, sin esperar video).
    cam.playbackFiles = 0;
    const empty = await call('POST', '/video/devices/10/playback', { cookie: JUAN, body: { channel: 3, from: '2026-10-06T15:00:00Z', to: '2026-10-06T15:20:00Z' } });
    cam.playbackReply = null; cam.playbackFiles = undefined;
    assert.strictEqual(empty.status, 404); assert.ok(empty.body.error.includes('no tiene grabaciones'));
  });
  await test('pasarela: la cámara avisa falla de la memoria SD (extras 0x14 / 0x17) y se explica', async () => {
    if (!hasFfmpeg) return;
    const extra = (id, buf) => Buffer.concat([Buffer.from([id, buf.length]), buf]);
    const pos = (x14, x17) => {
      const body = Buffer.alloc(28); body.writeUInt32BE(1, 4);
      const a = Buffer.alloc(4); a.writeUInt32BE(x14, 0); const b = Buffer.alloc(2); b.writeUInt16BE(x17, 0);
      const lost = Buffer.alloc(4); lost.writeUInt32BE(0b100, 0);
      return Buffer.concat([body, extra(0x14, a), extra(0x15, lost), extra(0x17, b)]);
    };
    const parsed = cmd.videoAlarms(pos(0x04, 0x0001));
    assert.strictEqual(parsed.storageFault, true); assert.deepStrictEqual(parsed.lostChannels, [3]);
    assert.strictEqual(cmd.videoAlarms(pos(0, 0)).storageFault, false);
    cam.socket.write(cameraFrame({ msgId: 0x0200, idBuf: jt808.encodeId('8600', false), body: pos(0x04, 0x0001), flowId: cam.flow++ }));
    await sleep(200);
    let r = await call('GET', '/video/devices/10', { cookie: JUAN });
    assert.strictEqual(r.body.health.storageFault, true, JSON.stringify(r.body.health)); assert.deepStrictEqual(r.body.health.lostChannels, [3]);
    cam.playbackReply = 'list'; cam.playbackFiles = 0;
    r = await call('POST', '/video/devices/10/playback', { cookie: JUAN, body: { channel: 3, from: '2026-10-06T16:00:00Z', to: '2026-10-06T16:20:00Z' } });
    cam.playbackReply = null; cam.playbackFiles = undefined;
    assert.strictEqual(r.status, 404); assert.ok(r.body.error.includes('falla en su memoria SD'), r.body.error);
    // Vuelve a estar bien: el aviso desaparece.
    cam.socket.write(cameraFrame({ msgId: 0x0200, idBuf: jt808.encodeId('8600', false), body: pos(0, 0), flowId: cam.flow++ }));
    await sleep(200);
    r = await call('GET', '/video/devices/10', { cookie: JUAN });
    assert.strictEqual(r.body.health.storageFault, false);
  });
  await test('pasarela: si la cámara rechaza, se avisa', async () => {
    if (!hasFfmpeg) return;
    cam.answer = 2;
    const r = await call('POST', '/video/devices/10/live', { cookie: JUAN, body: { channel: 2 } });
    assert.strictEqual(r.status, 409); assert.ok(r.body.error.includes('rechazó'));
    cam.answer = 0;
  });
  await test('pasarela: si la cámara no contesta, dice si está en reposo o si la conexión quedó colgada', async () => {
    if (!hasFfmpeg) return;
    const s = [...gwSessions.values()][0]; assert.ok(s);
    const saved = { lastSeen: s.lastSeen, sleep: s.sleep, ignition: s.ignition };
    Object.assign(s, { lastSeen: Date.now(), sleep: 'awake', ignition: true });
    let e = s.timeoutError(); assert.strictEqual(e.status, 504); assert.strictEqual(e.reason, null); assert.ok(wake.unreachable(e));
    Object.assign(s, { sleep: null, ignition: false });
    e = s.timeoutError(); assert.strictEqual(e.reason, 'asleep'); assert.ok(e.message.includes('reposo')); assert.ok(wake.unreachable(e));
    Object.assign(s, { lastSeen: Date.now() - 7 * 60_000 });
    e = s.timeoutError(); assert.strictEqual(e.reason, 'stale'); assert.ok(e.message.includes('hace 7 min'));
    Object.assign(s, saved);
  });
  await test('comando de texto por GPRS: va como 0x8300 por la pasarela y trae la respuesta', async () => {
    cam.textReply = 'DMSSW:DMS ON,ADS ON';
    const before = fake.commands.length;
    let r = await call('POST', '/video/devices/10/text', { cookie: JUAN, body: { text: 'CONFIGS,@DMSSW,DMS,ON@DMSSW,ADS,ON' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.via, 'gateway'); assert.strictEqual(r.body.reply, 'DMSSW:DMS ON,ADS ON');
    assert.strictEqual(fake.commands.length, before, 'no pasa por Traccar');
    const m = cam.received.filter((x) => x.msgId === 0x8300).pop();
    assert.strictEqual(m.body[0], 0x01); assert.strictEqual(m.body.subarray(1).toString('latin1'), 'CONFIGS,@DMSSW,DMS,ON@DMSSW,ADS,ON');
    cam.textReply = null;
    r = await call('POST', '/video/devices/10/text', { cookie: JUAN, body: { text: 'VOLUME,3', waitMs: 300 } });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.reply, null);
    r = await call('POST', '/video/devices/10/text', { cookie: JUAN, body: { text: '' } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/video/devices/10/text', { cookie: JUAN, body: { text: 'Volumen ñ' } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/video/devices/10/text', { body: { text: 'VOLUME' } });
    assert.strictEqual(r.status, 401);
  });
  await test('configuración del perfil: manda sus comandos uno tras otro como 0x8300', async () => {
    fake.devices[10].model = 'AT603';
    const before = cam.received.filter((m) => m.msgId === 0x8300).length;
    const savedReply = cam.textReply; cam.textReply = 'SET OK';
    const r = await call('POST', '/video/devices/10/setup', { cookie: JUAN });
    cam.textReply = savedReply;
    fake.devices[10].model = 'ST600';
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.results.length, 1); assert.ok(r.body.results.every((x) => x.ok && x.via === 'gateway'));
    const texts = cam.received.filter((m) => m.msgId === 0x8300).slice(before).map((m) => m.body.subarray(1).toString('latin1'));
    assert.deepStrictEqual(texts, profiles.resolve({ model: 'AT603', attributes: {} }).setup);
    const none = await call('POST', '/video/devices/10/setup', { cookie: JUAN });
    assert.strictEqual(none.status, 400); assert.ok(none.body.error.includes('no tiene comandos'));
  });
  await test('conversar: abre el audio (0x9101 tipo 2), escucha a la cámara y le manda el micrófono en G.711', async () => {
    let r = await call('POST', '/video/devices/10/talk', { cookie: JUAN });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const sid = r.body.id; assert.strictEqual(r.body.status, 'waiting');
    const ask = cam.received.filter((m) => m.msgId === 0x9101).pop();
    assert.strictEqual(ask.body[ask.body.length - 2], 2, 'tipo 2 = intercomunicación');
    // Solo quien la abrió la usa.
    r = await call('GET', `/video/talk/${sid}`, { cookie: ADMIN }); assert.strictEqual(r.status, 200);
    // La cámara se conecta al receptor y manda su micrófono (G.711A con HISI).
    const sim = jt808.encodeId('8600', false);
    const sock = net.connect(18625, '127.0.0.1'); const fromApi = []; sock.on('data', (d) => fromApi.push(d));
    const tone = Buffer.alloc(640); for (let i = 0; i < 320; i += 1) tone.writeInt16LE(Math.round(Math.sin(i / 5) * 8000), i * 2);
    const alaw = g711.encode('g711a', tone);
    const camPacket = (n) => buildPackets({ simBuf: sim, channel: 1, payloadType: 6, dataType: 3, timestamp: 1000 + n * 40, data: Buffer.concat([Buffer.from([0, 1, 0xa0, 0]), alaw]), sequenceStart: n })[0];
    sock.write(camPacket(0)); await sleep(200);
    r = await call('GET', `/video/talk/${sid}`, { cookie: JUAN });
    assert.strictEqual(r.body.status, 'talking'); assert.strictEqual(r.body.codec, 'g711a');
    // El navegador escucha: llega PCM de 16 bits.
    const ctrl = new AbortController();
    const heard = [];
    const listening = fetch(`${B}/video/talk/${sid}/listen`, { headers: { Cookie: JUAN }, signal: ctrl.signal }).then(async (res) => {
      assert.strictEqual(res.headers.get('x-accel-buffering'), 'no');
      const reader = res.body.getReader();
      for (;;) { const { value, done } = await reader.read(); if (done) break; heard.push(Buffer.from(value)); }
    }).catch(() => {});
    await sleep(200); sock.write(camPacket(1)); await sleep(300);
    assert.ok(Buffer.concat(heard).equals(g711.decode('g711a', alaw)), 'se oye lo mismo que mandó la cámara');
    // El micrófono (40 ms × 2) va a la cámara en 2 paquetes de audio con HISI.
    const mic = Buffer.concat([tone, tone]);
    r = await fetch(`${B}/video/talk/${sid}/audio`, { method: 'POST', headers: { Cookie: JUAN, 'Content-Type': 'application/octet-stream' }, body: mic });
    assert.strictEqual(r.status, 200); assert.strictEqual((await r.json()).sent, true);
    await sleep(200);
    const { packets } = readPackets(Buffer.concat(fromApi));
    assert.strictEqual(packets.length, 2);
    assert.strictEqual(packets[0].dataType, 3); assert.strictEqual(packets[0].payloadType, 6); assert.strictEqual(packets[0].channel, 1);
    assert.strictEqual(packets[1].timestamp - packets[0].timestamp, 40);
    assert.strictEqual(packets[0].body.subarray(0, 4).toString('hex'), '0001a000');
    assert.ok(packets[0].body.subarray(4).equals(alaw));
    // Otra conversación con la misma cámara: no (la misma persona recibe la suya).
    r = await call('POST', '/video/devices/10/talk', { cookie: JUAN }); assert.strictEqual(r.body.id, sid);
    // Terminar: 0x9102 «cerrar intercomunicación».
    r = await call('DELETE', `/video/talk/${sid}`, { cookie: JUAN }); assert.strictEqual(r.status, 200);
    await sleep(300);
    const close = cam.received.filter((m) => m.msgId === 0x9102).pop();
    assert.ok(close); assert.strictEqual(close.body[1], 4);
    r = await call('GET', `/video/talk/${sid}`, { cookie: JUAN }); assert.strictEqual(r.body.status, 'ended');
    ctrl.abort(); await listening; sock.destroy();
    r = await call('POST', '/video/devices/10/talk', { body: {} }); assert.strictEqual(r.status, 401);
  });
  await test('conversar: AAC en bloques ADTS se separan bien', () => {
    const frame = (len) => { const f = Buffer.alloc(len); f[0] = 0xff; f[1] = 0xf1; f[2] = 0x6c; f[3] = (len >> 11) & 3; f[4] = (len >> 3) & 0xff; f[5] = (len & 7) << 5; return f; };
    const [frames, rest] = talk.splitAdts(Buffer.concat([frame(20), frame(30), frame(40).subarray(0, 10)]));
    assert.deepStrictEqual(frames.map((f) => f.length), [20, 30]); assert.strictEqual(rest.length, 10);
  });
  await test('pasarela: cámara desconectada con perfil «gateway» → 409', async () => {
    if (play) await call('DELETE', `/video/sessions/${play.id}`, { cookie: JUAN });
    cam.socket.destroy(); await sleep(200);
    const r = await call('POST', '/video/devices/10/live', { cookie: JUAN, body: { channel: 1 } });
    assert.strictEqual(r.status, hasFfmpeg ? 409 : 503);
  });

  // ---------- Despertar cámaras dormidas ----------
  await test('despertar: configuración del SMS (solo admin) y vehículo sin teléfono', async () => {
    let r = await call('GET', '/video/wake-sms', { cookie: JUAN });
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/video/wake-sms', { cookie: ADMIN });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.via, 'off'); assert.strictEqual(r.body.configured, false);
    r = await call('PUT', '/video/wake-sms', { cookie: ADMIN, body: { via: 'http', gateway: { method: 'GET', url: 'http://127.0.0.1:18627/sms?key=SECRETO&to=%NUMBER%&text=%MESSAGE%' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.configured, true); assert.ok(r.body.gateway.url.includes('key=••••'), 'la clave se oculta');
    r = await call('POST', '/video/wake-sms/test', { cookie: ADMIN, body: { phone: '+593 99 000 1111', minutes: 1 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.deepStrictEqual(smsLog.pop(), { to: '+593990001111', text: 'WAKEUP1' });
    // Vehículo sin teléfono: no se puede despertar.
    // %NUMBER_NOPLUS%: el número sin «+» (proveedores como LabsMobile).
    r = await call('PUT', '/video/wake-sms', { cookie: ADMIN, body: { via: 'http', gateway: { method: 'GET', url: 'http://127.0.0.1:18627/sms?key=SECRETO&to=%NUMBER_NOPLUS%&text=%MESSAGE%' } } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.configured, true);
    r = await call('POST', '/video/wake-sms/test', { cookie: ADMIN, body: { phone: '+593 99 000 1111', minutes: 1 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.deepStrictEqual(smsLog.pop(), { to: '593990001111', text: 'WAKEUP1' });
    await call('PUT', '/video/wake-sms', { cookie: ADMIN, body: { via: 'http', gateway: { method: 'GET', url: 'http://127.0.0.1:18627/sms?key=SECRETO&to=%NUMBER%&text=%MESSAGE%' } } });
    // Vehículo sin teléfono ni pasarela de video: no se puede despertar.
    r = await call('POST', '/video/devices/20/wake', { cookie: ADMIN });
    assert.strictEqual(r.status, 409); assert.ok(r.body.error.includes('Teléfono del dispositivo'));
  });
  await test('pasarela SMS: misma configuración en Servidor → Pasarela SMS y comandos por SMS a cualquier GPS', async () => {
    let r = await call('GET', '/sms/settings', { cookie: JUAN }); assert.strictEqual(r.status, 403);
    r = await call('GET', '/sms/settings', { cookie: ADMIN });
    assert.strictEqual(r.body.via, 'http'); assert.strictEqual(r.body.configured, true, 'la de despertar cámaras sigue igual');
    r = await call('GET', '/sms/status', { cookie: JUAN }); assert.deepStrictEqual(r.body, { configured: true, via: 'http' });
    r = await call('POST', '/sms/test', { cookie: ADMIN, body: { phone: '0990002222', text: 'Hola' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.deepStrictEqual(smsLog.pop(), { to: '0990002222', text: 'Hola' });
    fake.devices[10].phone = '+593 99 111 3333';
    r = await call('POST', '/sms/devices/10/send', { cookie: JUAN, body: { text: 'STATUS#' } });
    delete fake.devices[10].phone;
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.via, 'http');
    assert.deepStrictEqual(smsLog.pop(), { to: '+593991113333', text: 'STATUS#' });
    r = await call('POST', '/sms/devices/20/send', { cookie: ADMIN, body: { text: 'STATUS#' } });
    assert.strictEqual(r.status, 400); assert.ok(r.body.error.includes('Número SIM'));
    r = await call('POST', '/sms/devices/10/send', { cookie: JUAN, body: { text: '' } }); assert.strictEqual(r.status, 400);
    r = await call('POST', '/sms/devices/10/send', { body: { text: 'X' } }); assert.strictEqual(r.status, 401);
  });
  let cam2;
  await test('despertar: sin respuesta → SMS WAKEUP10 → la cámara se conecta → se pide el video', async () => {
    if (!hasFfmpeg) return;
    fake.devices[10].phone = '+593991112222'; fake.devices[10].attributes['video.wake'] = 'true';
    const before = smsLog.length;
    let r = await call('POST', '/video/devices/10/live', { cookie: JUAN, body: { channel: 1 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.status, 'waking');
    await sleep(300);
    assert.strictEqual(smsLog.length, before + 1); assert.deepStrictEqual(smsLog[before], { to: '+593991112222', text: 'WAKEUP10' });
    let k = await call('POST', `/video/sessions/${r.body.id}/keepalive`, { cookie: JUAN });
    assert.strictEqual(k.body.status, 'waking'); assert.ok(k.body.note.includes('WAKEUP10'));
    // Un segundo usuario que pide el mismo canal comparte la sesión (no hay otro SMS).
    const again = await call('POST', '/video/devices/10/live', { cookie: JUAN, body: { channel: 1 } });
    assert.strictEqual(again.body.id, r.body.id); assert.strictEqual(smsLog.length, before + 1);
    // La cámara despierta y se conecta a la pasarela.
    cam2 = fakeCamera('8600'); await sleep(100); cam2.register();
    for (let i = 0; i < 30 && k.body.status === 'waking'; i += 1) { await sleep(100); k = await call('POST', `/video/sessions/${r.body.id}/keepalive`, { cookie: JUAN }); }
    assert.strictEqual(k.body.status, 'waiting', JSON.stringify(k.body));
    assert.ok(cam2.received.some((m) => m.msgId === 0x9101), 'se volvió a pedir el video');
    assert.strictEqual(k.body.meta.wake.text, 'WAKEUP10');
    await call('DELETE', `/video/sessions/${r.body.id}`, { cookie: JUAN });
  });
  await test('despertar: estado de sueño de la cámara y «Despertar ahora» (máximo 1 SMS por minuto)', async () => {
    if (!hasFfmpeg) return;
    cam2.position(2, 0); await sleep(200);
    let r = await call('GET', '/video/devices/10', { cookie: JUAN });
    assert.strictEqual(r.body.wake.enabled, true); assert.strictEqual(r.body.wake.phone, true); assert.strictEqual(r.body.wake.smsConfigured, true);
    assert.strictEqual(r.body.wake.sleep.state, 'sleep'); assert.strictEqual(r.body.wake.sleep.ignition, false); assert.strictEqual(r.body.wake.last.text, 'WAKEUP10');
    assert.strictEqual(r.body.wake.gprs, true);
    const before = smsLog.length;
    // Dormida y no hace caso al texto: se prueba por internet y luego va el SMS (máx. 1 por minuto).
    cam2.asleep = true;
    let texts = cam2.received.filter((m) => m.msgId === 0x8300).length;
    r = await call('POST', '/video/devices/10/wake', { cookie: JUAN });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.triedGprs, true);
    assert.strictEqual(r.body.repeated, true); assert.strictEqual(smsLog.length, before);
    assert.strictEqual(cam2.received.filter((m) => m.msgId === 0x8300).length, texts + 1);
    assert.ok(cam2.received.filter((m) => m.msgId === 0x8300).pop().body.toString('latin1').includes('WAKEUP10'));
    wake._lastSent.delete(10);
    r = await call('POST', '/video/devices/10/wake', { cookie: JUAN });
    assert.strictEqual(r.body.repeated, false); assert.strictEqual(smsLog.length, before + 1);
    // Despierta con el texto por internet: no hace falta el SMS.
    cam2.wakesByText = true; texts = smsLog.length;
    r = await call('POST', '/video/devices/10/wake', { cookie: JUAN });
    assert.strictEqual(r.body.via, 'gprs'); assert.strictEqual(r.body.awake, true); assert.strictEqual(smsLog.length, texts);
    assert.strictEqual(cam2.asleep, false);
    cam2.wakesByText = false;
  });
  await test('despertar: al pedir video, primero «WAKEUP» por internet; si despierta, no va SMS', async () => {
    if (!hasFfmpeg) return;
    cam2.asleep = true; cam2.wakesByText = true;
    const before = smsLog.length; wake._lastSent.delete(10);
    const r = await call('POST', '/video/devices/10/live', { cookie: JUAN, body: { channel: 3 } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.status, 'waking');
    let k = r;
    for (let i = 0; i < 150 && k.body.status === 'waking'; i += 1) { await sleep(200); k = await call('POST', `/video/sessions/${r.body.id}/keepalive`, { cookie: JUAN }); }
    assert.strictEqual(k.body.status, 'waiting', JSON.stringify(k.body)); assert.strictEqual(k.body.meta.wake.via, 'gprs');
    assert.strictEqual(smsLog.length, before);
    cam2.wakesByText = false;
    await call('DELETE', `/video/sessions/${r.body.id}`, { cookie: JUAN });
  });
  await test('despertar: activar el «despertar manual» (0x007C bit 2) sin borrar los otros modos', async () => {
    if (!hasFfmpeg) return;
    let r = await call('POST', '/video/devices/10/wake-mode', { cookie: JUAN });
    assert.strictEqual(r.status, 403);
    r = await call('POST', '/video/devices/10/wake-mode', { cookie: ADMIN });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.changed, true); assert.strictEqual(r.body.before.manual, false); assert.strictEqual(r.body.before.conditional, true);
    assert.strictEqual(r.body.after.manual, true); assert.strictEqual(r.body.after.conditional, true);
    const set = cam2.received.filter((m) => m.msgId === 0x8103).pop();
    assert.ok(set); assert.strictEqual(set.body.toString('hex').slice(0, 12), '010000007c14'); assert.strictEqual(set.body[6], 0x05);
    cam2.wakeMode = 0x05;
    r = await call('POST', '/video/devices/10/wake-mode', { cookie: ADMIN });
    assert.strictEqual(r.body.changed, false);
    cam2.socket.destroy();
  });
  await test('despertar: por Traccar (sms.http) el SMS va como comando «custom» por texto', async () => {
    let r = await call('PUT', '/video/wake-sms', { cookie: ADMIN, body: { via: 'traccar' } });
    assert.strictEqual(r.body.via, 'traccar'); assert.strictEqual(r.body.configured, true);
    wake._lastSent.delete(10);
    const before = fake.commands.length;
    r = await call('POST', '/video/devices/10/wake', { cookie: JUAN });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.via, 'traccar');
    const c = fake.commands[before]; assert.strictEqual(c.type, 'custom'); assert.strictEqual(c.textChannel, true); assert.strictEqual(c.attributes.data, 'WAKEUP10');
    r = await call('PUT', '/video/wake-sms', { cookie: ADMIN, body: { via: 'off' } });
    assert.strictEqual(r.body.configured, false);
    r = await call('POST', '/sms/devices/10/send', { cookie: JUAN, body: { text: 'STATUS#' } });
    assert.strictEqual(r.status, 409); assert.ok(r.body.error.includes('Pasarela SMS'));
    r = await call('GET', '/sms/status', { cookie: JUAN }); assert.strictEqual(r.body.configured, false);
  });
  await test('comando de texto sin pasarela: Traccar recibe la trama 0x8300 en hexadecimal', async () => {
    const before = fake.commands.length;
    const r = await call('POST', '/video/devices/10/text', { cookie: JUAN, body: { text: 'DMSVSP,60' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.via, 'traccar');
    const c = fake.commands[before]; assert.strictEqual(c.type, 'custom');
    assert.ok(/^[0-9a-f]+$/.test(c.attributes.data) && c.attributes.data.length % 2 === 0, 'hexadecimal par');
    const msg = jt808.parseFrame(Buffer.from(c.attributes.data, 'hex'));
    assert.strictEqual(msg.msgId, 0x8300); assert.strictEqual(msg.body.subarray(1).toString('latin1'), 'DMSVSP,60');
  });
  smsServer.close();

  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas de video OK${hasFfmpeg ? '' : ' (sin ffmpeg: se saltaron las de video real)'}`);
  fs.rmSync(TMP, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
