const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const config = require('../../config/env');
const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');
const profiles = require('./profiles');
const recorder = require('./recorder');

// ===================================================================
// REPRODUCIR DESDE LA NUBE (lo que grabó este servidor)
// ===================================================================
// No se le pide nada a la cámara: abre al instante y no gasta datos del
// chip. El navegador recibe una lista HLS «VOD» armada con los bloques de
// ~1 minuto guardados. Cada bloque empieza su reloj en cero, por eso va
// una marca de corte (DISCONTINUITY) antes de cada uno: el reproductor
// los pega uno tras otro sin trabarse, haya o no huecos entre ellos.
// ===================================================================

const v = config.video;
const MAX_RANGE_MS = 24 * 3600 * 1000;
const MAX_DOWNLOAD_MS = 2 * 3600 * 1000;

// Permiso del usuario sobre el vehículo (se recuerda 60 s: la lista pide
// un archivo por minuto de video).
const access = new Map();
async function deviceFor(req, id) {
    const deviceId = toId(id, 'Vehículo');
    const key = `${req.user.id}:${deviceId}`;
    const hit = access.get(key);
    if (hit && Date.now() - hit.at < 60000) return hit.device;
    const device = await traccar.getDeviceForUser(req.traccarAuth, deviceId);
    if (!device) throw new HttpError(404, 'Vehículo no encontrado');
    access.set(key, { device, at: Date.now() });
    if (access.size > 2000) access.delete(access.keys().next().value);
    return device;
}

function params(query, maxMs = MAX_RANGE_MS) {
    const from = new Date(query.from);
    const to = new Date(query.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw new HttpError(400, 'Rango de horas inválido');
    if (to - from > maxMs) throw new HttpError(400, `Elige un rango de hasta ${Math.round(maxMs / 3600000)} horas`);
    const channel = Number(query.channel);
    if (!Number.isInteger(channel) || channel < 1 || channel > 16) throw new HttpError(400, 'Canal inválido');
    return { from: from.getTime(), to: to.getTime(), channel };
}

// Tramos grabados (línea de tiempo) y bloques (para ubicar cada segundo).
async function info(req, id, query) {
    const device = await deviceFor(req, id);
    const { from, to, channel } = params(query);
    const rows = recorder.blocks(device.id, channel, from, to);
    const { cloud } = profiles.resolve(device);
    return {
        enabled: cloud.enabled,
        days: cloud.days,
        channels: cloud.channels,
        recordingNow: recorder.isRecording(device.id, channel),
        spans: recorder.spans(rows),
        blocks: rows.map((r) => ({ id: r.id, start: r.start_time, end: r.end_time })),
        bytes: rows.reduce((n, r) => n + r.size, 0),
    };
}

// Lista HLS VOD con los bloques del rango.
async function playlist(req, id, query) {
    const device = await deviceFor(req, id);
    const { from, to, channel } = params(query);
    const rows = recorder.blocks(device.id, channel, from, to);
    if (!rows.length) throw new HttpError(404, 'No hay video guardado en la nube en ese rango');
    const durations = rows.map((r) => Math.max(0.1, (r.end_time - r.start_time) / 1000));
    const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...durations))}`,
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-PLAYLIST-TYPE:VOD',
    ];
    rows.forEach((r, i) => {
        if (i > 0) lines.push('#EXT-X-DISCONTINUITY');
        lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(r.start_time).toISOString()}`);
        lines.push(`#EXTINF:${durations[i].toFixed(3)},`);
        lines.push(`segment/${r.id}.ts`);
    });
    lines.push('#EXT-X-ENDLIST', '');
    return lines.join('\n');
}

// Un bloque (solo si es de ese vehículo).
async function segment(req, id, blockId) {
    const device = await deviceFor(req, id);
    const row = recorder.block(toId(blockId, 'Bloque'));
    if (!row || row.device_id !== device.id) throw new HttpError(404, 'No encontrado');
    const file = path.resolve(v.recordDir, row.path);
    if (!file.startsWith(path.resolve(v.recordDir)) || !fs.existsSync(file)) throw new HttpError(404, 'Este video ya se borró');
    return file;
}

// Descarga en mp4 (hasta 2 horas), sin recodificar.
async function download(req, res, id, query) {
    const device = await deviceFor(req, id);
    const { from, to, channel } = params(query, MAX_DOWNLOAD_MS);
    const rows = recorder.blocks(device.id, channel, from, to);
    if (!rows.length) throw new HttpError(404, 'No hay video guardado en la nube en ese rango');
    const list = path.join(os.tmpdir(), `vz-${crypto.randomBytes(6).toString('hex')}.txt`);
    fs.writeFileSync(list, rows.map((r) => `file '${path.resolve(v.recordDir, r.path).replace(/'/g, "'\\''")}'`).join('\n'));
    const stamp = new Date(rows[0].start_time).toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const safeName = String(device.name || `vehiculo-${device.id}`).normalize('NFD').replace(/[^\w-]+/g, '-').slice(0, 40);
    res.set('Content-Type', 'video/mp4');
    res.attachment(`${safeName}-canal${channel}-${stamp}.mp4`);
    const child = spawn(v.ffmpeg, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'concat', '-safe', '0', '-i', list,
        '-c', 'copy', '-bsf:a', 'aac_adtstoasc',
        '-movflags', 'frag_keyframe+empty_moov',
        '-f', 'mp4', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.pipe(res);
    const done = () => fs.rm(list, { force: true }, () => {});
    child.on('close', done);
    res.on('close', () => child.kill('SIGKILL'));
}

module.exports = { info, playlist, segment, download };
