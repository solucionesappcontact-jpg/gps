const db = require('../../database/database');
const { HttpError } = require('../../utils/http');

// ===================================================================
// ECODRIVING: umbrales generales del Modo de conducción
// ===================================================================
// Antes estaban "quemados" en el frontend (drivingMetrics.jsx). Ahora el
// administrador los cambia en Configuración → Ecodriving y todos los
// reportes los usan. Se guardan como JSON en la tabla settings (clave
// "ecodriving"), así que no hace falta una tabla nueva.
//
// Cada dispositivo puede tener sus propios valores (atributos
// "ecodriving.<clave>" del dispositivo, se editan en Dispositivo →
// Ecodriving). El reporte usa primero los del dispositivo y, si no tiene,
// estos generales.
//
// Unidades: velocidades en km/h, tiempos en segundos, giros en grados.
// ===================================================================

const KEY = 'ecodriving';

// clave: [valor de fábrica, mínimo, máximo]
const NUMBERS = {
    // Eventos de conducción
    accelerationThreshold: [5, 1, 40],
    brakingThreshold: [5, 1, 40],
    corneringMinimumSpeed: [25, 0, 200],
    corneringCourseChange: [45, 5, 180],
    corneringAngularRate: [15, 1, 180],
    eventCooldown: [8, 0, 600],
    noiseAcceleration: [30, 5, 200],
    // Exceso de velocidad
    speedingLimit: [95, 10, 300],
    speedingMinimumDuration: [0, 0, 3600],
    speedingMaximumGap: [60, 5, 3600],
    // Movimiento y paradas
    minimumMovingSpeed: [5, 0, 50],
    stopSpeed: [3, 0, 50],
    stopMinimumDuration: [120, 0, 86400],
    stopMaximumGap: [60, 5, 3600],
    maximumCalculationGap: [30, 2, 600],
    // Puntaje: puntos que resta cada evento
    penaltyAcceleration: [5, 0, 100],
    penaltyBraking: [5, 0, 100],
    penaltyCornering: [4, 0, 100],
    penaltySpeeding: [6, 0, 100],
    // Puntaje: desde cuántos puntos es cada calificación
    scoreExcellent: [90, 1, 100],
    scoreVeryGood: [80, 1, 100],
    scoreGood: [70, 1, 100],
    scoreRegular: [60, 1, 100],
};

const BOOLEANS = {
    // Si el dispositivo tiene "Límite de velocidad" (atributo speedLimit de
    // Traccar), el reporte usa ese límite en lugar del general.
    useDeviceSpeedLimit: false,
};

const defaults = () => ({
    ...Object.fromEntries(Object.entries(NUMBERS).map(([key, [value]]) => [key, value])),
    ...BOOLEANS,
});

const read = db.prepare('SELECT value, updated_at, updated_by FROM settings WHERE key = ?');
const upsert = db.prepare(`
    INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, CURRENT_TIMESTAMP, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
`);
const remove = db.prepare('DELETE FROM settings WHERE key = ?');

// Lo guardado + los valores de fábrica para lo que falte (o sea inválido).
const merge = (stored = {}) => {
    const out = defaults();
    Object.entries(NUMBERS).forEach(([key, [, min, max]]) => {
        const value = Number(stored[key]);
        if (stored[key] !== undefined && stored[key] !== null && Number.isFinite(value) && value >= min && value <= max) {
            out[key] = value;
        }
    });
    Object.keys(BOOLEANS).forEach((key) => {
        if (typeof stored[key] === 'boolean') out[key] = stored[key];
    });
    return out;
};

const view = () => {
    const row = read.get(KEY);
    let stored = {};
    try {
        stored = JSON.parse(row?.value || '{}');
    } catch {
        stored = {};
    }
    return {
        settings: merge(stored),
        defaults: defaults(),
        limits: Object.fromEntries(Object.entries(NUMBERS).map(([key, [, min, max]]) => [key, { min, max }])),
        customized: Boolean(row),
        updatedAt: row?.updated_at || null,
        updatedBy: row?.updated_by ?? null,
    };
};

// Valida TODO antes de guardar: si un valor está mal, no se guarda nada.
const update = (body, user) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new HttpError(400, 'Datos de ecodriving no válidos');
    }
    const next = view().settings;
    Object.entries(body).forEach(([key, raw]) => {
        if (NUMBERS[key]) {
            const [, min, max] = NUMBERS[key];
            const value = Number(raw);
            if (raw === null || raw === '' || typeof raw === 'boolean' || !Number.isFinite(value)) {
                throw new HttpError(400, `El valor de «${key}» debe ser un número`);
            }
            if (value < min || value > max) {
                throw new HttpError(400, `El valor de «${key}» debe estar entre ${min} y ${max}`);
            }
            next[key] = Math.round(value * 100) / 100;
        } else if (key in BOOLEANS) {
            if (typeof raw !== 'boolean') throw new HttpError(400, `El valor de «${key}» debe ser sí o no`);
            next[key] = raw;
        } else {
            throw new HttpError(400, `Umbral desconocido: ${key}`);
        }
    });

    // Las calificaciones deben ir de mayor a menor.
    if (!(next.scoreExcellent > next.scoreVeryGood && next.scoreVeryGood > next.scoreGood && next.scoreGood > next.scoreRegular)) {
        throw new HttpError(400, 'Las calificaciones deben ir de mayor a menor: Excelente > Muy bueno > Bueno > Regular');
    }
    // Una parada es más lenta que "en movimiento".
    if (next.stopSpeed > next.minimumMovingSpeed) {
        throw new HttpError(400, 'La velocidad de parada no puede ser mayor que la velocidad mínima de movimiento');
    }

    upsert.run(KEY, JSON.stringify(next), user?.id ?? null);
    generalCache = { at: 0, value: null };
    return view();
};

// Vuelve a los valores de fábrica.
const reset = () => {
    remove.run(KEY);
    generalCache = { at: 0, value: null };
    return view();
};

// Umbrales para un vehículo: los generales + los personalizados del
// dispositivo (atributos "ecodriving.<clave>") + su «Límite de velocidad»
// si así se eligió. Igual que la web (common/ecodriving/ecodriving.js).
const GENERAL_ONLY = new Set(['scoreExcellent', 'scoreVeryGood', 'scoreGood', 'scoreRegular']);
let generalCache = { at: 0, value: null };
const general = () => {
    if (!generalCache.value || Date.now() - generalCache.at > 10_000) generalCache = { at: Date.now(), value: view().settings };
    return generalCache.value;
};

function resolveForDevice(device) {
    const config = { ...general() };
    const attributes = device?.attributes || {};
    let customSpeed = false;
    Object.entries(NUMBERS).forEach(([key, [, min, max]]) => {
        if (GENERAL_ONLY.has(key)) return;
        const raw = attributes[`ecodriving.${key}`];
        const value = Number(raw);
        if (raw !== undefined && raw !== null && raw !== '' && Number.isFinite(value) && value >= min && value <= max) {
            config[key] = value;
            if (key === 'speedingLimit') customSpeed = true;
        }
    });
    const knots = Number(attributes.speedLimit);
    if (!customSpeed && config.useDeviceSpeedLimit && knots > 0) config.speedingLimit = Math.round(knots * 1.852);
    return config;
}

const forgetGeneral = () => {
    generalCache = { at: 0, value: null };
};

module.exports = { view, update, reset, defaults, resolveForDevice, forgetGeneral };
