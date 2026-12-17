// ===================================================================
// JT808: armar y leer tramas (2013 y 2019)
// ===================================================================
// Trama:  7E | encabezado | cuerpo | checksum | 7E
//   encabezado 2013: id(2) · propiedades(2) · teléfono BCD(6) · nº de mensaje(2)
//   encabezado 2019: id(2) · propiedades(2, bit 14) · versión(1) · teléfono(10) · nº(2)
//   checksum: XOR de encabezado + cuerpo. Dentro de la trama 7E→7D 02 y 7D→7D 01.
// El "teléfono" se arma IGUAL que Traccar (Jt808ProtocolDecoder.encodeId/decodeId)
// para que el equipo reconozca el mensaje como suyo.
// ===================================================================

const ESCAPE = 0x7d;
const DELIMITER = 0x7e;

const xor = (buf) => {
    let value = 0;
    for (const byte of buf) value ^= byte;
    return value;
};

// Se arma directo en un Buffer (como mucho el doble de largo), sin listas de JS.
function escape(buf) {
    const out = Buffer.allocUnsafe(buf.length * 2);
    let n = 0;
    for (let i = 0; i < buf.length; i += 1) {
        const byte = buf[i];
        if (byte === DELIMITER) {
            out[n++] = ESCAPE;
            out[n++] = 0x02;
        } else if (byte === ESCAPE) {
            out[n++] = ESCAPE;
            out[n++] = 0x01;
        } else out[n++] = byte;
    }
    return out.subarray(0, n);
}

// Siempre devuelve una copia (el resultado no depende del búfer del socket).
function unescape(buf) {
    if (buf.indexOf(ESCAPE) < 0) return Buffer.from(buf);
    const out = Buffer.allocUnsafe(buf.length);
    let n = 0;
    for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] === ESCAPE && i + 1 < buf.length) {
            out[n++] = buf[i + 1] === 0x02 ? DELIMITER : ESCAPE;
            i += 1;
        } else {
            out[n++] = buf[i];
        }
    }
    return out.subarray(0, n);
}

// Identificador del equipo (uniqueId de Traccar) → bytes del encabezado.
function encodeId(uniqueId, version2019) {
    const id = String(uniqueId).replace(/\s/g, '');
    if (version2019) return Buffer.from(id.padStart(20, '0').slice(-20), 'hex');
    if (/^[0-9]+$/.test(id) && id.length % 2 === 0) return Buffer.from(id.padStart(12, '0').slice(-12), 'hex');
    // IMEI de 15 dígitos: se envían los 14 primeros como número de 48 bits
    // (el último es el dígito de control), igual que Traccar.
    const imei = BigInt(id.slice(0, -1));
    const buf = Buffer.alloc(6);
    buf.writeUInt16BE(Number(imei >> 32n), 0);
    buf.writeUInt32BE(Number(imei & 0xffffffffn), 2);
    return buf;
}

const luhn = (digits) => {
    let sum = 0;
    String(digits)
        .split('')
        .reverse()
        .forEach((ch, i) => {
            let d = Number(ch);
            if (i % 2 === 0) {
                d *= 2;
                if (d > 9) d -= 9;
            }
            sum += d;
        });
    return (10 - (sum % 10)) % 10;
};

// Bytes del encabezado → identificador (como lo guarda Traccar).
function decodeId(buf) {
    const hex = buf.toString('hex');
    if (/^[0-9]+$/.test(hex)) return hex;
    const imei = (BigInt(buf.readUInt16BE(0)) << 32n) + BigInt(buf.readUInt32BE(2));
    return `${imei}${luhn(imei)}`;
}

// Variantes con las que Traccar pudo haber guardado el equipo.
function idCandidates(buf, decoded = decodeId(buf)) {
    const hex = buf.toString('hex');
    const list = new Set([decoded]);
    if (/^[0-9]+$/.test(hex)) {
        list.add(hex);
        list.add(hex.replace(/^0+/, ''));
    }
    return [...list].filter(Boolean);
}

// Identificadores ya calculados, por los bytes del encabezado: cada cámara
// manda siempre los mismos, así no se recalculan con cada trama.
const idCache = new Map(); // hex → { uniqueId, ids }
function idsOf(idBuf) {
    const hex = idBuf.toString('hex');
    let known = idCache.get(hex);
    if (!known) {
        if (idCache.size > 20000) idCache.clear();
        const uniqueId = decodeId(idBuf);
        known = { uniqueId, ids: idCandidates(idBuf, uniqueId) };
        idCache.set(hex, known);
    }
    return known;
}

let flow = 0;
const nextFlow = () => {
    flow = (flow + 1) & 0xffff;
    return flow;
};

/**
 * Arma una trama lista para enviar.
 * opts: { msgId, uniqueId | idBuf, body, version: 2013|2019, protocolVersion (byte, 2019), flowId }
 */
function buildFrame({ msgId, uniqueId, idBuf = null, body = Buffer.alloc(0), version = 2013, protocolVersion = 1, flowId }) {
    const v2019 = Number(version) === 2019;
    // idBuf: el identificador tal cual lo envió la cámara (pasarela propia).
    const id = idBuf || encodeId(uniqueId, v2019);
    let props = body.length & 0x03ff;
    if (v2019) props |= 0x4000;
    const head = Buffer.alloc(v2019 ? 5 : 4);
    head.writeUInt16BE(msgId, 0);
    head.writeUInt16BE(props, 2);
    if (v2019) head.writeUInt8(protocolVersion & 0xff, 4);
    const serial = Buffer.alloc(2);
    serial.writeUInt16BE(flowId ?? nextFlow(), 0);
    const content = Buffer.concat([head, id, serial, body]);
    const withChecksum = Buffer.concat([content, Buffer.from([xor(content)])]);
    return Buffer.concat([Buffer.from([DELIMITER]), escape(withChecksum), Buffer.from([DELIMITER])]);
}

/**
 * Lee una trama (con o sin los 7E de los extremos).
 * Devuelve { msgId, version, protocolVersion, idBuf, uniqueId, flowId, body, valid, subpackage }
 */
function parseFrame(raw) {
    let buf = raw;
    if (buf[0] === DELIMITER) buf = buf.subarray(1);
    if (buf[buf.length - 1] === DELIMITER) buf = buf.subarray(0, -1);
    buf = unescape(buf);
    if (buf.length < 13) return null;
    const content = buf.subarray(0, -1);
    const valid = xor(content) === buf[buf.length - 1];
    const msgId = content.readUInt16BE(0);
    const props = content.readUInt16BE(2);
    const v2019 = (props & 0x4000) !== 0;
    let offset = 4;
    let protocolVersion = null;
    if (v2019) {
        protocolVersion = content[offset];
        offset += 1;
    }
    const idLength = v2019 ? 10 : 6;
    const idBuf = content.subarray(offset, offset + idLength);
    offset += idLength;
    const flowId = content.readUInt16BE(offset);
    offset += 2;
    let subpackage = null;
    if (props & 0x2000) {
        subpackage = { total: content.readUInt16BE(offset), index: content.readUInt16BE(offset + 2) };
        offset += 4;
    }
    const length = props & 0x03ff;
    const body = content.subarray(offset, offset + length);
    const known = idsOf(idBuf);
    return {
        msgId,
        version: v2019 ? 2019 : 2013,
        protocolVersion,
        idBuf,
        uniqueId: known.uniqueId,
        ids: [...known.ids],
        flowId,
        body,
        valid,
        subpackage,
    };
}

// Separa un flujo TCP en tramas completas (7E…7E). Devuelve { frames, rest }.
function splitFrames(buffer) {
    const frames = [];
    let start = buffer.indexOf(DELIMITER);
    if (start < 0) return { frames, rest: Buffer.alloc(0) };
    while (start >= 0) {
        let end = buffer.indexOf(DELIMITER, start + 1);
        if (end < 0) break;
        if (end === start + 1) {
            // dos 7E seguidos: el segundo inicia la siguiente trama
            start = end;
            continue;
        }
        frames.push(buffer.subarray(start, end + 1));
        start = buffer.indexOf(DELIMITER, end + 1);
    }
    const rest = start >= 0 ? buffer.subarray(start) : Buffer.alloc(0);
    return { frames, rest };
}

// Fecha → BCD «AAMMDDhhmmss» (6 bytes), en la hora local del equipo.
function bcdTime(date, timeZoneOffsetMinutes = 0) {
    const d = new Date(new Date(date).getTime() + timeZoneOffsetMinutes * 60_000);
    const pad = (n) => String(n).padStart(2, '0');
    const text = `${pad(d.getUTCFullYear() % 100)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
    return Buffer.from(text, 'hex');
}

// BCD «AAMMDDhhmmss» → Date (interpretado en la zona del equipo).
function readBcdTime(buf, timeZoneOffsetMinutes = 0) {
    const t = buf.toString('hex');
    if (!/^\d{12}$/.test(t) || t === '000000000000') return null;
    const utc = Date.UTC(2000 + Number(t.slice(0, 2)), Number(t.slice(2, 4)) - 1, Number(t.slice(4, 6)), Number(t.slice(6, 8)), Number(t.slice(8, 10)), Number(t.slice(10, 12)));
    return new Date(utc - timeZoneOffsetMinutes * 60_000);
}

module.exports = {
    buildFrame,
    parseFrame,
    splitFrames,
    encodeId,
    decodeId,
    idCandidates,
    idsOf,
    escape,
    unescape,
    xor,
    bcdTime,
    readBcdTime,
    luhn,
};
