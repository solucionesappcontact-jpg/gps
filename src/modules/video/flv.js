// ===================================================================
// FLV mínimo para pasarle a ffmpeg el video H.264 + el audio de la cámara
// con SUS marcas de tiempo (así el audio y el video quedan sincronizados).
//   H.264 → etiqueta AVC (secuencia SPS/PPS + NAL con largo de 4 bytes)
//   G.711 A-law / µ-law → audio FLV 7 / 8 (8 kHz)
//   AAC (ADTS) → audio FLV 10 (configuración + datos crudos)
// ===================================================================

const header = () => Buffer.concat([Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0, 0, 0, 9]), Buffer.alloc(4)]);

// Encabezado de 11 bytes de una etiqueta FLV (tipo, tamaño y marca de tiempo).
function writeHead(out, type, timestamp, size) {
    const ts = Math.max(0, Math.round(timestamp)) >>> 0;
    out.writeUInt8(type, 0);
    out.writeUIntBE(size, 1, 3);
    out.writeUIntBE(ts & 0xffffff, 4, 3);
    out.writeUInt8((ts >>> 24) & 0xff, 7);
    out.writeUIntBE(0, 8, 3);
}

// Etiqueta FLV con varias partes seguidas como datos: se arma en un solo
// Buffer (una sola reserva de memoria y una copia por parte).
function tagOf(type, timestamp, parts) {
    let size = 0;
    for (const part of parts) size += part.length;
    const out = Buffer.allocUnsafe(11 + size + 4);
    writeHead(out, type, timestamp, size);
    let offset = 11;
    for (const part of parts) offset += part.copy(out, offset);
    out.writeUInt32BE(11 + size, offset);
    return out;
}

const tag = (type, timestamp, data) => tagOf(type, timestamp, [data]);

// Separa un cuadro Annex-B (00 00 01 / 00 00 00 01) en unidades NAL.
function splitNals(frame) {
    const nals = [];
    let i = 0;
    let start = -1;
    while (i < frame.length - 2) {
        if (frame[i] === 0 && frame[i + 1] === 0 && (frame[i + 2] === 1 || (frame[i + 2] === 0 && frame[i + 3] === 1))) {
            const skip = frame[i + 2] === 1 ? 3 : 4;
            if (start >= 0) nals.push(frame.subarray(start, i));
            start = i + skip;
            i += skip;
        } else {
            i += 1;
        }
    }
    if (start >= 0) nals.push(frame.subarray(start));
    else if (frame.length) nals.push(frame);
    return nals.map((nal) => {
        // quita ceros sobrantes al final
        let end = nal.length;
        while (end > 0 && nal[end - 1] === 0) end -= 1;
        return nal.subarray(0, end);
    }).filter((nal) => nal.length);
}

class FlvMuxer {
    constructor(write) {
        this.write = write;
        this.started = false;
        this.sps = null;
        this.pps = null;
        this.configSent = false;
        this.aacConfigSent = false;
    }

    start() {
        if (this.started) return;
        this.started = true;
        this.write(header());
    }

    // Devuelve false si todavía no se pudo enviar (falta SPS/PPS).
    video(frame, timestamp, keyframe) {
        const nals = splitNals(frame);
        const payload = [];
        let isKey = keyframe;
        nals.forEach((nal) => {
            const type = nal[0] & 0x1f;
            if (type === 7) this.sps = nal;
            else if (type === 8) this.pps = nal;
            else if (type === 9) {
                // delimitador: no hace falta
            } else {
                if (type === 5) isKey = true;
                payload.push(nal);
            }
        });
        if (!this.configSent) {
            if (!this.sps || !this.pps || !isKey) return false;
            this.start();
            const record = Buffer.concat([
                Buffer.from([1, this.sps[1], this.sps[2], this.sps[3], 0xff, 0xe1]),
                Buffer.from([this.sps.length >> 8, this.sps.length & 0xff]),
                this.sps,
                Buffer.from([1, this.pps.length >> 8, this.pps.length & 0xff]),
                this.pps,
            ]);
            this.write(tagOf(9, timestamp, [Buffer.from([0x17, 0, 0, 0, 0]), record]));
            this.configSent = true;
        }
        if (!payload.length) return true;
        // Etiqueta de video: 5 bytes + cada NAL con su largo (4 bytes), todo en un solo Buffer.
        let size = 5;
        for (const nal of payload) size += 4 + nal.length;
        const out = Buffer.allocUnsafe(11 + size + 4);
        writeHead(out, 9, timestamp, size);
        out[11] = isKey ? 0x17 : 0x27;
        out[12] = 1;
        out[13] = 0;
        out[14] = 0;
        out[15] = 0;
        let offset = 16;
        for (const nal of payload) {
            out.writeUInt32BE(nal.length, offset);
            offset += 4 + nal.copy(out, offset + 4);
        }
        out.writeUInt32BE(11 + size, offset);
        this.write(out);
        return true;
    }

    audio(codec, data, timestamp) {
        if (!this.configSent) return; // primero el video
        if (codec === 'g711a' || codec === 'g711u') {
            const flags = ((codec === 'g711a' ? 7 : 8) << 4) | (1 << 1); // 16 bits, mono
            this.write(tagOf(8, timestamp, [Buffer.from([flags]), data]));
            return;
        }
        if (codec === 'aac') {
            let offset = 0;
            while (offset + 7 <= data.length && data[offset] === 0xff && (data[offset + 1] & 0xf0) === 0xf0) {
                const protectionAbsent = data[offset + 1] & 0x01;
                const frameLength = ((data[offset + 3] & 0x03) << 11) | (data[offset + 4] << 3) | (data[offset + 5] >> 5);
                const headerLength = protectionAbsent ? 7 : 9;
                if (frameLength < headerLength || offset + frameLength > data.length) break;
                if (!this.aacConfigSent) {
                    const profile = ((data[offset + 2] >> 6) & 0x03) + 1;
                    const rateIndex = (data[offset + 2] >> 2) & 0x0f;
                    const channels = ((data[offset + 2] & 0x01) << 2) | (data[offset + 3] >> 6);
                    const config = Buffer.from([(profile << 3) | (rateIndex >> 1), ((rateIndex & 1) << 7) | (channels << 3)]);
                    this.write(tagOf(8, timestamp, [Buffer.from([0xaf, 0]), config]));
                    this.aacConfigSent = true;
                }
                this.write(tagOf(8, timestamp, [Buffer.from([0xaf, 1]), data.subarray(offset + headerLength, offset + frameLength)]));
                offset += frameLength;
            }
        }
    }
}

module.exports = { FlvMuxer, splitNals, tag };
