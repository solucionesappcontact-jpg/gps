// ===================================================================
// G.711 (ley A y ley µ): el audio de casi todas las cámaras JT1078.
// PCM de 16 bits (Int16 little endian) ⇄ 1 byte por muestra.
// Basado en el g711.c clásico de Sun Microsystems (dominio público).
// ===================================================================

const SEG_AEND = [0x1f, 0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff];
const SEG_UEND = [0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff];
const BIAS = 0x84;
const CLIP = 8159;

const segment = (value, table) => {
    for (let i = 0; i < table.length; i += 1) if (value <= table[i]) return i;
    return table.length;
};

function linearToAlaw(sample) {
    let pcm = sample >> 3;
    let mask;
    if (pcm >= 0) {
        mask = 0xd5;
    } else {
        mask = 0x55;
        pcm = -pcm - 1;
    }
    const seg = segment(pcm, SEG_AEND);
    if (seg >= 8) return 0x7f ^ mask;
    const aval = (seg << 4) | ((seg < 2 ? pcm >> 1 : pcm >> seg) & 0x0f);
    return aval ^ mask;
}

function alawToLinear(value) {
    const a = value ^ 0x55;
    let t = (a & 0x0f) << 4;
    const seg = (a & 0x70) >> 4;
    if (seg === 0) t += 8;
    else if (seg === 1) t += 0x108;
    else t = (t + 0x108) << (seg - 1);
    return a & 0x80 ? t : -t;
}

function linearToUlaw(sample) {
    let pcm = sample >> 2;
    let mask;
    if (pcm < 0) {
        pcm = -pcm;
        mask = 0x7f;
    } else {
        mask = 0xff;
    }
    if (pcm > CLIP) pcm = CLIP;
    pcm += BIAS >> 2;
    const seg = segment(pcm, SEG_UEND);
    if (seg >= 8) return 0x7f ^ mask;
    return ((seg << 4) | ((pcm >> (seg + 1)) & 0x0f)) ^ mask;
}

function ulawToLinear(value) {
    const u = ~value & 0xff;
    let t = ((u & 0x0f) << 3) + BIAS;
    t <<= (u & 0x70) >> 4;
    return u & 0x80 ? BIAS - t : t - BIAS;
}

// Tablas de decodificación (256 valores cada una).
const ALAW = Int16Array.from({ length: 256 }, (_, i) => alawToLinear(i));
const ULAW = Int16Array.from({ length: 256 }, (_, i) => ulawToLinear(i));

// codec: 'g711a' | 'g711u'. pcm: Buffer Int16LE → Buffer de 1 byte por muestra.
function encode(codec, pcm) {
    const toByte = codec === 'g711u' ? linearToUlaw : linearToAlaw;
    const out = Buffer.alloc(pcm.length >> 1);
    for (let i = 0; i < out.length; i += 1) out[i] = toByte(pcm.readInt16LE(i * 2));
    return out;
}

// Buffer G.711 → Buffer Int16LE.
function decode(codec, data) {
    const table = codec === 'g711u' ? ULAW : ALAW;
    const out = Buffer.alloc(data.length * 2);
    for (let i = 0; i < data.length; i += 1) out.writeInt16LE(table[data[i]], i * 2);
    return out;
}

module.exports = { encode, decode, linearToAlaw, alawToLinear, linearToUlaw, ulawToLinear };
