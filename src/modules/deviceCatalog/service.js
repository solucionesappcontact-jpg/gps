const db = require('../../database/database');
const xml = require('../../integrations/traccarXml');
const { HttpError, toId } = require('../../utils/http');
const DEVICES = require('./devices.json');
const PORTS = require('./ports.json');
const { SEEDS } = require('./activationSeeds');

// ===================================================================
// PUERTOS DE DISPOSITIVOS Y PLANTILLAS DE ACTIVACIÓN
// ===================================================================
// - devices.json: modelos de la lista oficial de Traccar (modelo →
//   protocolo → puerto) + algunos agregados a mano ("curado").
// - ports.json: puerto de fábrica de cada protocolo (código de Traccar).
// - Si traccar.xml define "<protocolo>.port", ese puerto manda: es el que
//   realmente escucha TU servidor.
// - Plantillas de activación: pasos/comandos para que cada equipo se
//   conecte. Se guardan en SQLite (tabla creada aquí, sin migración).
// ===================================================================

db.exec(`
    CREATE TABLE IF NOT EXISTS activation_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        seed_key TEXT,
        protocol TEXT NOT NULL,
        name TEXT NOT NULL,
        port INTEGER,
        password TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        steps TEXT NOT NULL DEFAULT '[]',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_by INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_activation_protocol ON activation_templates(protocol);
`);

const q = {
    all: db.prepare('SELECT * FROM activation_templates ORDER BY id'),
    get: db.prepare('SELECT * FROM activation_templates WHERE id = ?'),
    count: db.prepare('SELECT COUNT(*) AS n FROM activation_templates'),
    bySeed: db.prepare('SELECT id FROM activation_templates WHERE seed_key = ?'),
    protocols: db.prepare('SELECT DISTINCT protocol FROM activation_templates'),
    insert: db.prepare(`
        INSERT INTO activation_templates (seed_key, protocol, name, port, password, notes, source, steps, updated_by)
        VALUES (@seedKey, @protocol, @name, @port, @password, @notes, @source, @steps, @updatedBy)
    `),
    update: db.prepare(`
        UPDATE activation_templates SET protocol = @protocol, name = @name, port = @port, password = @password,
            notes = @notes, source = @source, steps = @steps, updated_at = CURRENT_TIMESTAMP, updated_by = @updatedBy
        WHERE id = @id
    `),
    remove: db.prepare('DELETE FROM activation_templates WHERE id = ?'),
    setting: db.prepare('SELECT value FROM settings WHERE key = ?'),
    saveSetting: db.prepare(`
        INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, CURRENT_TIMESTAMP, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `),
};

const SEEDED_KEY = 'deviceCatalog.seeded';
const HOST_KEY = 'deviceCatalog.gpsHost';

// ---------- Sembrado inicial (solo la primera vez) ----------
const seedRow = (seed, updatedBy = null) => ({
    seedKey: seed.seedKey,
    protocol: seed.protocol,
    name: seed.name,
    port: seed.port ?? null,
    password: seed.password || '',
    notes: seed.notes || '',
    source: seed.source || '',
    steps: JSON.stringify(seed.steps || []),
    updatedBy,
});

function seedIfNeeded() {
    if (q.setting.get(SEEDED_KEY)) return;
    db.transaction(() => {
        if (q.count.get().n === 0) SEEDS.forEach((seed) => q.insert.run(seedRow(seed)));
        q.saveSetting.run(SEEDED_KEY, new Date().toISOString(), null);
    })();
}
seedIfNeeded();

// Plantillas de fábrica agregadas en versiones nuevas: se crean UNA vez en
// las instalaciones que ya existían (si el administrador la borra después,
// no vuelve sola; queda «Recuperar plantillas de fábrica»).
const LATER_SEEDS = ['h02'];
const OFFERED_KEY = 'deviceCatalog.laterSeeds';
function addLaterSeeds() {
    let offered = [];
    try {
        offered = JSON.parse(q.setting.get(OFFERED_KEY)?.value || '[]');
    } catch {
        offered = [];
    }
    const pending = LATER_SEEDS.filter((key) => !offered.includes(key));
    if (!pending.length) return;
    db.transaction(() => {
        pending.forEach((key) => {
            const seed = SEEDS.find((s) => s.seedKey === key);
            if (seed && !q.bySeed.get(key)) q.insert.run(seedRow(seed));
        });
        q.saveSetting.run(OFFERED_KEY, JSON.stringify([...offered, ...pending]), null);
    })();
}
addLaterSeeds();

// ---------- Puertos (fábrica + traccar.xml) ----------
let xmlCache = { at: 0, ports: {}, readable: false };
function configuredPorts() {
    if (Date.now() - xmlCache.at < 30_000) return xmlCache;
    const ports = {};
    let readable = false;
    try {
        const entries = xml.readEntries();
        readable = true;
        Object.entries(entries).forEach(([key, value]) => {
            const match = key.match(/^([a-z0-9]+)\.port$/i);
            const port = Number(value);
            if (match && Number.isInteger(port) && port > 0) ports[match[1].toLowerCase()] = port;
        });
    } catch {
        // traccar.xml no se puede leer: se usan los puertos de fábrica.
    }
    xmlCache = { at: Date.now(), ports, readable };
    return xmlCache;
}
const resetPortCache = () => {
    xmlCache = { at: 0, ports: {}, readable: false };
};

const portInfo = (protocol) => {
    if (!protocol) return { port: null, configuredPort: null, defaultPort: null };
    const configured = configuredPorts().ports[protocol] ?? null;
    const defaultPort = PORTS[protocol] ?? null;
    return { port: configured ?? defaultPort, configuredPort: configured, defaultPort };
};

// ---------- Búsqueda tolerante ----------
const normalize = (text) =>
    String(text || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase();
const compact = (text) => normalize(text).replace(/[^a-z0-9]/g, '');
const tokens = (text) => normalize(text).split(/[^a-z0-9]+/).filter(Boolean);

// Distancia de edición con tope (para errores de tipeo de 1 letra).
function closeEnough(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    let j = 0;
    let edits = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            i += 1;
            j += 1;
        } else {
            edits += 1;
            if (edits > 1) return false;
            if (a.length > b.length) i += 1;
            else if (b.length > a.length) j += 1;
            else {
                i += 1;
                j += 1;
            }
        }
    }
    return edits + (a.length - i) + (b.length - j) <= 1;
}

const INDEX = DEVICES.map((device, index) => {
    const text = `${device.brand || ''} ${device.model} ${device.protocol || ''}`;
    const bare = device.brand && normalize(device.model).startsWith(normalize(device.brand))
        ? compact(device.model.slice(device.brand.length))
        : compact(device.model);
    return { device, index, compact: compact(device.model), bare, full: compact(text), tokens: tokens(text) };
});

function score(entry, query) {
    const qc = compact(query);
    if (!qc) return 0;
    if (entry.compact === qc || entry.bare === qc) return 100;
    if (entry.compact.startsWith(qc) || entry.bare.startsWith(qc)) return 85;
    if (entry.compact.includes(qc)) return 70;
    if (entry.full.includes(qc)) return 60;
    const words = tokens(query);
    if (!words.length) return 0;
    let total = 0;
    for (const word of words) {
        if (entry.tokens.some((t) => t === word)) total += 3;
        else if (entry.tokens.some((t) => t.startsWith(word) || t.includes(word))) total += 2;
        else if (word.length >= 4 && entry.tokens.some((t) => closeEnough(t, word))) total += 1;
        else if (entry.full.includes(word)) total += 1;
        else return 0;
    }
    return 20 + Math.round((total / (words.length * 3)) * 30);
}

function search(query, limit = 30) {
    const text = String(query || '').trim().slice(0, 80);
    if (text.length < 2) return { query: text, results: [], total: 0 };
    const templates = new Map();
    q.all.all().forEach((row) => {
        if (!templates.has(row.protocol)) templates.set(row.protocol, row.id);
    });
    // Los clones (sin protocolo fijo) quedan después de los modelos reales.
    const scored = INDEX.map((entry) => ({ entry, s: score(entry, text) - (entry.device.protocol ? 0 : 15) }))
        .filter((item) => item.s > 0)
        .sort((a, b) => b.s - a.s || (a.entry.device.source === 'curado') - (b.entry.device.source === 'curado') || a.entry.index - b.entry.index);
    const results = scored.slice(0, limit).map(({ entry, s }) => {
        const { device } = entry;
        return {
            model: device.model,
            brand: device.brand || null,
            protocol: device.protocol,
            ...portInfo(device.protocol),
            note: device.note || null,
            curated: device.source === 'curado',
            templateId: device.protocol ? templates.get(device.protocol) ?? null : null,
            score: s,
        };
    });
    // Si lo escrito es un protocolo ("gt06", "teltonika"), lo mostramos primero.
    const qc = compact(text);
    if (PORTS[qc]) {
        results.unshift({
            model: `Protocolo ${qc}`,
            brand: null,
            protocol: qc,
            ...portInfo(qc),
            note: 'Todos los equipos que usan este protocolo van a este puerto.',
            curated: false,
            templateId: templates.get(qc) ?? null,
            score: 101,
        });
        if (results.length > limit) results.pop();
    }
    return { query: text, results, total: scored.length };
}

// ---------- Plantillas ----------
const json = (text, fallback) => {
    try {
        return JSON.parse(text);
    } catch {
        return fallback;
    }
};

const toTemplate = (row) => {
    const info = portInfo(row.protocol);
    return {
        id: row.id,
        seedKey: row.seed_key || null,
        protocol: row.protocol,
        name: row.name,
        // port propio de la plantilla (si el admin lo fijó); si no, el del protocolo
        port: row.port ?? null,
        effectivePort: row.port ?? info.port,
        configuredPort: info.configuredPort,
        defaultPort: info.defaultPort,
        password: row.password,
        notes: row.notes,
        source: row.source,
        steps: json(row.steps, []),
        updatedAt: row.updated_at,
        factory: Boolean(row.seed_key && SEEDS.some((seed) => seed.seedKey === row.seed_key)),
    };
};

const cleanText = (value, max, name, required = false) => {
    const text = String(value ?? '').trim();
    if (required && !text) throw new HttpError(400, `Falta ${name}`);
    if (text.length > max) throw new HttpError(400, `${name} es demasiado largo (máx. ${max})`);
    return text;
};

function validate(body = {}) {
    const protocol = cleanText(body.protocol, 40, 'el protocolo', true).toLowerCase();
    if (!/^[a-z0-9]+$/.test(protocol)) throw new HttpError(400, 'Protocolo inválido');
    const name = cleanText(body.name, 120, 'el nombre', true);
    let port = null;
    if (body.port !== undefined && body.port !== null && body.port !== '') {
        port = Number(body.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'Puerto inválido');
    }
    if (body.steps !== undefined && !Array.isArray(body.steps)) throw new HttpError(400, 'Los pasos deben ser una lista');
    const steps = (body.steps || []).slice(0, 40).map((s, index) => ({
        title: cleanText(s?.title, 120, `el título del paso ${index + 1}`),
        command: cleanText(s?.command, 500, `el comando del paso ${index + 1}`),
        note: cleanText(s?.note, 500, `la nota del paso ${index + 1}`),
    })).filter((s) => s.title || s.command || s.note);
    return {
        protocol,
        name,
        port,
        password: cleanText(body.password, 60, 'la clave'),
        notes: cleanText(body.notes, 2000, 'las notas'),
        source: cleanText(body.source, 500, 'la fuente'),
        steps: JSON.stringify(steps),
    };
}

const find = (id) => {
    const row = q.get.get(toId(id));
    if (!row) throw new HttpError(404, 'Plantilla no encontrada');
    return row;
};

const list = () => q.all.all().map(toTemplate);
const get = (id) => toTemplate(find(id));

function create(body, user) {
    const data = validate(body);
    const info = q.insert.run({ ...data, seedKey: null, updatedBy: user?.id ?? null });
    return get(info.lastInsertRowid);
}

function update(id, body, user) {
    const row = find(id);
    const data = validate(body);
    q.update.run({ ...data, id: row.id, updatedBy: user?.id ?? null });
    return get(row.id);
}

function remove(id) {
    const row = find(id);
    q.remove.run(row.id);
    return { deleted: true };
}

// Vuelve una plantilla de fábrica a sus valores originales.
function restore(id, user) {
    const row = find(id);
    const seed = SEEDS.find((s) => s.seedKey === row.seed_key);
    if (!seed) throw new HttpError(400, 'Esta plantilla no es de fábrica: no hay valores que restaurar');
    const { seedKey, ...data } = seedRow(seed, user?.id ?? null);
    q.update.run({ ...data, id: row.id });
    return get(row.id);
}

// Vuelve a crear las plantillas de fábrica que se hayan borrado.
function restoreMissing(user) {
    let created = 0;
    db.transaction(() => {
        SEEDS.forEach((seed) => {
            if (!q.bySeed.get(seed.seedKey)) {
                q.insert.run(seedRow(seed, user?.id ?? null));
                created += 1;
            }
        });
    })();
    return { created, templates: list() };
}

// ---------- Ajustes de la sección ----------
function settings() {
    const xmlState = configuredPorts();
    return {
        gpsHost: q.setting.get(HOST_KEY)?.value || '',
        traccarXmlReadable: xmlState.readable,
        configuredPorts: xmlState.ports,
        models: DEVICES.length,
        protocols: Object.keys(PORTS).length,
    };
}

function saveSettings(body = {}, user) {
    const host = String(body.gpsHost ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    if (host.length > 253) throw new HttpError(400, 'Dominio demasiado largo');
    if (host && !/^[a-z0-9.-]+$/i.test(host)) throw new HttpError(400, 'Escribe solo el dominio o la IP (sin http:// ni puerto)');
    q.saveSetting.run(HOST_KEY, host, user?.id ?? null);
    return settings();
}

// Puertos de todos los protocolos (para elegir en las plantillas).
function ports() {
    const configured = configuredPorts().ports;
    return Object.entries(PORTS).map(([protocol, port]) => ({
        protocol,
        defaultPort: port,
        configuredPort: configured[protocol] ?? null,
        port: configured[protocol] ?? port,
    }));
}

// Modelos de un protocolo (Dispositivo → Modelo, según el Perfil GPS).
// Sin protocolo: todos. Cada modelo ya lleva su marca («Jimi IoT JC450»).
function models(protocol) {
    const wanted = String(protocol || '').trim().toLowerCase();
    const ports = new Map();
    const portOf = (p) => {
        if (!ports.has(p)) ports.set(p, portInfo(p).port);
        return ports.get(p);
    };
    const seen = new Set();
    const list = [];
    DEVICES.forEach((device) => {
        if (!device.protocol || (wanted && device.protocol !== wanted)) return;
        const key = `${device.model.toLowerCase()}|${device.protocol}`;
        if (seen.has(key)) return;
        seen.add(key);
        list.push({ model: device.model, brand: device.brand || null, protocol: device.protocol, port: portOf(device.protocol) });
    });
    list.sort((a, b) => a.model.localeCompare(b.model, 'es'));
    return { protocol: wanted || null, models: list };
}

module.exports = {
    search,
    models,
    list,
    get,
    create,
    update,
    remove,
    restore,
    restoreMissing,
    settings,
    saveSettings,
    ports,
    resetPortCache,
};
