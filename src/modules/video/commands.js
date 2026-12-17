const { bcdTime, readBcdTime } = require('./jt808');

// ===================================================================
// Mensajes de video JT1078 (cuerpos). El encabezado lo pone jt808.js.
// ===================================================================

const MSG = {
    GENERAL_RESPONSE: 0x8001,
    REGISTER_RESPONSE: 0x8100,
    LIVE_REQUEST: 0x9101, // en vivo / hablar / escuchar
    LIVE_CONTROL: 0x9102,
    PLAYBACK_REQUEST: 0x9201, // grabaciones de la tarjeta
    PLAYBACK_CONTROL: 0x9202,
    QUERY_FILES: 0x9205,
    QUERY_ATTRIBUTES: 0x9003,
    // JT808: parámetros del equipo (0x007C = modo de despertar, JT1078 tabla 9)
    SET_PARAMS: 0x8103,
    QUERY_PARAMS: 0x8106,
    PARAMS_RESPONSE: 0x0104,
    TERMINAL_CONTROL: 0x8105,
    // JT808: mensaje de texto. Muchas cámaras lo ejecutan como un comando SMS.
    TEXT_MESSAGE: 0x8300,
    // del equipo
    TERMINAL_RESPONSE: 0x0001,
    HEARTBEAT: 0x0002,
    REGISTER: 0x0100,
    AUTH: 0x0102,
    LOCATION: 0x0200,
    LOCATION_BATCH: 0x0704,
    ATTRIBUTES: 0x1003,
    FILE_LIST: 0x1205,
};

// Tipo de datos de 0x9101
const LIVE_TYPE = { av: 0, video: 1, talk: 2, listen: 3 };
// Control de 0x9102
const LIVE_CTRL = { close: 0, switchStream: 1, pause: 2, resume: 3, closeTalk: 4 };
// Control de 0x9202
const PLAY_CTRL = { start: 0, pause: 1, stop: 2, forward: 3, rewind: 4, seek: 5, keyframes: 6 };
// Velocidad (0x9201 / 0x9202)
const SPEED = { 1: 1, 2: 2, 4: 3, 8: 4, 16: 5 };

const server = (host, tcpPort) => {
    const ip = Buffer.from(String(host), 'ascii');
    const ports = Buffer.alloc(4);
    ports.writeUInt16BE(tcpPort, 0);
    ports.writeUInt16BE(0, 2); // sin UDP
    return Buffer.concat([Buffer.from([ip.length]), ip, ports]);
};

// 0x9101: transmitir en vivo (con audio) o hablar.
const liveRequest = ({ host, port, channel, type = 'av', stream = 'main' }) =>
    Buffer.concat([server(host, port), Buffer.from([channel & 0xff, LIVE_TYPE[type] ?? 0, stream === 'sub' ? 1 : 0])]);

// 0x9102: detener / pausar / cambiar calidad.
const liveControl = ({ channel, action = 'close', closeType = 0, stream = 'main' }) =>
    Buffer.from([channel & 0xff, LIVE_CTRL[action] ?? 0, closeType & 0xff, stream === 'sub' ? 1 : 0]);

// 0x9201: reproducir lo grabado entre dos horas.
const playbackRequest = ({ host, port, channel, from, to, speed = 1, stream = 'any', storage = 'any', tz = 0 }) =>
    Buffer.concat([
        server(host, port),
        Buffer.from([
            channel & 0xff,
            0, // audio y video
            stream === 'main' ? 1 : stream === 'sub' ? 2 : 0,
            storage === 'main' ? 1 : storage === 'backup' ? 2 : 0,
            speed > 1 ? 1 : 0, // 0 normal · 1 rápido
            speed > 1 ? SPEED[speed] || 0 : 0,
        ]),
        bcdTime(from, tz),
        to ? bcdTime(to, tz) : Buffer.alloc(6),
    ]);

// 0x9202: pausar, seguir, velocidad, saltar o terminar.
function playbackControl({ channel, action = 'start', speed = 1, at = null, tz = 0 }) {
    return Buffer.concat([
        Buffer.from([channel & 0xff, PLAY_CTRL[action] ?? 0, action === 'forward' || action === 'rewind' ? SPEED[speed] || 1 : 0]),
        action === 'seek' && at ? bcdTime(at, tz) : Buffer.alloc(6),
    ]);
}

// 0x9205: lista de grabaciones (canal 0 = todos).
// media: 0 = audio y video · 3 = video o audio y video (JT1078 tabla 23).
const queryFiles = ({ channel = 0, from, to, tz = 0, media = 0 }) =>
    Buffer.concat([
        Buffer.from([channel & 0xff]),
        bcdTime(from, tz),
        bcdTime(to, tz),
        Buffer.alloc(8), // banderas de alarma: todas
        Buffer.from([media & 0xff, 0, 0]), // tipo · cualquier calidad · cualquier memoria
    ]);

// 0x1205 → { replyTo, files: [{ channel, start, end, alarm, type, stream, storage, size }] }
function parseFileList(body, tz = 0) {
    const replyTo = body.readUInt16BE(0);
    const count = body.readUInt32BE(2);
    const files = [];
    let offset = 6;
    for (let i = 0; i < count && offset + 28 <= body.length; i += 1) {
        const item = body.subarray(offset, offset + 28);
        files.push({
            channel: item[0],
            start: readBcdTime(item.subarray(1, 7), tz),
            end: readBcdTime(item.subarray(7, 13), tz),
            alarm: item.subarray(13, 21).toString('hex') !== '0000000000000000',
            type: ['av', 'audio', 'video'][item[21]] || 'av',
            stream: item[22] === 2 ? 'sub' : 'main',
            storage: item[23] === 2 ? 'backup' : 'main',
            size: item.readUInt32BE(24),
        });
        offset += 28;
    }
    return { replyTo, files };
}

// ===================================================================
// DESPERTAR UNA CÁMARA DORMIDA (JT/T 808-2013 + JT/T 1078-2016)
// ===================================================================
//  · La cámara avisa su estado en la posición 0x0200, extra 0x2A (2 bytes):
//    bit0 = sueño profundo (enlace apagado), bit1 = dormida (enlace vivo).
//  · El parámetro 0x007C (0x8103) dice CÓMO puede despertar: bit0 por
//    condición (alarma/puerta), bit1 por horario, bit2 manual (desde la
//    plataforma). Sin el bit2, el SMS de despertar no hace nada.
//  · El despertar manual es un SMS con el texto «WAKEUPxx» (xx = minutos
//    despierta; 0 = hasta que encienda el motor). Sección 5.8 del 1078.
// ===================================================================

const WAKE_PARAM = 0x007c;

// Extras de una posición 0x0200 → [{ id, data }]
function readExtras(body) {
    const items = [];
    let offset = 28;
    while (offset + 2 <= body.length) {
        const id = body[offset];
        const length = body[offset + 1];
        items.push({ id, data: body.subarray(offset + 2, offset + 2 + length) });
        offset += 2 + length;
    }
    return items;
}

// 0x0200 → { state: 'deep' | 'sleep' | 'awake' | null, ignition }
// extras: los de readExtras(body), si ya se leyeron (para no leerlos otra vez).
function sleepState(body, extras = null) {
    if (!body || body.length < 28) return { state: null, ignition: null };
    const status = body.readUInt32BE(4);
    const io = (extras || readExtras(body)).find((e) => e.id === 0x2a && e.data.length >= 2);
    let state = null;
    if (io) {
        const bits = io.data.readUInt16BE(0);
        if (bits & 0x01) state = 'deep';
        else if (bits & 0x02) state = 'sleep';
        else state = 'awake';
    }
    return { state, ignition: Boolean(status & 0x01) };
}

// Alarmas de video que la cámara pone en su posición (JT/T 1078, tabla 13):
//  0x14 (4 bytes) bit 2 = falla de la unidad de almacenamiento (SD)
//  0x15 (4 bytes) canales sin señal de video (bit 0 = canal 1)
//  0x17 (2 bytes) memorias con falla: bits 0–11 principales, 12–15 de respaldo
// Devuelve null si la posición no trae ninguna.
function videoAlarms(body, known = null) {
    if (!body || body.length < 28) return null;
    const extras = known || readExtras(body);
    const value = (id, size) => {
        const e = extras.find((x) => x.id === id && x.data.length >= size);
        if (!e) return null;
        return size === 4 ? e.data.readUInt32BE(0) : e.data.readUInt16BE(0);
    };
    const video = value(0x14, 4);
    const lost = value(0x15, 4);
    const storage = value(0x17, 2);
    if (video === null && lost === null && storage === null) return null;
    const lostChannels = [];
    for (let bit = 0; bit < 32; bit += 1) if (lost !== null && lost & (2 ** bit)) lostChannels.push(bit + 1);
    return {
        storageFault: Boolean((storage ?? 0) & 0x0fff) || Boolean((video ?? 0) & 0x04),
        backupFault: Boolean((storage ?? 0) & 0xf000),
        lostChannels,
        raw: {
            x14: video === null ? null : video.toString(16).padStart(8, '0'),
            x15: lost === null ? null : lost.toString(16).padStart(8, '0'),
            x17: storage === null ? null : storage.toString(16).padStart(4, '0'),
        },
    };
}

// Reloj de la cámara: la hora de la posición 0x0200 (BCD, bytes 22–27)
// comparada con la hora real. Devuelve su diferencia con UTC en minutos
// (múltiplo de 15) o null si no cuadra (posición vieja o sin hora).
function clockOffset(body, now = Date.now()) {
    if (!body || body.length < 28) return null;
    const asUtc = readBcdTime(body.subarray(22, 28), 0);
    if (!asUtc) return null;
    const minutes = (asUtc.getTime() - now) / 60000;
    const rounded = Math.round(minutes / 15) * 15 || 0;
    if (Math.abs(minutes - rounded) > 2 || Math.abs(rounded) > 14 * 60) return null;
    return rounded;
}

// 0x8103: fijar parámetros [{ id, value: Buffer }]
function setParams(list) {
    const items = list.map(({ id, value }) => {
        const head = Buffer.alloc(5);
        head.writeUInt32BE(id, 0);
        head.writeUInt8(value.length & 0xff, 4);
        return Buffer.concat([head, value]);
    });
    return Buffer.concat([Buffer.from([list.length & 0xff]), ...items]);
}

// 0x8106: consultar parámetros [id…]
function queryParams(ids) {
    const body = Buffer.alloc(1 + ids.length * 4);
    body.writeUInt8(ids.length & 0xff, 0);
    ids.forEach((id, i) => body.writeUInt32BE(id, 1 + i * 4));
    return body;
}

// 0x0104 → { replyTo, params: [{ id, value }] }
function parseParamsResponse(body) {
    if (!body || body.length < 3) return null;
    const replyTo = body.readUInt16BE(0);
    const count = body[2];
    const params = [];
    let offset = 3;
    for (let i = 0; i < count && offset + 5 <= body.length; i += 1) {
        const id = body.readUInt32BE(offset);
        const length = body[offset + 4];
        params.push({ id, value: Buffer.from(body.subarray(offset + 5, offset + 5 + length)) });
        offset += 5 + length;
    }
    return { replyTo, params };
}

// Valor de 0x007C (20 bytes) → { conditional, timed, manual, raw }
function parseWakeMode(value) {
    const mode = value && value.length ? value[0] : 0;
    return { conditional: Boolean(mode & 0x01), timed: Boolean(mode & 0x02), manual: Boolean(mode & 0x04), raw: value ? value.toString('hex') : '' };
}

// Valor de 0x007C con el despertar manual activado, sin tocar lo demás.
function wakeModeWithManual(current) {
    const value = Buffer.alloc(20);
    if (current && current.length) current.subarray(0, 20).copy(value);
    value[0] |= 0x04;
    return value;
}

// Texto del SMS de despertar (JT/T 1078 5.8): WAKEUP + minutos.
const wakeSms = (minutes) => `WAKEUP${Math.max(0, Math.min(65535, Math.round(Number(minutes) || 0)))}`;

const AUDIO_CODECS = { 6: 'g711a', 7: 'g711u', 8: 'g726', 19: 'aac', 26: 'adpcm' };
const VIDEO_CODECS = { 98: 'h264', 99: 'h265' };

// 0x1003 → capacidades de audio y video.
function parseAttributes(body) {
    if (body.length < 10) return null;
    return {
        audioCodec: AUDIO_CODECS[body[0]] || `tipo ${body[0]}`,
        audioChannels: body[1],
        audioOutput: Boolean(body[6]),
        videoCodec: VIDEO_CODECS[body[7]] || `tipo ${body[7]}`,
        maxAudioChannels: body[8],
        maxVideoChannels: body[9],
    };
}

// 0x8300: texto para la cámara. Bandera 0x01 (igual que Traccar con los
// equipos Jimi); en JT808-2019 va además el tipo de texto (1 = aviso).
function textMessage(text, version2019 = false) {
    const head = version2019 ? Buffer.from([0x01, 0x01]) : Buffer.from([0x01]);
    return Buffer.concat([head, Buffer.from(String(text), 'latin1')]);
}

// Respuestas de texto de la cámara a un comando (0x6006 Jimi, 0x0900
// transparente, 0x0300): se queda solo con lo legible.
const TEXT_REPLIES = [0x6006, 0x0900, 0x0300];
function replyText(body) {
    const runs = body.toString('latin1').match(/[\x20-\x7e\r\n\t]{2,}/g) || [];
    return runs.join(' ').replace(/\s+/g, ' ').trim() || null;
}

// Respuesta general de la plataforma (0x8001).
function generalResponse(flowId, msgId, result = 0) {
    const body = Buffer.alloc(5);
    body.writeUInt16BE(flowId, 0);
    body.writeUInt16BE(msgId, 2);
    body.writeUInt8(result, 4);
    return body;
}

// Respuesta al registro (0x8100): resultado 0 + código de autenticación.
function registerResponse(flowId, authCode) {
    const head = Buffer.alloc(3);
    head.writeUInt16BE(flowId, 0);
    head.writeUInt8(0, 2);
    return Buffer.concat([head, Buffer.from(authCode, 'ascii')]);
}

// Respuesta del equipo (0x0001): { replyTo, msgId, result }
function parseTerminalResponse(body) {
    if (body.length < 5) return null;
    return { replyTo: body.readUInt16BE(0), msgId: body.readUInt16BE(2), result: body[4] };
}

module.exports = {
    MSG,
    textMessage,
    TEXT_REPLIES,
    replyText,
    WAKE_PARAM,
    readExtras,
    sleepState,
    videoAlarms,
    clockOffset,
    setParams,
    queryParams,
    parseParamsResponse,
    parseWakeMode,
    wakeModeWithManual,
    wakeSms,
    AUDIO_CODECS,
    VIDEO_CODECS,
    liveRequest,
    liveControl,
    playbackRequest,
    playbackControl,
    queryFiles,
    parseFileList,
    parseAttributes,
    generalResponse,
    registerResponse,
    parseTerminalResponse,
};
