const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const config = require('../../config/env');
const { readPackets, FrameAssembler, stripHisi } = require('./jt1078');
const { FlvMuxer } = require('./flv');

// ===================================================================
// RECEPTOR DE VIDEO (puerto VIDEO_MEDIA_PORT, por defecto 6025)
// ===================================================================
// La cámara se conecta aquí cuando le pedimos video (en vivo o grabado).
// Cada conexión se asocia a la sesión que la pidió (equipo + canal), el
// video y el audio pasan por ffmpeg y salen como HLS (lo que ve el
// navegador). El video H.264 no se recodifica (casi no usa procesador);
// solo el audio se convierte a AAC. H.265 se convierte a H.264.
// Sin nadie mirando, la sesión se cierra sola.
// ===================================================================

const v = config.video;
const sessions = new Map(); // id → sesión

const normalizeId = (id) => String(id || '').replace(/^0+/, '');

let ffmpegChecked = null;
function ffmpegAvailable() {
    if (ffmpegChecked !== null) return ffmpegChecked;
    try {
        // eslint-disable-next-line global-require
        require('child_process').execFileSync(v.ffmpeg, ['-hide_banner', '-version'], { stdio: 'ignore', timeout: 5000 });
        ffmpegChecked = true;
    } catch {
        ffmpegChecked = false;
    }
    return ffmpegChecked;
}

const sessionDir = (id) => path.join(v.hlsDir, id);
// Cada vez que se reinicia la salida (al saltar en una grabación) se usa
// una carpeta nueva: v0, v1… así el reproductor no mezcla videos.
const outputDir = (session) => path.join(sessionDir(session.id), `v${session.version || 0}`);
// Bloques de la grabación en la nube mientras se escriben.
const recordTmpDir = (session) => path.join(v.recordDir, 'tmp', session.id);

function cleanupDir(id) {
    fs.rm(sessionDir(id), { recursive: true, force: true }, () => {});
}

// ---------- ffmpeg ----------
// Valor dentro de las opciones del muxer «tee» ([clave=valor:…]destino):
// se escapan los caracteres que tee usa como separadores.
const teeEscape = (value) => String(value).replace(/[\\:|[\]=']/g, (ch) => `\\${ch}`);

function startFfmpeg(session, codec) {
    const dir = outputDir(session);
    fs.mkdirSync(dir, { recursive: true });
    const playback = session.kind === 'playback';
    const hls = [
        '-f', 'hls',
        '-hls_time', '1',
        '-hls_list_size', playback ? '0' : '8',
        ...(playback ? ['-hls_playlist_type', 'event'] : []),
        '-hls_flags', playback ? 'independent_segments' : 'delete_segments+independent_segments+omit_endlist',
        '-hls_segment_filename', path.join(dir, 's%05d.ts'),
        path.join(dir, 'index.m3u8'),
    ];
    // aresample=async=1: si la cámara deja de mandar audio unos segundos (señal
    // débil), se rellena con silencio. Así el audio dura lo mismo que el video
    // y el navegador no se traba en ese hueco al reproducir.
    const fillAudio = ['-af', 'aresample=async=1'];
    const audio = ['-c:a', 'aac', '-b:a', '48k', '-ar', '16000', '-ac', '1', ...fillAudio];
    // Grabación en la nube: además, bloques de ~1 minuto (MPEG-TS) y una
    // lista CSV que ffmpeg completa al cerrar cada bloque.
    let run = null;
    if (session.recording) {
        // Una carpeta por cada vez que arranca ffmpeg (si se reinicia, no
        // pisa los bloques anteriores). base: hora real del inicio.
        if (!session.record) session.record = { runs: [] };
        const rdir = path.join(recordTmpDir(session), `r${session.record.runs.length}`);
        fs.mkdirSync(rdir, { recursive: true });
        run = { dir: rdir, csv: path.join(rdir, 'list.csv'), processed: 0, offset: 0, base: Date.now() };
        session.record.runs.push(run);
    }
    const segmentOptions = run
        ? {
            f: 'segment',
            segment_time: String(v.recordSegmentSeconds),
            segment_format: 'mpegts',
            reset_timestamps: '1',
            segment_list: run.csv,
            segment_list_type: 'csv',
            segment_list_flags: 'live',
        }
        : null;
    const segmentTarget = run ? path.join(run.dir, 'b%06d.ts') : null;
    const segment = run ? [...Object.entries(segmentOptions).flatMap(([key, value]) => [`-${key}`, value]), segmentTarget] : [];

    let args;
    if (codec === 'h265') {
        // H.265 → H.264 (el navegador no lee H.265). Se codifica UNA sola vez:
        // si además se graba en la nube, la misma salida va a las dos partes
        // (muxer «tee»), así no se gasta el doble de procesador por cámara.
        const encode = ['-map', '0:v:0', '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '25'];
        const input = ['-hide_banner', '-loglevel', 'error', '-use_wallclock_as_timestamps', '1', '-f', 'hevc', '-i', 'pipe:0'];
        if (run) {
            const hlsOptions = {
                f: 'hls',
                hls_time: '1',
                hls_list_size: playback ? '0' : '8',
                ...(playback ? { hls_playlist_type: 'event' } : {}),
                hls_flags: playback ? 'independent_segments' : 'delete_segments+independent_segments+omit_endlist',
                hls_segment_filename: path.join(dir, 's%05d.ts'),
            };
            const slave = (options, target) => `[${Object.entries(options).map(([key, value]) => `${key}=${teeEscape(value)}`).join(':')}]${teeEscape(target)}`;
            args = [...input, ...encode, '-f', 'tee', `${slave(hlsOptions, path.join(dir, 'index.m3u8'))}|${slave(segmentOptions, segmentTarget)}`];
        } else {
            args = [...input, ...encode, ...hls];
        }
    } else {
        const record = run
            ? ['-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '32k', '-ar', '16000', '-ac', '1', ...fillAudio, ...segment]
            : [];
        args = [
            '-hide_banner', '-loglevel', 'error',
            '-fflags', '+genpts', '-probesize', '300000', '-analyzeduration', '1000000',
            '-f', 'flv', '-i', 'pipe:0',
            '-map', '0:v:0', '-map', '0:a:0?',
            '-c:v', 'copy', ...audio,
            ...hls,
            ...record,
        ];
    }
    const child = spawn(v.ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
        stderr = `${stderr}${chunk}`.slice(-2000);
    });
    child.stdin.on('error', () => {});
    child.on('exit', (code) => {
        if (session.ffmpeg === child) session.ffmpeg = null;
        resumeCamera(session, child);
        if (session.status !== 'ended' && code && code !== 255) {
            console.warn(`[VIDEO] ffmpeg terminó (${code}) en ${session.id}: ${stderr.trim().slice(-300)}`);
        }
    });
    session.ffmpeg = child;
    return child;
}

// Reloj de la sesión: usa la hora de la cámara y si salta o retrocede, se corrige.
function clockOf(session) {
    return (ts) => {
        const c = session.clock;
        const now = Date.now();
        if (!c.started) {
            c.started = now;
            c.base = Number.isFinite(ts) && ts > 0 ? ts : null;
            c.last = 0;
            return 0;
        }
        let out;
        if (c.base !== null && Number.isFinite(ts) && ts > 0) {
            out = ts - c.base;
            if (out < c.last - 2000 || out > c.last + 30000) {
                // la cámara cambió su reloj: se continúa desde donde iba
                c.base = ts - c.last - 40;
                out = c.last + 40;
            }
        } else {
            out = now - c.started;
        }
        out = Math.max(out, 0);
        c.last = Math.max(c.last, out);
        return out;
    };
}

// ---------- Contrapresión hacia ffmpeg ----------
// Si ffmpeg no alcanza a leer (procesador ocupado), se PAUSA la conexión de
// esa cámara hasta que vacíe lo pendiente ('drain'): el video espera en la
// red en vez de acumularse en la memoria de la API. Si en vivo estuvo
// pausada mucho rato, al seguir se saltan cuadros hasta el siguiente I (para
// no quedar atrasado). Tope duro: con más de MAX_PENDING por escribir, se
// descartan cuadros hasta el siguiente I.
const MAX_PENDING = 4 * 1024 * 1024;
const LATE_MS = 3000;

function resumeCamera(session, child = null) {
    const paused = session.paused;
    if (!paused || (child && paused.child !== child)) return;
    session.paused = null;
    if (session.kind === 'live' && Date.now() - paused.at > LATE_MS) session.skipping = true;
    if (!paused.socket.destroyed) paused.socket.resume();
}

function writeFfmpeg(session, chunk) {
    const child = session.ffmpeg;
    if (!child?.stdin.writable) return;
    if (child.stdin.write(chunk)) return;
    const socket = session.socket;
    if (!socket || session.paused) return;
    session.paused = { socket, child, at: Date.now() };
    socket.pause();
    child.stdin.once('drain', () => resumeCamera(session, child));
}

// ¿Hay que descartar este cuadro? (ffmpeg muy atrasado: hasta el siguiente I)
function skipFrame(session, frame) {
    if (session.ffmpeg && session.ffmpeg.stdin.writableLength > MAX_PENDING) {
        if (!session.skipping) console.warn(`[VIDEO] ffmpeg atrasado en ${session.id}: se saltan cuadros hasta el siguiente cuadro completo.`);
        session.skipping = true;
    }
    if (!session.skipping) return false;
    if (frame.kind === 'video' && frame.keyframe) {
        session.skipping = false;
        return false;
    }
    session.skipped = (session.skipped || 0) + 1;
    return true;
}

// ---------- Cuadros que llegan de la cámara ----------
function onFrame(session, frame) {
    session.lastMediaAt = Date.now();
    // Conversación: solo interesa el audio del micrófono de la cámara.
    if (session.kind === 'talk') {
        if (frame.kind !== 'audio') return;
        if (!session.audioCodec) session.audioCodec = frame.codec || null;
        session.onTalkAudio?.(frame);
        return;
    }
    if (skipFrame(session, frame)) return;
    if (frame.kind === 'video') {
        if (!session.videoCodec) session.videoCodec = frame.codec || 'h264';
        session.frames += 1;
        if (session.videoCodec === 'h265') {
            if (!session.ffmpeg && frame.keyframe) startFfmpeg(session, 'h265');
            writeFfmpeg(session, frame.data);
            if (session.ffmpeg) session.status = 'streaming';
            return;
        }
        if (!session.muxer) {
            session.muxer = new FlvMuxer((chunk) => {
                if (!session.ffmpeg) startFfmpeg(session, 'h264');
                writeFfmpeg(session, chunk);
            });
        }
        const ts = session.tick(frame.timestamp);
        if (session.muxer.video(frame.data, ts, frame.keyframe)) session.status = 'streaming';
        return;
    }
    if (frame.kind === 'audio') {
        if (!session.audioCodec) session.audioCodec = frame.codec || null;
        if (!session.muxer || session.videoCodec === 'h265') return;
        if (!['g711a', 'g711u', 'aac'].includes(frame.codec)) return; // G.726 / ADPCM: sin audio
        session.muxer.audio(frame.codec, frame.codec === 'aac' ? frame.data : stripHisi(frame.data), session.tick(frame.timestamp));
    }
}

// ---------- Servidor TCP ----------
function findSession(ids, channel) {
    const wanted = new Set(ids.map(normalizeId));
    let best = null;
    sessions.forEach((s) => {
        if (s.status === 'ended' || s.channel !== channel) return;
        if (!wanted.has(normalizeId(s.uniqueId))) return;
        // la más reciente que todavía espera video gana
        if (!best || (s.waiting && !best.waiting) || s.createdAt > best.createdAt) best = s;
    });
    if (best) return best;
    // Conversación: algunas cámaras mandan su audio con otro número de canal.
    sessions.forEach((s) => {
        if (s.kind === 'talk' && s.waiting && s.status !== 'ended' && wanted.has(normalizeId(s.uniqueId))) best = s;
    });
    return best;
}

function handleConnection(socket) {
    let rest = Buffer.alloc(0);
    let session = null;
    let assembler = null;
    socket.setNoDelay(true);
    socket.setTimeout(30000, () => socket.destroy());
    const unknownTimer = setTimeout(() => {
        if (!session) socket.destroy();
    }, 15000);

    socket.on('data', (chunk) => {
        rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
        if (rest.length > 4 * 1024 * 1024) rest = rest.subarray(-65536); // protección
        const { packets, rest: left } = readPackets(rest);
        // Lo que sobra es parte del búfer recibido (nadie lo modifica): sin copiar.
        rest = left;
        packets.forEach((packet) => {
            if (!session) {
                session = findSession(packet.ids, packet.channel);
                if (!session) return;
                clearTimeout(unknownTimer);
                if (session.socket && session.socket !== socket) session.socket.destroy();
                session.socket = socket;
                session.waiting = false;
                session.connectedAt = Date.now();
                // Para contestarle a la cámara con su mismo SIM y canal (conversación).
                session.sim = Buffer.from(packet.sim);
                session.cameraChannel = packet.channel;
                if (session.kind === 'talk') session.status = 'talking';
                assembler = new FrameAssembler((frame) => onFrame(session, frame));
            }
            assembler.push(packet);
        });
    });
    socket.on('close', () => {
        clearTimeout(unknownTimer);
        if (session && session.socket === socket) {
            session.socket = null;
            if (session.kind === 'playback' && session.status !== 'ended') {
                // la cámara terminó de enviar la grabación: se cierra la lista HLS
                session.finished = true;
                if (session.ffmpeg) session.ffmpeg.stdin.end();
            }
        }
    });
    socket.on('error', () => {});
}

let server = null;
function startServer() {
    if (server || !v.enabled) return server;
    fs.mkdirSync(v.hlsDir, { recursive: true });
    server = net.createServer(handleConnection);
    server.on('error', (error) => console.error(`[VIDEO] No se pudo abrir el puerto de video ${v.mediaPort}:`, error.message));
    server.listen(v.mediaPort, () => console.log(`[VIDEO] Receptor JT1078 escuchando en el puerto ${v.mediaPort}`));
    return server;
}

function stopServer() {
    if (server) server.close();
    server = null;
}

// ---------- Sesiones ----------
function createSession({ deviceId, uniqueId, channel, kind, meta = {}, recording = false }) {
    if ([...sessions.values()].filter((s) => s.status !== 'ended').length >= v.maxSessions) {
        const error = new Error('Se alcanzó el máximo de videos al mismo tiempo. Intenta en un momento.');
        error.status = 429;
        throw error;
    }
    const id = crypto.randomBytes(12).toString('hex');
    const session = {
        id,
        deviceId,
        uniqueId: String(uniqueId),
        channel,
        kind,
        meta,
        status: 'waiting',
        waiting: true,
        createdAt: Date.now(),
        lastSeen: Date.now(),
        lastMediaAt: null,
        frames: 0,
        videoCodec: null,
        audioCodec: null,
        viewers: new Map(), // token → { userId, expires }
        clock: {},
        socket: null,
        ffmpeg: null,
        muxer: null,
        onEnd: null,
        recording, // grabación en la nube: no se apaga por falta de espectadores
        record: null,
        version: 0,
    };
    session.tick = clockOf(session);
    sessions.set(id, session);
    return session;
}

function endSession(id, reason = 'closed') {
    const session = sessions.get(id);
    if (!session || session.status === 'ended') return;
    session.status = 'ended';
    session.endReason = reason;
    if (session.socket) session.socket.destroy();
    if (session.ffmpeg) {
        try {
            session.ffmpeg.stdin.end();
        } catch {
            // ya cerrado
        }
        const child = session.ffmpeg;
        setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    }
    const onEnd = session.onEnd;
    session.onEnd = null;
    if (onEnd) Promise.resolve().then(() => onEnd(session)).catch(() => {});
    setTimeout(() => {
        sessions.delete(id);
        cleanupDir(id);
    }, 15000).unref();
}

// Empieza un video nuevo SIN cerrar la conexión con la cámara (al saltar
// a otra hora de una grabación): nueva carpeta, reloj desde cero.
function restartOutput(session) {
    if (!session || session.status === 'ended') return;
    const old = session.ffmpeg;
    session.ffmpeg = null;
    session.muxer = null;
    session.clock = {};
    session.version = (session.version || 0) + 1;
    session.status = 'starting';
    session.finished = false;
    session.skipping = false;
    resumeCamera(session);
    if (old) {
        try {
            old.stdin.end();
        } catch {
            // ya cerrado
        }
        setTimeout(() => old.kill('SIGKILL'), 3000).unref();
    }
}

// Permiso para ver los archivos HLS (uno por usuario, se renueva con el latido).
function grantViewer(session, userId) {
    let token = [...session.viewers.entries()].find(([, info]) => info.userId === userId)?.[0];
    if (!token) token = crypto.randomBytes(16).toString('hex');
    session.viewers.set(token, { userId, expires: Date.now() + v.viewerTtlMs });
    session.lastSeen = Date.now();
    return token;
}

function checkViewer(session, token) {
    const info = session?.viewers.get(String(token || ''));
    return Boolean(info && info.expires > Date.now());
}

// Limpieza: sin nadie mirando, sin video o muy viejas.
setInterval(() => {
    const now = Date.now();
    sessions.forEach((s) => {
        if (s.status === 'ended') return;
        s.viewers.forEach((info, token) => {
            if (info.expires < now) s.viewers.delete(token);
        });
        if (now - s.lastSeen > v.idleMs && !s.recording) endSession(s.id, 'idle');
        // Despertando la cámara (SMS): se le da más tiempo (wakeDeadline).
        else if (s.waiting && now > (s.wakeDeadline || s.createdAt + v.connectTimeoutMs)) {
            s.status = 'error';
            s.error = s.kind === 'talk'
                ? 'La cámara no abrió el audio para conversar. Revisa que esté encendida y que su modelo permita hablar desde la plataforma.'
                : 'La cámara no envió video. Revisa que esté encendida, con señal y configurada con el puerto de video.';
            endSession(s.id, 'no-media');
        } else if (!s.waiting && s.lastMediaAt && now - s.lastMediaAt > v.stallMs && s.kind === 'live') {
            endSession(s.id, 'stalled');
        }
    });
}, 2000).unref();

const getSession = (id) => sessions.get(String(id || '')) || null;
const listSessions = () => [...sessions.values()];
const findActive = (deviceId, channel, kind) =>
    [...sessions.values()].find((s) => s.deviceId === deviceId && s.channel === channel && s.kind === kind && !['ended', 'error'].includes(s.status)) || null;

// Envía paquetes a la cámara por su misma conexión (audio de la conversación).
function writeToCamera(session, packets) {
    if (!session?.socket || session.socket.destroyed) return false;
    packets.forEach((packet) => session.socket.write(packet));
    return true;
}

// Archivo HLS dentro de la carpeta de la sesión (sin salir de ella). No se
// revisa aquí si existe (sería una lectura del disco que frena la API): la
// ruta lo envía y, si todavía no está, responde 404.
function hlsFile(session, name) {
    if (!/^(index\.m3u8|s\d{5}\.ts)$/.test(String(name))) return null;
    return path.join(outputDir(session), name);
}

// ¿Ya escribió ffmpeg la lista HLS de la salida actual? Se revisa sin
// bloquear (fs.access) y, cuando existe, se recuerda hasta que cambie la salida.
function playlistReady(s) {
    const version = s.version || 0;
    if (s.playlistVersion === version) return true;
    if (!s.playlistCheck) {
        s.playlistCheck = fs.promises
            .access(path.join(outputDir(s), 'index.m3u8'))
            .then(() => {
                if ((s.version || 0) === version) s.playlistVersion = version;
            }, () => {})
            .finally(() => {
                s.playlistCheck = null;
            });
    }
    return false;
}

const publicView = (s) => ({
    id: s.id,
    deviceId: s.deviceId,
    channel: s.channel,
    kind: s.kind,
    status: s.status === 'streaming' && !playlistReady(s) ? 'starting' : s.status,
    version: s.version || 0,
    recording: Boolean(s.recording),
    error: s.error || null,
    note: s.note || null,
    videoCodec: s.videoCodec,
    audioCodec: s.audioCodec,
    audio: Boolean(s.audioCodec && ['g711a', 'g711u', 'aac'].includes(s.audioCodec) && s.videoCodec !== 'h265'),
    finished: Boolean(s.finished),
    meta: s.meta,
    createdAt: new Date(s.createdAt).toISOString(),
});

module.exports = {
    startServer,
    stopServer,
    createSession,
    endSession,
    getSession,
    listSessions,
    findActive,
    grantViewer,
    checkViewer,
    hlsFile,
    publicView,
    writeToCamera,
    restartOutput,
    recordTmpDir,
    ffmpegAvailable,
    _sessions: sessions,
};
