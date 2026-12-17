// ===================================================================
// CACHÉ EN MEMORIA CON VENCIMIENTO
// ===================================================================
// Guarda la PROMESA de cada consulta: si varias posiciones piden la misma
// clave a la vez (p. ej. los vehículos de un usuario), comparten una sola
// llamada a Traccar en lugar de hacer una cada una. Si la consulta falla,
// se borra la entrada y la próxima vuelve a intentar.
// Las entradas vencidas se barren solas (cada `ttl` y al pasar de `max`).
// ===================================================================

function createCache({ ttl = 60_000, max = 5000 } = {}) {
    const entries = new Map(); // clave -> { at, promise, pending }

    const sweep = (now = Date.now()) => {
        for (const [key, entry] of entries) if (!entry.pending && now - entry.at >= entry.ttl) entries.delete(key);
    };

    function get(key, loader, ttlMs = ttl) {
        const now = Date.now();
        const hit = entries.get(key);
        if (hit && (hit.pending || now - hit.at < hit.ttl)) return hit.promise;
        const entry = { at: now, ttl: ttlMs, pending: true, promise: null };
        entry.promise = Promise.resolve().then(loader);
        entry.promise.then(
            () => {
                entry.pending = false;
                entry.at = Date.now();
            },
            () => {
                if (entries.get(key) === entry) entries.delete(key);
            },
        );
        entries.set(key, entry);
        if (entries.size > max) sweep(now);
        return entry.promise;
    }

    // Borra las claves que empiezan con ese prefijo.
    const forget = (prefix) => {
        for (const key of [...entries.keys()]) if (key.startsWith(prefix)) entries.delete(key);
    };

    setInterval(() => sweep(), Math.max(ttl, 10_000)).unref();

    return {
        get,
        forget,
        sweep,
        delete: (key) => entries.delete(key),
        clear: () => entries.clear(),
        get size() {
            return entries.size;
        },
    };
}

// Set de una lista de ids (se arma una sola vez por lista): para preguntar
// «¿está este vehículo?» sin recorrer la lista en cada posición.
const sets = new WeakMap();
function setOf(list) {
    if (!Array.isArray(list)) return null;
    let set = sets.get(list);
    if (!set) {
        set = new Set(list);
        sets.set(list, set);
    }
    return set;
}

module.exports = { createCache, setOf };
