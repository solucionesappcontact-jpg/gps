const net = require('net');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const config = require('../../config/env');
const jt808 = require('./jt808');
const cmd = require('./commands');
const { createLogLimiter } = require('../../utils/logLimit');

// ===================================================================
// PASARELA JT808 PROPIA ("segundo servidor", VIDEO_GATEWAY_PORT = 6026)
// ===================================================================
// Las cámaras que permiten DOS servidores (ST600, TrackerKing…) se
// conectan a Traccar (posiciones) Y aquí. Por esta conexión:
//   · recibimos la LISTA de grabaciones (0x1205) que Traccar descarta,
//   · las capacidades de la cámara (0x1003),
//   · y enviamos los comandos de video directo, sin pasar por Traccar.
// Aquí no se guardan posiciones: solo se responde para que la cámara
// mantenga la conexión.
// ===================================================================

const v = config.video;
const sessions = new Map(); // id normalizado → conexión
// Avisa de cada posición (0x0200 / 0x0704) a quien escuche (eventos ADAS/DSM).
const events = new EventEmitter();
const normalizeId = (id) => String(id || '').replace(/^0+/, '');
// Sin ningún mensaje de la cámara en este tiempo, la conexión quedó colgada.
const STALE_MS = 3 * 60_000;
// Mensajes en varias partes que no se completan en este tiempo se descartan.
const PARTS_MS = 60_000;
const EMPTY = Buffer.alloc(0);
// Registro con tope por minuto (muchas cámaras no deben llenar el registro).
const allowLog = createLogLimiter({ perMinute: config.video.logLinesPerMinute, label: '[EVENTOS]' });

class GatewaySession {
    constructor(socket) {
        this.socket = socket;
        this.ids = [];
        this.idBuf = null;
        this.version = 2013;
        this.protocolVersion = 1;
        this.flow = 0;
        this.pending = new Map(); // flowId → { resolve, reject, timer, expect }
        this.parts = new Map(); // subpaquetes por mensaje
        this.connectedAt = Date.now();
        this.lastSeen = Date.now();
        this.attributes = null;
        // Estado de sueño que avisó la cámara (extra 0x2A de la posición).
        this.sleep = null; // 'deep' | 'sleep' | 'awake' | null
        this.sleepAt = null;
        this.ignition = null;
        // Diferencia del reloj de la cámara con UTC, en minutos (de su posición).
        this.clockOffset = null;
    }

    nextFlow() {
        this.flow = (this.flow + 1) & 0xffff;
        return this.flow;
    }

    frame(msgId, body, flowId) {
        return jt808.buildFrame({
            msgId,
            uniqueId: this.ids[0],
            idBuf: this.idBuf,
            body,
            version: this.version,
            protocolVersion: this.protocolVersion,
            flowId: flowId ?? this.nextFlow(),
        });
    }

    reply(msg, result = 0) {
        this.socket.write(this.frame(cmd.MSG.GENERAL_RESPONSE, cmd.generalResponse(msg.flowId, msg.msgId, result)));
    }

    // Envía un comando. expect: id del mensaje de respuesta (0x0001 por defecto).
    send(msgId, body, { expect = cmd.MSG.TERMINAL_RESPONSE, timeoutMs = 15000 } = {}) {
        const flowId = this.nextFlow();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(flowId);
                reject(this.timeoutError());
            }, timeoutMs);
            this.pending.set(flowId, { resolve, reject, timer, expect, msgId });
            this.socket.write(this.frame(msgId, body, flowId));
        });
    }

    // Por qué no contestó (para que el usuario sepa qué hacer). Sigue siendo
    // 504: el despertar por SMS lo toma como «la cámara no escucha».
    timeoutError() {
        const quiet = Date.now() - this.lastSeen;
        let reason = null;
        let message = 'La cámara no respondió a tiempo';
        if (quiet > STALE_MS) {
            reason = 'stale';
            message = `La cámara no respondió: no le manda nada a la pasarela desde hace ${Math.round(quiet / 60000)} min. Se apagó o perdió la señal y la conexión quedó colgada; espera a que vuelva a conectarse.`;
        } else if (this.sleep === 'sleep' || this.sleep === 'deep' || (this.sleep !== 'awake' && this.ignition === false)) {
            reason = 'asleep';
            message = 'La cámara no respondió: el vehículo está apagado y la cámara en reposo. Sigue mandando su ubicación, pero no atiende el video ni los comandos hasta que se enciende el vehículo o se la despierta por SMS.';
        }
        return Object.assign(new Error(message), { status: 504, reason });
    }

    settle(flowId, msgType, value) {
        const entry = this.pending.get(flowId);
        // «Reproducir» (0x9201): la norma JT/T 1078 dice que la cámara contesta
        // con la lista de lo que va a reproducir (0x1205); otras mandan 0x0001.
        const playbackList = msgType === cmd.MSG.FILE_LIST && entry?.msgId === cmd.MSG.PLAYBACK_REQUEST;
        if (!entry || (entry.expect !== msgType && !playbackList)) return false;
        clearTimeout(entry.timer);
        this.pending.delete(flowId);
        entry.resolve(value);
        return true;
    }
}

function register(session, msg) {
    // Si la conexión cambió de identificador, se sueltan los anteriores.
    session.ids.forEach((id) => {
        if (!msg.ids.includes(id) && sessions.get(normalizeId(id)) === session) sessions.delete(normalizeId(id));
    });
    session.ids = msg.ids;
    session.idBuf = Buffer.from(msg.idBuf);
    session.version = msg.version;
    session.protocolVersion = msg.protocolVersion ?? 1;
    msg.ids.forEach((id) => {
        const previous = sessions.get(normalizeId(id));
        if (previous && previous !== session) previous.socket.destroy();
        sessions.set(normalizeId(id), session);
    });
    // Quien espera a que la cámara se conecte (despertar) se entera aquí.
    events.emit('connected', { ids: msg.ids, session });
}

function handleMessage(session, raw) {
    let msg = jt808.parseFrame(raw);
    if (!msg || !msg.valid) return;
    session.lastSeen = Date.now();
    if (!session.ids.length || session.ids[0] !== msg.ids[0]) register(session, msg);

    // Mensajes en varias partes (listas largas de grabaciones).
    if (msg.subpackage && msg.subpackage.total > 1) {
        const key = msg.msgId;
        const store = session.parts.get(key) || { total: msg.subpackage.total, chunks: new Map(), first: null, at: Date.now() };
        store.chunks.set(msg.subpackage.index, msg.body);
        if (msg.subpackage.index === 1) store.first = msg;
        session.parts.set(key, store);
        session.reply(msg);
        if (store.chunks.size < store.total || !store.first) return;
        session.parts.delete(key);
        const body = Buffer.concat([...store.chunks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b));
        msg = { ...store.first, body, subpackage: null };
    }

    switch (msg.msgId) {
        case cmd.MSG.REGISTER: {
            // Código de autenticación estable por equipo.
            const code = crypto.createHash('sha1').update(`vz:${msg.ids[0]}`).digest('hex').slice(0, 12);
            session.socket.write(session.frame(cmd.MSG.REGISTER_RESPONSE, cmd.registerResponse(msg.flowId, code)));
            return;
        }
        case cmd.MSG.TERMINAL_RESPONSE: {
            const response = cmd.parseTerminalResponse(msg.body);
            if (response) session.settle(response.replyTo, cmd.MSG.TERMINAL_RESPONSE, response);
            return;
        }
        case cmd.MSG.FILE_LIST: {
            const tz = session.tz || 0;
            const list = cmd.parseFileList(msg.body, tz);
            session.settle(list.replyTo, cmd.MSG.FILE_LIST, list);
            session.reply(msg);
            return;
        }
        case cmd.MSG.ATTRIBUTES: {
            session.attributes = cmd.parseAttributes(msg.body);
            // 0x1003 no trae el nº del pedido: se resuelve el más antiguo esperando.
            const waiting = [...session.pending.entries()].find(([, e]) => e.expect === cmd.MSG.ATTRIBUTES);
            if (waiting) session.settle(waiting[0], cmd.MSG.ATTRIBUTES, session.attributes);
            return;
        }
        case cmd.MSG.PARAMS_RESPONSE: {
            const response = cmd.parseParamsResponse(msg.body);
            if (response) session.settle(response.replyTo, cmd.MSG.PARAMS_RESPONSE, response);
            session.reply(msg);
            return;
        }
        case cmd.MSG.LOCATION:
        case cmd.MSG.LOCATION_BATCH: {
            session.reply(msg);
            let extras = null;
            if (msg.msgId === cmd.MSG.LOCATION) {
                // Los datos extra de la posición se leen una sola vez para todos.
                extras = msg.body.length >= 28 ? cmd.readExtras(msg.body) : [];
                noteAlarmFlags(session, msg.body);
                const { state, ignition } = cmd.sleepState(msg.body, extras);
                if (state) {
                    session.sleep = state;
                    session.sleepAt = Date.now();
                }
                if (ignition !== null) session.ignition = ignition;
                // Zona horaria del reloj de la cámara (para pedir grabaciones).
                const clock = cmd.clockOffset(msg.body);
                if (clock !== null) session.clockOffset = clock;
                // Estado de la memoria SD y de los canales (alarmas de video).
                const health = cmd.videoAlarms(msg.body, extras);
                if (health) {
                    const before = session.health?.raw;
                    const changed = !before || before.x14 !== health.raw.x14 || before.x15 !== health.raw.x15 || before.x17 !== health.raw.x17;
                    session.health = { ...health, at: Date.now() };
                    if (changed && allowLog('memoria SD')) {
                        const lost = health.lostChannels.length ? health.lostChannels.join(', ') : 'ninguno';
                        console.log(`[VIDEO] Pasarela: ${session.ids[0]} memoria SD ${health.storageFault ? 'CON FALLA' : 'sin falla'} · canales sin señal: ${lost} (0x14=${health.raw.x14} 0x15=${health.raw.x15} 0x17=${health.raw.x17})`);
                    }
                }
            }
            events.emit('location', { ids: session.ids, msgId: msg.msgId, body: msg.body, extras });
            return;
        }
        default:
            // Respuesta de texto a un comando enviado como mensaje (0x8300).
            if (cmd.TEXT_REPLIES.includes(msg.msgId)) {
                const text = cmd.replyText(msg.body);
                if (text) events.emit('text', { ids: session.ids, text });
            }
            else noteUnknown(session, msg);
            // autenticación, latido…: se responde «OK».
            session.reply(msg);
    }
}

// Para revisar en el registro (pm2 logs) mensajes que la pasarela no usa:
// algunas cámaras mandan sus alarmas en mensajes propios. Se anotan las 5
// primeras veces de cada tipo por conexión, con la hora y su contenido.
const ROUTINE = new Set([0x0002, 0x0003, 0x0102]); // latido, baja, autenticación
function noteUnknown(session, msg) {
    if (ROUTINE.has(msg.msgId)) return;
    if (!session.unknown) session.unknown = new Map();
    const times = (session.unknown.get(msg.msgId) || 0) + 1;
    session.unknown.set(msg.msgId, times);
    if (times > 5 || !allowLog('mensajes desconocidos')) return;
    console.log(`[EVENTOS] ${new Date().toISOString()} ${session.ids[0]} mandó el mensaje 0x${msg.msgId.toString(16).padStart(4, '0')} (${msg.body.length} bytes): ${msg.body.toString('hex').slice(0, 240)}`);
}

// Alarmas de la norma JT808 (los 4 primeros bytes de la posición): se anota
// cada vez que cambian, con los bits encendidos.
function noteAlarmFlags(session, body) {
    if (!body || body.length < 4) return;
    const flags = body.readUInt32BE(0);
    if (session.alarmFlags === flags) return;
    const first = session.alarmFlags === undefined;
    session.alarmFlags = flags;
    if ((first && !flags) || !allowLog('alarmas JT808')) return;
    const bits = [];
    for (let bit = 0; bit < 32; bit += 1) if (flags & (2 ** bit)) bits.push(bit);
    console.log(`[EVENTOS] ${new Date().toISOString()} ${session.ids[0]} alarmas JT808 de la posición: 0x${flags.toString(16).padStart(8, '0')} (bits encendidos: ${bits.length ? bits.join(', ') : 'ninguno'})`);
}

function handleConnection(socket) {
    const session = new GatewaySession(socket);
    let rest = EMPTY;
    socket.setTimeout(10 * 60_000, () => socket.destroy());
    socket.on('data', (chunk) => {
        rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
        if (rest.length > 1024 * 1024) rest = rest.subarray(-4096);
        const { frames, rest: left } = jt808.splitFrames(rest);
        // Solo se copia lo que sobra (una trama a medias), casi siempre nada.
        rest = left.length ? Buffer.from(left) : EMPTY;
        frames.forEach((frame) => {
            try {
                handleMessage(session, frame);
            } catch (error) {
                console.warn('[VIDEO] Pasarela: mensaje no válido:', error.message);
            }
        });
    });
    socket.on('close', () => {
        session.pending.forEach((entry) => {
            clearTimeout(entry.timer);
            entry.reject(Object.assign(new Error('La cámara se desconectó'), { status: 503 }));
        });
        session.ids.forEach((id) => {
            if (sessions.get(normalizeId(id)) === session) sessions.delete(normalizeId(id));
        });
    });
    socket.on('error', () => {});
}

// Limpieza de memoria: mensajes en partes que nunca se completaron y
// conexiones cerradas que quedaron en la lista.
setInterval(() => {
    const now = Date.now();
    sessions.forEach((session, id) => {
        if (session.socket.destroyed) {
            sessions.delete(id);
            return;
        }
        session.parts.forEach((store, key) => {
            if (now - store.at > PARTS_MS) session.parts.delete(key);
        });
    });
}, 60_000).unref();

let server = null;
function startServer() {
    if (server || !v.enabled || !v.gatewayEnabled) return server;
    server = net.createServer(handleConnection);
    server.on('error', (error) => console.error(`[VIDEO] No se pudo abrir el puerto de la pasarela ${v.gatewayPort}:`, error.message));
    server.listen(v.gatewayPort, () => console.log(`[VIDEO] Pasarela JT808 escuchando en el puerto ${v.gatewayPort}`));
    return server;
}

function stopServer() {
    if (server) server.close();
    server = null;
}

const sessionFor = (uniqueId) => {
    const session = sessions.get(normalizeId(uniqueId));
    return session && !session.socket.destroyed ? session : null;
};

// Espera (hasta timeoutMs) a que la cámara se conecte y registre.
function waitForSession(uniqueId, timeoutMs = 120000) {
    const existing = sessionFor(uniqueId);
    if (existing) return Promise.resolve(existing);
    const wanted = normalizeId(uniqueId);
    return new Promise((resolve, reject) => {
        const onConnected = ({ ids, session }) => {
            if (!ids.some((id) => normalizeId(id) === wanted)) return;
            clearTimeout(timer);
            events.off('connected', onConnected);
            resolve(session);
        };
        const timer = setTimeout(() => {
            events.off('connected', onConnected);
            reject(Object.assign(new Error('La cámara no se conectó a la pasarela'), { status: 504 }));
        }, timeoutMs);
        events.on('connected', onConnected);
    });
}

const sleepInfo = (s) => (s ? { state: s.sleep, at: s.sleepAt ? new Date(s.sleepAt).toISOString() : null, ignition: s.ignition } : null);

const status = () => [...new Set(sessions.values())].map((s) => ({
    ids: s.ids,
    version: s.version,
    connectedAt: new Date(s.connectedAt).toISOString(),
    lastSeen: new Date(s.lastSeen).toISOString(),
    attributes: s.attributes,
    clockOffset: s.clockOffset,
    health: s.health || null,
    sleep: sleepInfo(s),
}));

module.exports = { startServer, stopServer, sessionFor, waitForSession, sleepInfo, status, events, _sessions: sessions };
