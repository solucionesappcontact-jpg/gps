const db = require('../../database/database');
const { EMAIL, SHORT, COMMAND, ROUTE } = require('./defaults');

// ===================================================================
// PLANTILLAS GUARDADAS (SQLite, tabla templates)
// ===================================================================
// Solo se guarda lo que el administrador cambió. Lo demás sale de
// defaults.js, así una mejora de fábrica llega sola a quien no la tocó.
// Cada gerente puede tener su propia versión (tabla tenant_templates),
// que va encima de la del administrador solo para él y sus usuarios.
// ===================================================================

const CATALOG = { email: EMAIL, short: SHORT, command: COMMAND, route: ROUTE };

// Campos editables de cada tipo (lo demás se ignora al guardar).
const FIELDS = {
    email: { subject: 200, heading: 200, body: 6000, button: 80 },
    short: { body: 1500 },
    command: { title: 120, message: 400, body: 3500 },
    route: { title: 120, message: 400, body: 3500 },
};

let statements = null;
const st = () => {
    if (!statements) {
        statements = {
            get: db.prepare('SELECT data, updated_at FROM templates WHERE kind = ? AND id = ?'),
            all: db.prepare('SELECT kind, id, data, updated_at FROM templates'),
            put: db.prepare(`
                INSERT INTO templates (kind, id, data, updated_by, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(kind, id) DO UPDATE SET data = excluded.data, updated_by = excluded.updated_by, updated_at = excluded.updated_at
            `),
            del: db.prepare('DELETE FROM templates WHERE kind = ? AND id = ?'),
            tGet: db.prepare('SELECT data, updated_at FROM tenant_templates WHERE manager_id = ? AND kind = ? AND id = ?'),
            tAll: db.prepare('SELECT kind, id, updated_at FROM tenant_templates WHERE manager_id = ?'),
            tPut: db.prepare(`
                INSERT INTO tenant_templates (manager_id, kind, id, data, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(manager_id, kind, id) DO UPDATE SET data = excluded.data, updated_by = excluded.updated_by, updated_at = excluded.updated_at
            `),
            tDel: db.prepare('DELETE FROM tenant_templates WHERE manager_id = ? AND kind = ? AND id = ?'),
            setting: db.prepare('SELECT value FROM settings WHERE key = ?'),
            putSetting: db.prepare(`
                INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, CURRENT_TIMESTAMP, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
            `),
            mark: db.prepare('INSERT OR IGNORE INTO template_marks (key) VALUES (?)'),
            hasMark: db.prepare('SELECT 1 FROM template_marks WHERE key = ?'),
        };
    }
    return statements;
};

const parse = (text) => {
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' ? value : {};
    } catch {
        return {};
    }
};

const spec = (kind, id) => CATALOG[kind]?.[id] || null;

const defaultsOf = (kind, id) => {
    const item = spec(kind, id);
    if (!item) return null;
    return kind === 'short' ? { body: item.body } : { ...item.defaults };
};

const stored = (kind, id, managerId = null) => {
    const row = managerId ? st().tGet.get(Number(managerId), kind, id) : st().get.get(kind, id);
    return row ? { data: parse(row.data), updatedAt: row.updated_at } : null;
};

// Plantilla efectiva: fábrica ← lo del administrador ← lo del gerente (si hay).
function get(kind, id, managerId = null) {
    const defaults = defaultsOf(kind, id);
    if (!defaults) return null;
    const data = { ...defaults };
    const layers = [stored(kind, id), managerId ? stored(kind, id, managerId) : null];
    layers.forEach((saved) => {
        Object.keys(FIELDS[kind]).forEach((field) => {
            if (typeof saved?.data?.[field] === 'string') data[field] = saved.data[field];
        });
    });
    return data;
}

// Limpia lo que llega del navegador.
function clean(kind, input) {
    const out = {};
    Object.entries(FIELDS[kind] || {}).forEach(([field, max]) => {
        if (typeof input?.[field] === 'string') out[field] = input[field].replace(/\r\n?/g, '\n').slice(0, max);
    });
    return out;
}

function save(kind, id, input, userId, managerId = null) {
    const data = { ...get(kind, id, managerId), ...clean(kind, input) };
    if (managerId) st().tPut.run(Number(managerId), kind, id, JSON.stringify(data), userId ?? null);
    else st().put.run(kind, id, JSON.stringify(data), userId ?? null);
    return data;
}

const remove = (kind, id, managerId = null) =>
    (managerId ? st().tDel.run(Number(managerId), kind, id) : st().del.run(kind, id)).changes > 0;

const customized = (managerId = null) => {
    const out = {};
    (managerId ? st().tAll.all(Number(managerId)) : st().all.all()).forEach((row) => {
        out[`${row.kind}:${row.id}`] = row.updated_at;
    });
    return out;
};

// ---------- Ajustes del módulo (tabla settings) ----------
const SETTINGS_KEY = 'templates.settings';
const DEFAULT_SETTINGS = {
    webUrl: '',
    expiry: { user: true, device: true, hour: 8, days: [7, 3, 1] },
};

function getSettings() {
    const saved = parse(st().setting.get(SETTINGS_KEY)?.value || '{}');
    return {
        ...DEFAULT_SETTINGS,
        ...saved,
        expiry: { ...DEFAULT_SETTINGS.expiry, ...(saved.expiry || {}) },
    };
}

function setSettings(patch, userId) {
    const next = { ...getSettings(), ...patch };
    st().putSetting.run(SETTINGS_KEY, JSON.stringify(next), userId ?? null);
    return next;
}

// Estado interno (última ejecución del programador, etc.).
const STATE_KEY = 'templates.state';
const getState = () => parse(st().setting.get(STATE_KEY)?.value || '{}');
const setState = (patch) => st().putSetting.run(STATE_KEY, JSON.stringify({ ...getState(), ...patch }), null);

// ---------- Marcas de "ya enviado" ----------
const marked = (key) => Boolean(st().hasMark.get(key));
const mark = (key) => st().mark.run(key).changes > 0;

module.exports = {
    CATALOG,
    FIELDS,
    spec,
    get,
    save,
    remove,
    defaultsOf,
    customized,
    getSettings,
    setSettings,
    getState,
    setState,
    marked,
    mark,
};
