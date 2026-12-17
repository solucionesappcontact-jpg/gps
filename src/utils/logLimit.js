// ===================================================================
// LÍMITE DE LÍNEAS DE REGISTRO
// ===================================================================
// Evita que un equipo que manda lo mismo mil veces llene el registro: cada
// categoría puede escribir como máximo `perMinute` líneas por minuto. Las que
// sobran se cuentan y, al empezar el minuto siguiente, se avisa cuántas se
// omitieron (una sola línea).
//   const allow = createLogLimiter({ perMinute: 60, label: '[EVENTOS]' });
//   if (allow('fabricante')) console.log(...);
// ===================================================================

function createLogLimiter({ perMinute = 60, label = '[LOG]', windowMs = 60_000 } = {}) {
    const windows = new Map(); // categoría -> { start, count, skipped }
    return function allow(category = 'general') {
        const now = Date.now();
        let w = windows.get(category);
        if (!w || now - w.start >= windowMs) {
            if (w?.skipped) console.log(`${label} Se omitieron ${w.skipped} líneas de «${category}» en el último minuto (demasiadas).`);
            w = { start: now, count: 0, skipped: 0 };
            windows.set(category, w);
        }
        if (w.count >= perMinute) {
            w.skipped += 1;
            return false;
        }
        w.count += 1;
        return true;
    };
}

module.exports = { createLogLimiter };
