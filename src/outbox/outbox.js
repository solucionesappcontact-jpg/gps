const db = require('../database/database');
const channels = require('./channels');

// ===================================================================
// COLA DE ENVÍOS (outbox)
// ===================================================================
// Los servicios NUNCA llaman directo a Telegram/Firebase/WhatsApp.
// Solo hacen: enqueue('telegram', chatId, { text, button })
// y este módulo se encarga de enviarlo, con reintentos si falla.
// ===================================================================

const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 100;
const INTERVAL_MS = 2000;
// Envíos a la vez. Los de un mismo destinatario (mismo canal y dirección)
// siguen yendo uno tras otro, en orden.
const PARALLEL = 5;

const insertStatement = db.prepare(`
    INSERT INTO outbox (channel, recipient, payload, reference)
    VALUES (?, ?, ?, ?)
`);

function enqueue(channel, recipient, payload, reference = null) {
    if (!channels[channel]) {
        throw new Error(`Canal desconocido: ${channel}`);
    }
    const result = insertStatement.run(
        channel,
        String(recipient),
        JSON.stringify(payload),
        reference,
    );
    return Number(result.lastInsertRowid);
}

const enqueueMany = (channel, recipients, payload, reference = null) =>
    recipients.map((recipient) => enqueue(channel, recipient, payload, reference));

const selectPending = db.prepare(`
    SELECT * FROM outbox
    WHERE status = 'pending' AND next_attempt_at <= CURRENT_TIMESTAMP
    ORDER BY id
    LIMIT ?
`);

const markSent = db.prepare(`
    UPDATE outbox SET status = 'sent', attempts = attempts + 1,
        sent_at = CURRENT_TIMESTAMP, last_error = NULL
    WHERE id = ?
`);

const markStatus = db.prepare(`
    UPDATE outbox SET status = ?, attempts = attempts + 1, last_error = ?
    WHERE id = ?
`);

const markRetry = db.prepare(`
    UPDATE outbox SET attempts = attempts + 1, last_error = ?,
        next_attempt_at = datetime('now', ?)
    WHERE id = ?
`);

let running = false;

// Envía un elemento de la cola (con sus reintentos si falla).
async function sendOne(item) {
    const channel = channels[item.channel];
    try {
        const payload = JSON.parse(item.payload);
        if (!channel || !channel.isEnabled(payload)) {
            markStatus.run('skipped', 'Canal desactivado', item.id);
            return;
        }
        await channel.send(item.recipient, payload);
        markSent.run(item.id);
    } catch (error) {
        const attempts = item.attempts + 1;
        if (error.permanent || attempts >= MAX_ATTEMPTS) {
            markStatus.run('failed', String(error.message).slice(0, 500), item.id);
            console.error(`[OUTBOX] #${item.id} ${item.channel} falló definitivamente:`, error.message);
        } else {
            // Espera creciente: 10s, 20s, 40s, 80s...
            const delay = 10 * 2 ** (attempts - 1);
            markRetry.run(String(error.message).slice(0, 500), `+${delay} seconds`, item.id);
            console.warn(`[OUTBOX] #${item.id} ${item.channel} reintento en ${delay}s:`, error.message);
        }
    }
}

async function processBatch() {
    if (running) return 0;
    running = true;
    try {
        const items = selectPending.all(BATCH_SIZE);
        // Filas por destinatario (en el orden de la cola).
        const lanes = new Map();
        items.forEach((item) => {
            const key = `${item.channel}\u0000${item.recipient}`;
            if (!lanes.has(key)) lanes.set(key, []);
            lanes.get(key).push(item);
        });
        const queue = [...lanes.values()];
        const worker = async () => {
            while (queue.length) {
                const lane = queue.shift();
                // eslint-disable-next-line no-await-in-loop
                for (const item of lane) await sendOne(item);
            }
        };
        await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, worker));
        return items.length;
    } finally {
        running = false;
    }
}

let timer = null;

function startWorker() {
    if (timer) return;
    timer = setInterval(() => {
        processBatch().catch((error) => console.error('[OUTBOX] Error del proceso:', error));
    }, INTERVAL_MS);
    timer.unref?.();
    console.log('[OUTBOX] Proceso de envíos iniciado');
}

function stopWorker() {
    clearInterval(timer);
    timer = null;
}

const listRecent = db.prepare(`
    SELECT id, channel, recipient, status, attempts, last_error, reference, created_at, sent_at
    FROM outbox
    WHERE (? IS NULL OR status = ?)
    ORDER BY id DESC
    LIMIT 200
`);

const list = (status = null) => listRecent.all(status, status);

module.exports = { enqueue, enqueueMany, processBatch, startWorker, stopWorker, list };
