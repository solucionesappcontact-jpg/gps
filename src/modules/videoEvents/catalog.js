// ===================================================================
// TIPOS DE EVENTOS DE LAS CÁMARAS (JT/T 1078 + norma T/JSATL12 «Su-biao»)
// ===================================================================
//   ADAS (asistencia al conductor, cámara hacia la vía)  → extra 0x64
//   DSM  (monitoreo del conductor, cámara hacia la cabina) → extra 0x65
//   BSD  (punto ciego)                                     → extra 0x67
// Traccar 6.16 entrega adasAlarm / dmsAlarm (código) y alarmLabel (la
// identificación de 16 bytes en hex). La pasarela (servidor 2) lee la
// trama completa (nivel, velocidad, hora del equipo).
// ===================================================================

const CATEGORIES = {
    adas: { label: 'ADAS', description: 'Asistencia en la vía' },
    dsm: { label: 'DSM', description: 'Conductor' },
    bsd: { label: 'Punto ciego', description: 'Punto ciego' },
};

const TYPES = {
    adas: {
        0x01: ['fcw', 'Riesgo de choque frontal'],
        0x02: ['ldw', 'Salida de carril'],
        0x03: ['hmw', 'Distancia corta con el vehículo de adelante'],
        0x04: ['pcw', 'Riesgo de atropello (peatón)'],
        0x05: ['laneChange', 'Cambios de carril frecuentes'],
        0x06: ['signOverLimit', 'Exceso según señal de tránsito'],
        0x07: ['obstacle', 'Obstáculo adelante'],
        0x10: ['signRecognition', 'Señal de tránsito detectada'],
        0x11: ['adasCapture', 'Foto automática (vía)'],
    },
    dsm: {
        0x01: ['fatigue', 'Fatiga / somnolencia'],
        0x02: ['phone', 'Uso del celular'],
        0x03: ['smoking', 'Fumando'],
        0x04: ['distraction', 'Distracción'],
        0x05: ['driverAbnormal', 'Conductor ausente o no detectado'],
        0x10: ['dsmCapture', 'Foto automática (cabina)'],
        0x11: ['driverChange', 'Cambio de conductor'],
    },
    bsd: {
        0x01: ['bsdRear', 'Vehículo acercándose por detrás'],
        0x02: ['bsdLeft', 'Punto ciego izquierdo'],
        0x03: ['bsdRight', 'Punto ciego derecho'],
    },
};

// Código del equipo → { type, label }. Códigos propios de cada marca
// (0x08–0x0F, 0x12…) quedan como «Evento del equipo (código N)».
function typeOf(category, code) {
    const known = TYPES[category]?.[Number(code)];
    if (known) return { type: known[0], label: known[1] };
    return { type: `${category}${Number(code) || 0}`, label: `Evento del equipo (código ${Number(code) || 0})` };
}

// Lista para la web (filtros y leyendas).
function list() {
    return Object.entries(TYPES).flatMap(([category, types]) =>
        Object.entries(types).map(([code, [type, label]]) => ({ category, code: Number(code), type, label })),
    );
}

const labelOf = (type) => {
    for (const [category, types] of Object.entries(TYPES)) {
        for (const [code, [key, label]] of Object.entries(types)) {
            if (key === type) return { category, code: Number(code), label };
        }
    }
    const match = /^(adas|dsm|bsd)(\d+)$/.exec(String(type));
    return match ? { category: match[1], code: Number(match[2]), label: `Evento del equipo (código ${match[2]})` } : null;
};

// Tipo de archivo del adjunto (byte de 0x1211/0x1212 o prefijo del nombre).
const FILE_KINDS = { 0: 'image', 1: 'audio', 2: 'video', 3: 'text', 4: 'other' };
function fileKind(name, typeByte) {
    if (FILE_KINDS[typeByte]) return FILE_KINDS[typeByte];
    const ext = String(name).split('.').pop().toLowerCase();
    if (['jpg', 'jpeg', 'png', 'bmp'].includes(ext)) return 'image';
    if (['mp4', 'h264', '264', 'avi', 'bin'].includes(ext)) return 'video';
    if (['wav', 'mp3', 'aac', 'g711'].includes(ext)) return 'audio';
    const prefix = String(name).slice(0, 2);
    return FILE_KINDS[Number(prefix)] || 'other';
}

// Nombre del adjunto: «tipo_canal_tipoAlarma_nº_númeroDeAlarma.ext»
// (p. ej. «00_2_6501_0_abc.jpg» → canal 2).
function fileChannel(name) {
    const parts = String(name).split('_');
    const n = Number(parts[1]);
    return Number.isInteger(n) ? n : null;
}

module.exports = { CATEGORIES, TYPES, typeOf, list, labelOf, fileKind, fileChannel };
