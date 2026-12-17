const net = require('net');
const fs = require('fs');
const path = require('path');
const config = require('../../config/env');
const jt808 = require('../video/jt808');
const service = require('./service');

// ===================================================================
// SERVIDOR DE ADJUNTOS (fotos y videos de los eventos ADAS/DSM)
// Norma T/JSATL12 — VIDEO_ATTACHMENT_PORT (6027 por defecto)
// ===================================================================
// Después del pedido 0x9208, la cámara se conecta aquí y:
//   0x1210  dice qué archivos tiene el evento (nombre y tamaño)  → 0x8001
//   0x1211  avisa que empieza un archivo                         → 0x8001
//   «01cd»  envía los datos: 30 31 63 64 · nombre(50) · desde(4) · largo(4) · datos
//   0x1212  avisa que terminó un archivo                         → 0x9212
//           (si faltan partes se le piden otra vez en 0x9212)
// ===================================================================

const v = config.video;
const MSG = { RESPONSE: 0x8001, INFO: 0x1210, FILE_INFO: 0x1211, FILE_DONE: 0x1212, FILE_DONE_REPLY: 0x9212 };
const STREAM_MAGIC = Buffer.from([0x30, 0x31, 0x63, 0x64]);
const STREAM_HEADER = 4 + 50 + 4 + 4;
const MAX_BUFFER = 4 * 1024 * 1024;

const readName = (buf, offset) => {
    const length = buf[offset];
    return { name: buf.subarray(offset + 1, offset + 1 + length).toString('utf8').replace(/\0/g, '').trim(), next: offset + 1 + length };
};

// Partes recibidas de un archivo → lo que falta.
function missingRanges(ranges, size) {
    const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
    const missing = [];
    let cursor = 0;
    sorted.forEach(([start, end]) => {
        if (start > cursor) missing.push([cursor, start - cursor]);
        cursor = Math.max(cursor, end);
    });
    if (cursor < size) missing.push([cursor, size - cursor]);
    return missing;
}

const receivedBytes = (ranges) => {
    const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
    let total = 0;
    let cursor = 0;
    sorted.forEach(([start, end]) => {
        const from = Math.max(start, cursor);
        if (end > from) total += end - from;
        cursor = Math.max(cursor, end);
    });
    return total;
};

class AttachmentSession {
    constructor(socket) {
        this.socket = socket;
        this.event = null;
        this.files = new Map(); // nombre → { row, fd, ranges, size }
        this.buffer = Buffer.alloc(0);
        this.header = null; // del último mensaje JT808 (para responder igual)
    }

    frame(msgId, body) {
        const h = this.header;
        return jt808.buildFrame({ msgId, idBuf: h.idBuf, uniqueId: h.uniqueId, body, version: h.version, protocolVersion: h.protocolVersion ?? 1 });
    }

    reply(msg, result = 0) {
        const body = Buffer.alloc(5);
        body.writeUInt16BE(msg.flowId, 0);
        body.writeUInt16BE(msg.msgId, 2);
        body.writeUInt8(result, 4);
        this.socket.write(this.frame(MSG.RESPONSE, body));
    }

    fileFor(name, size, typeByte) {
        if (!this.event) return null;
        let entry = this.files.get(name);
        if (!entry) {
            const row = service.addFile(this.event, { name, size, typeByte });
            entry = { row, fd: null, ranges: [], size: Number(size) || row.size || 0 };
            this.files.set(name, entry);
        } else if (size && !entry.size) {
            entry.size = Number(size);
        }
        return entry;
    }

    // ---- mensajes JT808 ----
    handleFrame(raw) {
        const msg = jt808.parseFrame(raw);
        if (!msg || !msg.valid) return;
        this.header = msg;
        const b = msg.body;
        switch (msg.msgId) {
            case MSG.INFO: {
                // terminal(7) · identificación(16) · número de alarma(32) · tipo(1) · cantidad(1) · lista
                if (b.length < 57) return this.reply(msg, 1);
                const number = b.subarray(23, 55).toString('ascii');
                this.event = service.eventByNumber(number);
                if (!this.event) return this.reply(msg, 1);
                let offset = 57;
                for (let i = 0; i < b[56] && offset < b.length; i += 1) {
                    const { name, next } = readName(b, offset);
                    const size = b.length >= next + 4 ? b.readUInt32BE(next) : 0;
                    offset = next + 4;
                    if (name) this.fileFor(name, size, undefined);
                }
                return this.reply(msg);
            }
            case MSG.FILE_INFO: {
                const { name, next } = readName(b, 0);
                if (!this.event || !name) return this.reply(msg, 1);
                this.fileFor(name, b.length >= next + 5 ? b.readUInt32BE(next + 1) : 0, b[next]);
                return this.reply(msg);
            }
            case MSG.FILE_DONE: {
                const { name, next } = readName(b, 0);
                const typeByte = b[next];
                const entry = this.fileFor(name, b.length >= next + 5 ? b.readUInt32BE(next + 1) : 0, typeByte);
                const missing = entry ? missingRanges(entry.ranges, entry.size) : [];
                const nameBuf = Buffer.from(name, 'utf8');
                const head = Buffer.concat([Buffer.from([nameBuf.length]), nameBuf, Buffer.from([typeByte || 0, missing.length ? 1 : 0, Math.min(missing.length, 255)])]);
                const list = Buffer.alloc(Math.min(missing.length, 255) * 8);
                missing.slice(0, 255).forEach(([offset, length], i) => {
                    list.writeUInt32BE(offset, i * 8);
                    list.writeUInt32BE(length, i * 8 + 4);
                });
                this.socket.write(this.frame(MSG.FILE_DONE_REPLY, Buffer.concat([head, list])));
                if (entry && !missing.length) this.complete(name, entry);
                return undefined;
            }
            default:
                return this.reply(msg);
        }
    }

    // ---- datos del archivo ----
    handleData(name, offset, data) {
        const entry = this.files.get(name) || this.fileFor(name, 0, undefined);
        if (!entry) return;
        const max = v.attachmentMaxMb * 1024 * 1024;
        if (offset + data.length > max) return;
        if (entry.fd === null) {
            const target = path.join(v.eventsDir, entry.row.path);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            entry.fd = fs.openSync(target, fs.existsSync(target) ? 'r+' : 'w+');
        }
        fs.writeSync(entry.fd, data, 0, data.length, offset);
        entry.ranges.push([offset, offset + data.length]);
        service.setProgress(entry.row.id, receivedBytes(entry.ranges));
    }

    complete(name, entry) {
        if (entry.fd !== null) fs.closeSync(entry.fd);
        entry.fd = null;
        service.finishFile(this.event, entry.row);
        this.files.delete(name);
    }

    // ---- separar lo que llega: tramas 7E…7E y bloques «01cd» ----
    feed(chunk) {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
        if (this.buffer.length > MAX_BUFFER + STREAM_HEADER) {
            this.socket.destroy();
            return;
        }
        for (;;) {
            const buf = this.buffer;
            if (!buf.length) return;
            if (buf[0] === 0x7e) {
                const end = buf.indexOf(0x7e, 1);
                if (end < 0) return;
                if (end === 1) {
                    this.buffer = buf.subarray(1);
                    continue;
                }
                this.buffer = buf.subarray(end + 1);
                try {
                    this.handleFrame(buf.subarray(0, end + 1));
                } catch (error) {
                    console.warn('[VIDEO] Adjuntos: mensaje no válido:', error.message);
                }
                continue;
            }
            if (buf.length >= 4 && buf.subarray(0, 4).equals(STREAM_MAGIC)) {
                if (buf.length < STREAM_HEADER) return;
                const length = buf.readUInt32BE(58);
                if (length > MAX_BUFFER) {
                    this.socket.destroy();
                    return;
                }
                if (buf.length < STREAM_HEADER + length) return;
                const name = buf.subarray(4, 54).toString('utf8').replace(/\0/g, '').trim();
                const offset = buf.readUInt32BE(54);
                const data = Buffer.from(buf.subarray(STREAM_HEADER, STREAM_HEADER + length));
                this.buffer = buf.subarray(STREAM_HEADER + length);
                try {
                    this.handleData(name, offset, data);
                } catch (error) {
                    console.warn('[VIDEO] Adjuntos: no se pudo guardar:', error.message);
                }
                continue;
            }
            // Basura: saltar hasta el próximo inicio conocido.
            const nextFrame = buf.indexOf(0x7e, 1);
            const nextData = buf.indexOf(STREAM_MAGIC, 1);
            const next = [nextFrame, nextData].filter((i) => i > 0);
            if (!next.length) {
                this.buffer = buf.length > 3 ? buf.subarray(-3) : buf;
                return;
            }
            this.buffer = buf.subarray(Math.min(...next));
        }
    }

    close() {
        this.files.forEach((entry) => {
            if (entry.fd !== null) fs.closeSync(entry.fd);
        });
        this.files.clear();
    }
}

let server = null;
function startServer() {
    if (server || !v.enabled || !v.attachmentEnabled) return server;
    server = net.createServer((socket) => {
        const session = new AttachmentSession(socket);
        socket.setTimeout(5 * 60_000, () => socket.destroy());
        socket.on('data', (chunk) => session.feed(chunk));
        socket.on('close', () => session.close());
        socket.on('error', () => {});
    });
    server.on('error', (error) => console.error(`[VIDEO] No se pudo abrir el puerto de adjuntos ${v.attachmentPort}:`, error.message));
    server.listen(v.attachmentPort, () => console.log(`[VIDEO] Servidor de adjuntos (fotos de eventos) en el puerto ${v.attachmentPort}`));
    return server;
}

function stopServer() {
    if (server) server.close();
    server = null;
}

module.exports = { startServer, stopServer, missingRanges, receivedBytes, AttachmentSession };
