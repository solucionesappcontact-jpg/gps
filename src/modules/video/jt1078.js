// ===================================================================
// JT1078: paquetes de audio y video que envía la cámara (JT/T 1078-2016)
// ===================================================================
//  30 31 63 64 | V/P/X/CC | M/PT | nº(2) | SIM(6 o 10) | canal | tipo/subpaquete
//  | marca de tiempo(8) | [intervalo I(2) · intervalo frame(2)] | largo(2) | datos
// PT: 98 H.264 · 99 H.265 · 6 G.711A · 7 G.711U · 19 AAC · 8 G.726 · 26 ADPCM
// tipo: 0 I · 1 P · 2 B · 3 audio · 4 transparente
// subpaquete: 0 completo · 1 primero · 2 último · 3 intermedio
// ===================================================================

const { idsOf } = require('./jt808');

const MAGIC = Buffer.from([0x30, 0x31, 0x63, 0x64]);
const PAYLOAD = { 98: 'h264', 99: 'h265', 6: 'g711a', 7: 'g711u', 19: 'aac', 8: 'g726', 26: 'adpcm' };

// Paquete leído. Los identificadores del equipo (ids) se calculan solo si
// alguien los pide (al asociar la conexión a una sesión) y quedan en caché
// por SIM; no hace falta hacerlo con cada paquete.
class Packet {
    get ids() {
        return idsOf(this.sim).ids;
    }
}

// Lee un paquete en «start» suponiendo un SIM de 6 bytes (2016) o 10 (2019).
// Devuelve { packet, end }, 'incomplete' o 'invalid'.
function parseAt(buffer, start, simLength) {
    let p = start + 4;
    p += 1; // V/P/X/CC
    const payloadType = buffer[p] & 0x7f;
    p += 1;
    const sequence = buffer.readUInt16BE(p);
    p += 2;
    if (buffer.length - p < simLength + 2) return 'incomplete';
    const sim = buffer.subarray(p, p + simLength);
    p += simLength;
    const channel = buffer[p];
    p += 1;
    const dataType = buffer[p] >> 4;
    const subpackage = buffer[p] & 0x0f;
    p += 1;
    if (dataType > 4 || subpackage > 3) return 'invalid';
    let timestamp = null;
    if (dataType !== 4) {
        if (buffer.length - p < 8) return 'incomplete';
        timestamp = Number(buffer.readBigUInt64BE(p));
        p += 8;
    }
    if (dataType <= 2) p += 4; // intervalos (solo video)
    if (buffer.length - p < 2) return 'incomplete';
    const length = buffer.readUInt16BE(p);
    p += 2;
    if (length > 4096 * 4) return 'invalid';
    if (buffer.length - p < length) return 'incomplete';
    const end = p + length;
    // Lo que sigue debe ser otro paquete (o el final de lo recibido).
    if (buffer.length - end >= 4 && !buffer.subarray(end, end + 4).equals(MAGIC)) return 'invalid';
    const packet = Object.assign(new Packet(), {
        payloadType,
        codec: PAYLOAD[payloadType] || null,
        sequence,
        sim,
        channel,
        dataType,
        kind: dataType === 3 ? 'audio' : dataType === 4 ? 'data' : 'video',
        keyframe: dataType === 0,
        subpackage,
        timestamp,
        body: buffer.subarray(p, end),
    });
    return { end, packet };
}

// Lee todos los paquetes completos de un búfer. Devuelve { packets, rest }.
function readPackets(buffer) {
    const packets = [];
    let offset = 0;
    while (offset < buffer.length) {
        const start = buffer.indexOf(MAGIC, offset);
        if (start < 0) return { packets, rest: buffer.subarray(Math.max(offset, buffer.length - 3)) };
        if (buffer.length - start < 16) return { packets, rest: buffer.subarray(start) };
        // SIM de 10 bytes (2019) suele empezar con ceros; si no encaja, se prueba el otro
        // (solo entonces: casi siempre el primero sirve).
        const [firstLength, secondLength] = buffer.readUInt16BE(start + 8) === 0 ? [10, 6] : [6, 10];
        const first = parseAt(buffer, start, firstLength);
        const found = typeof first === 'object' ? first : parseAt(buffer, start, secondLength);
        if (typeof found === 'object') {
            packets.push(found.packet);
            offset = found.end;
            continue;
        }
        if (first === 'incomplete' || found === 'incomplete') return { packets, rest: buffer.subarray(start) };
        offset = start + 4; // dato corrupto: se busca el siguiente encabezado
    }
    return { packets, rest: Buffer.alloc(0) };
}

// Une los subpaquetes de un mismo cuadro de video. Llama onFrame(frame).
//
// Cuadros dañados: si se perdió un paquete en el camino (señal débil), el
// cuadro queda incompleto y el navegador no lo puede leer (se traba la
// grabación). Por el número de paquete se nota el hueco: ese cuadro no se
// entrega, ni los que dependen de él, hasta el siguiente cuadro completo
// (I). Se pierde un instante en vez de dañar el video.
// La cámara numera sus paquetes todos seguidos (audio y video) o cada tipo
// por su lado: se aceptan las dos formas. Recién se confía en la
// numeración después de TRUST_AFTER paquetes de video seguidos sin huecos
// (hay equipos que no la llevan bien); si falla demasiado, se deja de usar.
// Los datos de cada paquete NO se copian: son partes del búfer recibido, que
// nadie modifica; la única copia es al unir los subpaquetes de un cuadro.
const TRUST_AFTER = 30;
const WINDOW = 200;
const MAX_GAP_RATE = 0.3;

class FrameAssembler {
    constructor(onFrame) {
        this.onFrame = onFrame;
        this.parts = null;
        this.head = null;
        this.audioParts = null;
        this.lastVideoSeq = null;
        this.othersSince = 0; // paquetes de otro tipo desde el último de video
        this.inOrder = 0; // paquetes de video seguidos sin hueco
        this.trusted = false;
        this.seen = 0;
        this.gaps = 0;
        this.broken = false; // esperando un cuadro I
        this.dropped = 0; // cuadros descartados (para revisar)
    }

    // ¿Faltó algún paquete de video desde el anterior?
    gap(packet) {
        if (this.lastVideoSeq === null) return false;
        const own = (this.lastVideoSeq + 1) & 0xffff;
        const shared = (this.lastVideoSeq + 1 + this.othersSince) & 0xffff;
        const missing = packet.sequence !== own && packet.sequence !== shared;
        this.inOrder = missing ? 0 : this.inOrder + 1;
        if (!this.trusted) {
            if (this.inOrder >= TRUST_AFTER) this.trusted = true;
            return false;
        }
        this.seen += 1;
        if (missing) this.gaps += 1;
        if (this.seen >= WINDOW) {
            // Demasiados huecos: la numeración de este equipo no sirve.
            if (this.gaps / this.seen > MAX_GAP_RATE) this.trusted = false;
            this.seen = 0;
            this.gaps = 0;
        }
        return missing && this.trusted;
    }

    emitVideo(frame) {
        if (this.broken) {
            if (!frame.keyframe) {
                this.dropped += 1;
                return;
            }
            this.broken = false;
        }
        this.onFrame(frame);
    }

    pushAudio(packet) {
        if (packet.subpackage === 0) {
            this.onFrame({ ...packet, data: packet.body });
            return;
        }
        if (packet.subpackage === 1) {
            this.audioParts = { head: packet, parts: [packet.body] };
            return;
        }
        if (!this.audioParts) return;
        this.audioParts.parts.push(packet.body);
        if (packet.subpackage === 2) {
            const { head, parts } = this.audioParts;
            this.audioParts = null;
            this.onFrame({ ...head, subpackage: 0, data: Buffer.concat(parts) });
        }
    }

    push(packet) {
        if (packet.kind !== 'video') {
            this.othersSince += 1;
            if (packet.kind === 'audio') this.pushAudio(packet);
            return;
        }
        const missing = this.gap(packet);
        this.lastVideoSeq = packet.sequence;
        this.othersSince = 0;
        if (missing) {
            // El cuadro que se estaba armando (o uno anterior) quedó incompleto.
            if (this.parts) this.dropped += 1;
            this.parts = null;
            this.broken = true;
        }
        if (packet.subpackage === 0 || packet.subpackage === 1) {
            // Empieza otro cuadro sin que terminara el anterior: se perdió su final.
            if (this.parts) {
                this.dropped += 1;
                this.broken = true;
            }
            this.parts = null;
        }
        if (packet.subpackage === 0) {
            this.emitVideo({ ...packet, data: packet.body });
            return;
        }
        if (packet.subpackage === 1) {
            this.parts = [packet.body];
            this.head = packet;
            return;
        }
        if (!this.parts) return; // llegó la mitad de un cuadro: se descarta
        this.parts.push(packet.body);
        if (packet.subpackage === 2) {
            const head = this.head;
            const data = Buffer.concat(this.parts);
            this.parts = null;
            this.head = null;
            this.emitVideo({ ...head, subpackage: 0, data });
        }
    }
}

// Algunos equipos ponen 4 bytes «HISI» (00 01 nn 00) antes del audio.
function stripHisi(buf) {
    if (buf.length > 4 && buf[0] === 0x00 && buf[1] === 0x01 && buf[2] * 2 + 4 === buf.length) return buf.subarray(4);
    return buf;
}

// Cuerpo de prueba / simulador: arma paquetes JT1078 de un cuadro.
function buildPackets({ simBuf, channel, payloadType, dataType, timestamp, data, sequenceStart = 0, maxBody = 950 }) {
    const out = [];
    const chunks = [];
    for (let i = 0; i < data.length; i += maxBody) chunks.push(data.subarray(i, i + maxBody));
    if (!chunks.length) chunks.push(Buffer.alloc(0));
    chunks.forEach((chunk, index) => {
        let sub = 0;
        if (chunks.length > 1) sub = index === 0 ? 1 : index === chunks.length - 1 ? 2 : 3;
        const head = [MAGIC, Buffer.from([0x81, (index === chunks.length - 1 ? 0x80 : 0) | payloadType])];
        const seq = Buffer.alloc(2);
        seq.writeUInt16BE((sequenceStart + index) & 0xffff, 0);
        const ts = Buffer.alloc(8);
        ts.writeBigUInt64BE(BigInt(timestamp), 0);
        const parts = [...head, seq, simBuf, Buffer.from([channel, (dataType << 4) | sub])];
        if (dataType !== 4) parts.push(ts);
        if (dataType <= 2) parts.push(Buffer.alloc(4));
        const len = Buffer.alloc(2);
        len.writeUInt16BE(chunk.length, 0);
        parts.push(len, chunk);
        out.push(Buffer.concat(parts));
    });
    return out;
}

module.exports = { MAGIC, PAYLOAD, readPackets, FrameAssembler, stripHisi, buildPackets };
