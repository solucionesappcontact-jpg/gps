// ===================================================================
// COLA DE LO QUE REENVÍA TRACCAR
// ===================================================================
// Traccar reenvía una petición por cada posición (y por cada evento). Si
// llegan muchas de golpe, procesarlas todas a la vez satura la API (cada
// posición dispara varias tareas: rutas, Parqueo Seguro, cámaras…).
// Esta cola:
//   - procesa como máximo `concurrency` elementos a la vez;
//   - respeta el orden de cada vehículo (nunca dos posiciones del mismo
//     vehículo al mismo tiempo, y en el orden en que llegaron);
//   - si se acumulan más de `maxLength`, deja solo la más nueva de cada
//     vehículo (`coalesce`). Sin `coalesce` (eventos) nunca se descarta nada;
//   - si una tarea tarda más de `timeoutMs` (p. ej. una cámara que no
//     contesta), la cola sigue con lo demás: la tarea termina por su cuenta,
//     pero no deja a los otros vehículos esperando.
// ===================================================================

function createQueue({ name, concurrency = 8, maxLength = 5000, coalesce = false, timeoutMs = 20_000, run }) {
    const perDevice = new Map(); // clave del vehículo -> [elementos en espera]
    const ready = []; // vehículos con algo en espera y libres (FIFO)
    let head = 0;
    const running = new Set();
    let active = 0;
    let size = 0;
    let lastWarn = 0;
    let dropped = 0;
    let idleWaiters = [];

    const warn = (text) => {
        const now = Date.now();
        if (now - lastWarn < 60_000) return;
        lastWarn = now;
        console.warn(`[TRACCAR] Cola de ${name}: ${text}`);
    };

    const nextReady = () => {
        const key = ready[head];
        head += 1;
        if (head > 1024 && head * 2 > ready.length) {
            ready.splice(0, head);
            head = 0;
        }
        return key;
    };

    const compact = () => {
        let removed = 0;
        for (const items of perDevice.values()) {
            if (items.length > 1) removed += items.splice(0, items.length - 1).length;
        }
        size -= removed;
        dropped += removed;
        warn(`${removed} posiciones acumuladas; se procesa solo la más nueva de cada vehículo (${dropped} omitidas desde el inicio).`);
    };

    function pump() {
        while (active < concurrency && head < ready.length) {
            const key = nextReady();
            const items = perDevice.get(key);
            if (!items?.length) continue;
            const item = items.shift();
            size -= 1;
            if (!items.length) perDevice.delete(key);
            running.add(key);
            active += 1;
            let timer = null;
            const slow = new Promise((resolve) => {
                timer = setTimeout(() => {
                    warn(`una tarea tardó más de ${Math.round(timeoutMs / 1000)} s; se sigue con las demás.`);
                    resolve();
                }, timeoutMs);
                timer.unref?.();
            });
            const task = Promise.resolve()
                .then(() => run(item))
                .catch((error) => console.error(`[TRACCAR ${name}]`, error.message));
            Promise.race([task, slow])
                .finally(() => {
                    clearTimeout(timer);
                    active -= 1;
                    running.delete(key);
                    if (perDevice.has(key)) ready.push(key);
                    pump();
                });
        }
        if (!active && !size && idleWaiters.length) {
            const waiters = idleWaiters;
            idleWaiters = [];
            waiters.forEach((resolve) => resolve());
        }
    }

    function push(key, item) {
        let items = perDevice.get(key);
        if (!items) {
            items = [];
            perDevice.set(key, items);
            if (!running.has(key)) ready.push(key);
        }
        items.push(item);
        size += 1;
        if (size > maxLength) {
            if (coalesce) compact();
            else warn(`${size} en espera (Traccar envía más rápido de lo que se procesa).`);
        }
        // Se arranca en el siguiente ciclo para responder primero a Traccar.
        setImmediate(pump);
    }

    return {
        push,
        stats: () => ({ waiting: size, active, dropped }),
        // Para las pruebas: espera a que no quede nada pendiente.
        idle: () => (!active && !size ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve))),
    };
}

module.exports = { createQueue };
