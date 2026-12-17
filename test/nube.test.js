const assert = require('assert');
// Pruebas de la grabación en la nube (1.1.3): perfil con nube, motor
// encendido → la API pide el video (ligera) a la cámara, una cámara
// simulada lo envía, se guardan bloques, se ven como lista HLS, se
// descargan en mp4, se comparte con En vivo y se borran por días.
// También: reproducción de la SD más rápida (saltar sin cerrar la conexión).
const os = require('os');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { execFileSync } = require('child_process');
const API = path.join(__dirname, '..', 'src');
const STAMP = Date.now();
const TMP = path.join(os.tmpdir(), `platform-api-nube-${STAMP}`);
fs.mkdirSync(TMP, { recursive: true });
Object.assign(process.env, {
  PORT: '18350', TRACCAR_URL: 'http://127.0.0.1:18082', TRACCAR_SERVICE_TOKEN: 'svc',
  FORWARD_SECRET: 's3cr3t', TELEGRAM_ENABLED: 'false', DATABASE_FILE: path.join(TMP, 'api.db'), UPLOADS_DIR: path.join(TMP, 'up'),
  CORS_ORIGINS: 'https://ok.example', TRACCAR_CONFIG_FILE: path.join(TMP, 'traccar.xml'), BACKUP_DIR: path.join(TMP, 'b'), TRACCAR_INSTALL_DIR: TMP,
  TIMEZONE: 'America/Guayaquil',
  VIDEO_PUBLIC_HOST: '127.0.0.1', VIDEO_MEDIA_PORT: '18655', VIDEO_GATEWAY_PORT: '18656', VIDEO_ATTACHMENT_PORT: '18657',
  VIDEO_HLS_DIR: path.join(TMP, 'hls'), VIDEO_EVENTS_DIR: path.join(TMP, 'ev'), VIDEO_RECORD_DIR: path.join(TMP, 'rec'),
  VIDEO_RECORD_SEGMENT_SECONDS: '2', VIDEO_RECORD_TICK_SECONDS: '1', VIDEO_RECORD_GRACE_SECONDS: '1',
});
const fake = require('./fakeServers');
require(`${API}/server.js`);
const db = require(`${API}/database/database`);
const jt808 = require(`${API}/modules/video/jt808`);
const cmd = require(`${API}/modules/video/commands`);
const media = require(`${API}/modules/video/media`);
const recorder = require(`${API}/modules/video/recorder`);
const profiles = require(`${API}/modules/video/profiles`);
const { buildPackets } = require(`${API}/modules/video/jt1078`);
const { splitNals } = require(`${API}/modules/video/flv`);
const B = 'http://127.0.0.1:18350';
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
let hasFfmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { hasFfmpeg = false; }
const forward = (ignition) => call('POST', '/traccar/positions?secret=s3cr3t', {
  body: { device: fake.devices[10], position: { id: 1, deviceId: 10, latitude: -2.17, longitude: -79.92, speed: 0, fixTime: new Date().toISOString(), attributes: { ignition } } },
});
const waitFor = async (check, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await check(); if (v) return v; await sleep(200); }
  return null;
};

// Cámara simulada: envía ~6 s de video H.264 (un cuadro clave por segundo).
function sendVideo(seconds = 6) {
  const h264 = path.join(TMP, 'v.h264');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-t', String(seconds), '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-profile:v', 'baseline', '-g', '15', '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', h264]);
  const nals = splitNals(fs.readFileSync(h264)); const frames = []; let cur = [];
  for (const n of nals) { cur.push(n); const t = n[0] & 0x1f; if (t === 1 || t === 5) { frames.push({ key: t === 5, data: Buffer.concat(cur.flatMap((x) => [Buffer.from([0, 0, 0, 1]), x])) }); cur = []; } }
  const sim = jt808.encodeId('8600', false);
  const sock = net.connect(18655, '127.0.0.1'); let seq = 0;
  return new Promise((resolve) => {
    sock.on('connect', async () => {
      for (let i = 0; i < frames.length; i += 1) {
        const ts = 900000 + Math.round((i * 1000) / 15);
        for (const p of buildPackets({ simBuf: sim, channel: 1, payloadType: 98, dataType: frames[i].key ? 0 : 1, timestamp: ts, data: frames[i].data, sequenceStart: seq })) { sock.write(p); seq += 1; }
        if (i % 5 === 0) await sleep(10);
      }
      resolve(sock);
    });
  });
}

(async () => {
  await sleep(400);
  fake.devices[10] = { ...fake.devices[10], model: 'Jimi IoT JC450', attributes: { 'video.channels': 4 } };

  await test('migración 19: tabla de grabaciones', () => {
    assert.strictEqual(db.pragma('user_version', { simple: true }), 24);
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'video_recordings'").get());
  });

  await test('perfil: nube con valores válidos y plan por vehículo', async () => {
    const all = profiles.getAll();
    const models = all.models.map((m) => (m.id === 'jimi' ? { ...m, cloud: { enabled: true, when: 'ignition', channels: '1', days: 3 } } : m));
    let r = await call('PUT', '/video/profiles', { cookie: ADMIN, body: { defaults: { ...all.defaults, cloud: { enabled: true, days: 5, channels: 'x', when: 'nunca' } }, models } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.defaults.cloud, { enabled: true, when: 'ignition', channels: '12', days: 7 }, 'valores raros → recomendados');
    assert.deepStrictEqual(r.body.models.find((m) => m.id === 'jimi').cloud, { enabled: true, when: 'ignition', channels: '1', days: 3 });
    const base = profiles.resolve({ model: 'Jimi IoT JC450', attributes: { 'video.channels': 4 } }).cloud;
    assert.deepStrictEqual([base.enabled, base.days, base.channels], [true, 3, [1]]);
    assert.strictEqual(profiles.resolve({ model: 'Jimi IoT JC450', attributes: { 'video.cloudDays': '15' } }).cloud.days, 15);
    assert.strictEqual(profiles.resolve({ model: 'Jimi IoT JC450', attributes: { 'video.cloudDays': '0' } }).cloud.enabled, false);
    const all4 = profiles.cloudOf({ enabled: true, channels: 'all' }, undefined, 4);
    assert.deepStrictEqual(all4.channels, [1, 2, 3, 4]);
    assert.deepStrictEqual(profiles.cloudOf({ enabled: true }, undefined, 4).channels, [1, 2], 'por defecto 1 y 2');
    r = await call('GET', '/video/profiles/list', { cookie: JUAN });
    assert.deepStrictEqual(r.body.cloudDays, [1, 3, 7, 12, 15]);
  });

  let rec = null;
  await test('motor encendido → pide el video (ligera) a la cámara', async () => {
    if (!hasFfmpeg) return;
    const before = fake.commands.length;
    await forward(true);
    const sent = await waitFor(() => fake.commands.slice(before).find((c) => jt808.parseFrame(Buffer.from(c.attributes.data, 'hex')).msgId === 0x9101));
    assert.ok(sent, 'no pidió video');
    const msg = jt808.parseFrame(Buffer.from(sent.attributes.data, 'hex'));
    assert.strictEqual(msg.body.readUInt16BE(10), 18655);
    assert.deepStrictEqual([...msg.body.subarray(14)], [1, 0, 1], 'canal 1, audio+video, calidad ligera');
    rec = media.listSessions().find((s) => s.recording && s.deviceId === 10);
    assert.ok(rec, 'sesión de grabación');
  });

  let sock;
  await test('la cámara envía video → se guardan bloques en la nube', async () => {
    if (!hasFfmpeg) return;
    sock = await sendVideo(7);
    // ver En vivo mientras graba: el mismo video, sin pedir otra vez a la cámara
    const before = fake.commands.length;
    const live = await call('POST', '/video/devices/10/live', { cookie: JUAN, body: { channel: 1, stream: 'main' } });
    assert.strictEqual(live.status, 200, JSON.stringify(live.body));
    assert.strictEqual(live.body.id, rec.id); assert.strictEqual(live.body.recording, true);
    assert.strictEqual(fake.commands.length, before, 'no se pidió otra vez');
    await call('DELETE', `/video/sessions/${rec.id}`, { cookie: JUAN });
    assert.notStrictEqual(rec.status, 'ended', 'cerrar En vivo no corta la grabación');
    const rows = await waitFor(() => { recorder.ingest(); const n = db.prepare('SELECT * FROM video_recordings WHERE device_id = 10 ORDER BY start_time').all(); return n.length >= 2 ? n : null; });
    assert.ok(rows, 'sin bloques');
    rows.forEach((r) => assert.ok(fs.existsSync(path.join(process.env.VIDEO_RECORD_DIR, r.path)), r.path));
    assert.ok(rows[1].start_time >= rows[0].end_time - 50, 'en orden');
    assert.ok(Math.abs(rows[0].end_time - rows[0].start_time - 2000) < 700, `bloque de ~2 s: ${rows[0].end_time - rows[0].start_time}`);
  });

  await test('motor apagado (+gracia) → deja de grabar y guarda el último bloque', async () => {
    if (!hasFfmpeg) return;
    await forward(false);
    const ended = await waitFor(() => rec.status === 'ended', 10000);
    assert.ok(ended, 'sigue grabando');
    if (sock) sock.destroy();
    const done = await waitFor(() => { recorder.ingest(); return !fs.existsSync(media.recordTmpDir(rec)); }, 15000);
    assert.ok(done, 'quedaron temporales');
    const total = db.prepare('SELECT COUNT(*) n FROM video_recordings WHERE device_id = 10').get().n;
    assert.ok(total >= 3, `bloques: ${total}`);
  });

  const from = new Date(Date.now() - 3600 * 1000).toISOString();
  const to = new Date(Date.now() + 60 * 1000).toISOString();
  await test('nube: tramos, lista HLS (VOD), bloque y descarga mp4', async () => {
    if (!hasFfmpeg) return;
    const q = `channel=1&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    let r = await call('GET', `/video/devices/10/cloud?${q}`, { cookie: JUAN });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.enabled, true); assert.strictEqual(r.body.days, 3);
    assert.ok(r.body.spans.length >= 1 && r.body.blocks.length >= 3);
    r = await call('GET', `/video/devices/10/cloud/index.m3u8?${q}`, { cookie: JUAN });
    assert.strictEqual(r.status, 200); assert.match(r.headers.get('content-type'), /mpegurl/);
    const text = String(r.body);
    assert.ok(text.includes('#EXT-X-PLAYLIST-TYPE:VOD') && text.includes('#EXT-X-ENDLIST'));
    const segs = text.split('\n').filter((l) => l.endsWith('.ts'));
    // Cada bloque arranca su reloj en cero: marca de corte antes de cada uno.
    assert.strictEqual(text.split('#EXT-X-DISCONTINUITY').length - 1, segs.length - 1);
    const seg = segs[0];
    r = await call('GET', `/video/devices/10/cloud/${seg}`, { cookie: JUAN });
    assert.strictEqual(r.status, 200);
    fs.writeFileSync(path.join(TMP, 'b.ts'), r.raw);
    assert.ok(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', path.join(TMP, 'b.ts')]).toString().includes('h264'));
    r = await call('GET', `/video/devices/10/cloud/download?${q}`, { cookie: JUAN });
    assert.strictEqual(r.status, 200); assert.match(r.headers.get('content-disposition'), /\.mp4/);
    fs.writeFileSync(path.join(TMP, 'd.mp4'), r.raw);
    const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(TMP, 'd.mp4')]).toString());
    assert.ok(dur > 4, `duración ${dur}`);
  });

  await test('nube: vehículo ajeno 404 y sin sesión 401', async () => {
    const q = `channel=1&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
    assert.strictEqual((await call('GET', `/video/devices/20/cloud?${q}`, { cookie: JUAN })).status, 404);
    assert.strictEqual((await call('GET', `/video/devices/10/cloud/index.m3u8?${q}`)).status, 401);
    const row = db.prepare('SELECT id FROM video_recordings LIMIT 1').get();
    if (row) assert.strictEqual((await call('GET', `/video/devices/20/cloud/segment/${row.id}.ts`, { cookie: ADMIN })).status, 404);
  });

  await test('estado de la nube para el administrador', async () => {
    const r = await call('GET', '/video/status', { cookie: ADMIN });
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.cloud && typeof r.body.cloud.bytes === 'number' && r.body.cloud.disk);
    if (hasFfmpeg) assert.ok(r.body.cloud.files >= 3);
  });

  await test('limpieza: borra lo que pasó del plan (3 días)', async () => {
    if (!hasFfmpeg) return;
    const row = db.prepare('SELECT * FROM video_recordings ORDER BY start_time LIMIT 1').get();
    const old = Date.now() - 4 * 24 * 3600 * 1000;
    db.prepare('UPDATE video_recordings SET start_time = ?, end_time = ? WHERE id = ?').run(old, old + 2000, row.id);
    const removed = await recorder.cleanup();
    assert.ok(removed >= 1);
    assert.ok(!db.prepare('SELECT 1 FROM video_recordings WHERE id = ?').get(row.id));
    await sleep(100);
    assert.ok(!fs.existsSync(path.join(process.env.VIDEO_RECORD_DIR, row.path)), 'archivo borrado');
  });

  await test('plan del vehículo «sin nube» → no graba aunque encienda', async () => {
    fake.devices[10].attributes['video.cloudDays'] = '0';
    const before = fake.commands.length;
    await forward(true); await sleep(2500);
    assert.ok(!fake.commands.slice(before).some((c) => jt808.parseFrame(Buffer.from(c.attributes.data, 'hex')).msgId === 0x9101));
    delete fake.devices[10].attributes['video.cloudDays'];
    await forward(false);
  });

  // ---------- SD más rápida ----------
  await test('SD: calidad ligera en 0x9201 y saltar sin cerrar la conexión', () => {
    const body = cmd.playbackRequest({ host: 'a', port: 1, channel: 1, from: new Date(), to: new Date(), stream: 'sub' });
    assert.strictEqual(body[1 + 1 + 4 + 2], 2, 'tipo de flujo 2 = ligera');
    const s = media.createSession({ deviceId: 10, uniqueId: '8600', channel: 2, kind: 'playback' });
    assert.strictEqual(media.publicView(s).version, 0);
    media.restartOutput(s);
    assert.strictEqual(s.version, 1); assert.strictEqual(s.status, 'starting');
    media.endSession(s.id, 'test');
  });

  for (const r of results) console.log(r.join(' | '));
  const failed = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - failed}/${results.length} pruebas de la nube OK${hasFfmpeg ? '' : ' (sin ffmpeg: se saltaron las de video real)'}`);
  fs.rmSync(TMP, { force: true, recursive: true });
  process.exit(failed ? 1 : 0);
})();
