const { spawn } = require('child_process');
const config = require('../../config/env');
const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');
const media = require('./media');
const transport = require('./transport');
const profiles = require('./profiles');
const gateway = require('./gateway');
const cmd = require('./commands');
const g711 = require('./g711');
const { buildPackets, stripHisi } = require('./jt1078');

// ===================================================================
// CONVERSAR CON LA CÁMARA (JT/T 1078: 0x9101 tipo 2 «intercomunicación»)
// ===================================================================
//  1. Se le pide a la cámara que abra el audio (0x9101, tipo 2). Se
//     conecta al receptor de video (6025) y manda su micrófono.
//  2. El navegador escucha ese audio por /listen (PCM de 16 bits a 8 kHz,
//     casi sin demora) y manda su micrófono por /audio (mismo formato).
//  3. La API lo convierte al audio de la cámara (G.711 A/µ o AAC) y se lo
//     manda en paquetes JT1078 por la misma conexión.
//  4. Al terminar: 0x9102 «cerrar intercomunicación».
// ===================================================================

const v = config.video;
const RATE = 8000;
const FRAME = 320; // muestras por paquete G.711 (40 ms)
const PAYLOAD = { g711a: 6, g711u: 7, aac: 19 };
const SUPPORTED = Object.keys(PAYLOAD);
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function ensureReady() {
    if (!v.enabled) throw new HttpError(503, 'El video está desactivado en el servidor (VIDEO_ENABLED=false).');
    if (!v.publicHost) throw new HttpError(503, 'Falta VIDEO_PUBLIC_HOST en el .env de la API (IP o dominio público al que se conecta la cámara).');
}

// Canal que abre el audio: el del dispositivo (video.talkChannel), el de su perfil o el 1.
const talkChannel = (device) => profiles.resolve(device).talkChannel;

const codecOf = (session, device) =>
    session.audioCodec || gateway.sessionFor(device?.uniqueId)?.attributes?.audioCodec || null;

const view = (session) => ({
    id: session.id,
    deviceId: session.deviceId,
    channel: session.channel,
    status: session.status,
    error: session.error || null,
    codec: session.audioCodec || null,
    supported: !session.audioCodec || SUPPORTED.includes(session.audioCodec),
});

async function ownSession(req, sid) {
    const session = media.getSession(sid);
    if (!session || session.kind !== 'talk') throw new HttpError(404, 'La conversación ya terminó');
    if (session.meta.owner !== req.user.id && !req.user.administrator) throw new HttpError(404, 'La conversación ya terminó');
    return session;
}

// ---------- Audio de la cámara → navegador ----------
function broadcast(session, pcm) {
    if (!pcm.length) return;
    session.listeners.forEach((res) => res.write(pcm));
}

// Lee un bloque ADTS (AAC): devuelve [frames, resto].
function splitAdts(buffer) {
    const frames = [];
    let offset = 0;
    while (buffer.length - offset >= 7) {
        if (buffer[offset] !== 0xff || (buffer[offset + 1] & 0xf0) !== 0xf0) {
            offset += 1;
            continue;
        }
        const length = ((buffer[offset + 3] & 0x03) << 11) | (buffer[offset + 4] << 3) | (buffer[offset + 5] >> 5);
        if (length < 7) {
            offset += 1;
            continue;
        }
        if (buffer.length - offset < length) break;
        frames.push(buffer.subarray(offset, offset + length));
        offset += length;
    }
    return [frames, buffer.subarray(offset)];
}

function ffmpeg(session, args, onData) {
    const child = spawn(v.ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.on('error', () => {});
    child.stdout.on('data', onData);
    session.talk.children.push(child);
    return child;
}

function onCameraAudio(session, frame) {
    const codec = frame.codec;
    if (!SUPPORTED.includes(codec)) return;
    if (codec === 'aac') {
        if (!session.talk.aacRate) {
            const index = (frame.data[2] >> 2) & 0x0f;
            session.talk.aacRate = AAC_RATES[index] || RATE;
        }
        if (!session.talk.decoder) {
            session.talk.decoder = ffmpeg(
                session,
                ['-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0', '-f', 'aac', '-i', 'pipe:0', '-f', 's16le', '-ar', String(RATE), '-ac', '1', 'pipe:1'],
                (pcm) => broadcast(session, pcm),
            );
        }
        session.talk.decoder.stdin.write(frame.data);
        return;
    }
    const data = stripHisi(frame.data);
    // ¿La cámara pone el encabezado «HISI» de 4 bytes? Se le contesta igual.
    session.talk.hisi = data.length !== frame.data.length;
    broadcast(session, g711.decode(codec, data));
}

// ---------- Micrófono del navegador → cámara ----------
function packetsFor(session, payloadType, data, durationMs) {
    const t = session.talk;
    const packets = buildPackets({
        simBuf: session.sim,
        channel: session.cameraChannel ?? session.channel,
        payloadType,
        dataType: 3,
        timestamp: t.timestamp,
        data,
        sequenceStart: t.sequence,
    });
    t.sequence = (t.sequence + packets.length) & 0xffff;
    t.timestamp += durationMs;
    return packets;
}

function hisiHeader(length) {
    return Buffer.from([0x00, 0x01, (length >> 1) & 0xff, 0x00]);
}

function sendG711(session, codec, pcm) {
    const t = session.talk;
    t.pending = t.pending.length ? Buffer.concat([t.pending, pcm]) : pcm;
    const packets = [];
    while (t.pending.length >= FRAME * 2) {
        const chunk = t.pending.subarray(0, FRAME * 2);
        t.pending = t.pending.subarray(FRAME * 2);
        const encoded = g711.encode(codec, chunk);
        // Sin saber aún, se usa HISI: es lo que esperan la mayoría (chips HiSilicon).
        const data = t.hisi === false ? encoded : Buffer.concat([hisiHeader(encoded.length), encoded]);
        packets.push(...packetsFor(session, PAYLOAD[codec], data, (FRAME * 1000) / RATE));
    }
    t.pending = Buffer.from(t.pending);
    media.writeToCamera(session, packets);
}

function sendAac(session, pcm) {
    const t = session.talk;
    if (!t.encoder) {
        const rate = t.aacRate || RATE;
        let rest = Buffer.alloc(0);
        t.encoder = ffmpeg(
            session,
            ['-fflags', 'nobuffer', '-probesize', '32', '-analyzeduration', '0', '-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', 'pipe:0', '-c:a', 'aac', '-ar', String(rate), '-ac', '1', '-b:a', '32k', '-flush_packets', '1', '-f', 'adts', 'pipe:1'],
            (chunk) => {
                const [frames, left] = splitAdts(rest.length ? Buffer.concat([rest, chunk]) : chunk);
                rest = Buffer.from(left);
                const packets = frames.flatMap((f) => packetsFor(session, PAYLOAD.aac, Buffer.from(f), (1024 * 1000) / rate));
                media.writeToCamera(session, packets);
            },
        );
    }
    t.encoder.stdin.write(pcm);
}

// ---------- Rutas ----------
async function start(req, id) {
    ensureReady();
    const user = req.user || {};
    if (!user.administrator && (user.readonly || user.limitCommands)) {
        throw new HttpError(403, 'Tu usuario no tiene permiso para hablar con la cámara');
    }
    const device = await traccar.getDeviceForUser(req.traccarAuth, toId(id, 'Vehículo'));
    if (!device) throw new HttpError(404, 'Vehículo no encontrado');
    const known = codecOf({}, device);
    if (known && !SUPPORTED.includes(known)) {
        throw new HttpError(409, `Esta cámara usa audio ${known.toUpperCase()} y todavía no se puede conversar con ella desde la plataforma.`);
    }
    const busy = media.listSessions().find((s) => s.kind === 'talk' && s.deviceId === device.id && !['ended', 'error'].includes(s.status));
    if (busy) {
        if (busy.meta.owner === user.id) return view(busy);
        throw new HttpError(409, 'Otra persona ya está conversando con esta cámara. Intenta en un momento.');
    }
    const profile = profiles.resolve(device);
    const channel = profile.talkChannel;
    const session = media.createSession({ deviceId: device.id, uniqueId: device.uniqueId, channel, kind: 'talk', meta: { owner: user.id } });
    session.listeners = new Set();
    session.talk = { sequence: 0, timestamp: 0, pending: Buffer.alloc(0), hisi: null, aacRate: null, children: [], encoder: null, decoder: null };
    session.onTalkAudio = (frame) => onCameraAudio(session, frame);
    try {
        const sent = await transport.send(device, profile, cmd.MSG.LIVE_REQUEST, cmd.liveRequest({ host: v.publicHost, port: v.mediaPort, channel, type: 'talk' }));
        session.meta.via = sent.via;
    } catch (error) {
        media.endSession(session.id, 'failed');
        throw error;
    }
    session.onEnd = () => {
        session.listeners.forEach((res) => res.end());
        session.listeners.clear();
        session.talk.children.forEach((child) => child.kill('SIGKILL'));
        return transport.send(device, profile, cmd.MSG.LIVE_CONTROL, cmd.liveControl({ channel, action: 'closeTalk', closeType: 0 }), { timeoutMs: 5000 }).catch(() => {});
    };
    return view(session);
}

async function status(req, sid) {
    const session = await ownSession(req, sid);
    session.lastSeen = Date.now();
    return view(session);
}

async function audio(req, sid, body) {
    const session = await ownSession(req, sid);
    if (session.status === 'ended' || session.status === 'error') throw new HttpError(410, session.error || 'La conversación ya terminó');
    session.lastSeen = Date.now();
    if (!Buffer.isBuffer(body) || !body.length || body.length % 2) return { sent: false, status: session.status };
    if (!session.socket) return { sent: false, status: session.status };
    const codec = codecOf(session) || 'g711a';
    if (!SUPPORTED.includes(codec)) return { sent: false, status: session.status, supported: false };
    if (codec === 'aac') sendAac(session, body);
    else sendG711(session, codec, body);
    return { sent: true, status: session.status };
}

// Audio de la cámara en vivo: PCM 16 bits 8 kHz mono, por partes.
async function listen(req, res, sid) {
    const session = await ownSession(req, sid);
    res.status(200);
    res.set({
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no', // nginx: entregar sin esperar
    });
    res.flushHeaders();
    if (session.status === 'ended') {
        res.end();
        return;
    }
    session.listeners.add(res);
    req.on('close', () => session.listeners.delete(res));
}

async function stop(req, sid) {
    const session = await ownSession(req, sid);
    media.endSession(session.id, 'closed');
    return { ok: true };
}

module.exports = { start, status, audio, listen, stop, splitAdts, talkChannel };
