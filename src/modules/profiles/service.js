const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const xml = require('../../integrations/traccarXml');
const channels = require('../channels/service');
const { HttpError } = require('../../utils/http');
const { ALERTS, PROTOCOLS, RULES } = require('./catalog');

// ===================================================================
// PERFILES DE GPS
// ===================================================================
// 1) Con cada posición que reenvía Traccar sabemos el protocolo de cada
//    equipo. Si ese protocolo necesita una regla (ej. Teltonika), se la
//    vinculamos al equipo en Traccar automáticamente.
// 2) Guardamos qué datos manda cada protocolo (diagnóstico), para confirmar
//    con tus equipos reales qué alertas funcionan.
// ===================================================================

const q = {
    profile: db.prepare('SELECT * FROM device_profiles WHERE device_id = ?'),
    upsertProfile: db.prepare(`
        INSERT INTO device_profiles (device_id, protocol, linked, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(device_id) DO UPDATE SET protocol = excluded.protocol, linked = excluded.linked, updated_at = excluded.updated_at
    `),
    allProfiles: db.prepare('SELECT * FROM device_profiles'),
    counts: db.prepare('SELECT protocol, COUNT(*) AS devices FROM device_profiles GROUP BY protocol'),
    sample: db.prepare('SELECT * FROM protocol_samples WHERE protocol = ?'),
    samples: db.prepare('SELECT * FROM protocol_samples'),
    upsertSample: db.prepare(`
        INSERT INTO protocol_samples (protocol, attributes, alarms, ignition_seen, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(protocol) DO UPDATE SET attributes = excluded.attributes, alarms = excluded.alarms,
            ignition_seen = excluded.ignition_seen, updated_at = excluded.updated_at
    `),
    setting: db.prepare('SELECT value FROM settings WHERE key = ?'),
    saveSetting: db.prepare(`
        INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `),
};

const json = (text, fallback) => {
    try {
        return JSON.parse(text);
    } catch {
        return fallback;
    }
};

// ---------- Reglas en Traccar (ids guardados en settings) ----------
const RULE_IDS_KEY = 'profiles.ruleIds';
const ruleIds = () => json(q.setting.get(RULE_IDS_KEY)?.value || '{}', {});
const saveRuleIds = (ids) => q.saveSetting.run(RULE_IDS_KEY, JSON.stringify(ids));

const rulesFor = (protocol) => Object.entries(RULES).filter(([, rule]) => rule.protocols.includes(protocol));

// Crea o actualiza en Traccar los Atributos calculados del catálogo.
async function ensureRules() {
    const existing = (await traccar.asService('/api/attributes/computed')) || [];
    const ids = {};
    for (const [key, rule] of Object.entries(RULES)) {
        const body = { description: rule.description, attribute: rule.attribute, expression: rule.expression, type: rule.type, priority: 0 };
        const found = existing.find((item) => item.description === rule.description);
        if (!found) {
            const created = await traccar.asService('/api/attributes/computed', { method: 'POST', json: body });
            ids[key] = created.id;
        } else {
            if (found.expression !== rule.expression || found.attribute !== rule.attribute) {
                await traccar.asService(`/api/attributes/computed/${found.id}`, { method: 'PUT', json: { ...found, ...body } });
            }
            ids[key] = found.id;
        }
    }
    saveRuleIds(ids);
    return ids;
}

// Al arrancar: corrige las reglas que ya están en Traccar si su expresión
// cambió en una versión nueva. No crea las que faltan (eso lo hace el admin
// o el primer equipo de ese protocolo).
async function refreshRules() {
    const existing = (await traccar.asService('/api/attributes/computed')) || [];
    let updated = 0;
    for (const rule of Object.values(RULES)) {
        const found = existing.find((item) => item.description === rule.description);
        if (found && (found.expression !== rule.expression || found.attribute !== rule.attribute || found.type !== rule.type)) {
            await traccar.asService(`/api/attributes/computed/${found.id}`, { method: 'PUT', json: { ...found, attribute: rule.attribute, expression: rule.expression, type: rule.type } });
            updated += 1;
        }
    }
    if (updated) console.log(`[PERFILES GPS] ${updated} regla(s) actualizada(s) en Traccar.`);
    return updated;
}

const link = async (deviceId, attributeId) => {
    try {
        await traccar.asService('/api/permissions', { method: 'POST', json: { deviceId, attributeId } });
    } catch (error) {
        // Ya estaba vinculado: Traccar responde error de duplicado.
        if (!/duplicate|already|exist|unique/i.test(error.message)) throw error;
    }
};

const unlink = async (deviceId, attributeId) => {
    await traccar.asService('/api/permissions', { method: 'DELETE', json: { deviceId, attributeId } }).catch(() => {});
};

// Deja vinculadas exactamente las reglas que le tocan a ese protocolo.
async function applyProfile(deviceId, protocol, previous) {
    let ids = ruleIds();
    const wanted = rulesFor(protocol).map(([key]) => key);
    if (wanted.some((key) => !ids[key])) ids = await ensureRules();
    const before = previous ? json(previous.linked || '[]', []) : [];
    for (const key of before.filter((k) => !wanted.includes(k))) {
        if (ids[key]) await unlink(deviceId, ids[key]);
    }
    for (const key of wanted) {
        await link(deviceId, ids[key]);
    }
    q.upsertProfile.run(deviceId, protocol, JSON.stringify(wanted));
    return wanted;
}

// ---------- Con cada posición reenviada ----------
const known = new Map(); // deviceId -> { protocol, at } (evita consultar la base cada vez)
const pending = new Set();
// Vehículos que no reportan en un día se olvidan (memoria).
setInterval(() => {
    const limit = Date.now() - 24 * 3600 * 1000;
    known.forEach((entry, id) => {
        if (entry.at < limit) known.delete(id);
    });
}, 3600 * 1000).unref();

// Diagnóstico en memoria; se guarda cada minuto.
const observed = new Map(); // protocol -> { attributes, alarms:Set, ignition }
let dirty = false;

const remember = (position) => {
    const protocol = position.protocol;
    let sample = observed.get(protocol);
    if (!sample) {
        const row = q.sample.get(protocol);
        sample = {
            attributes: json(row?.attributes || '{}', {}),
            alarms: new Set(json(row?.alarms || '[]', [])),
            ignition: Boolean(row?.ignition_seen),
        };
        observed.set(protocol, sample);
    }
    Object.entries(position.attributes || {}).forEach(([key, value]) => {
        if (Object.keys(sample.attributes).length < 120 || key in sample.attributes) {
            sample.attributes[key] = typeof value === 'string' ? value.slice(0, 40) : value;
        }
    });
    if (position.attributes?.alarm) String(position.attributes.alarm).split(',').forEach((a) => sample.alarms.add(a.trim()));
    if (position.attributes && 'ignition' in position.attributes) sample.ignition = true;
    dirty = true;
};

const flush = () => {
    if (!dirty) return;
    dirty = false;
    observed.forEach((sample, protocol) => {
        q.upsertSample.run(protocol, JSON.stringify(sample.attributes), JSON.stringify([...sample.alarms]), sample.ignition ? 1 : 0);
    });
};
setInterval(flush, 60_000).unref();

async function onPosition({ device, position }) {
    if (!position?.protocol || !device?.id) return;
    remember(position);
    const protocol = String(position.protocol);
    const hit = known.get(device.id);
    if (hit?.protocol === protocol) {
        hit.at = Date.now();
        return;
    }
    if (pending.has(device.id)) return;
    const previous = q.profile.get(device.id);
    if (previous && previous.protocol === protocol) {
        known.set(device.id, { protocol, at: Date.now() });
        return;
    }
    pending.add(device.id);
    try {
        await applyProfile(device.id, protocol, previous);
        known.set(device.id, { protocol, at: Date.now() });
    } finally {
        pending.delete(device.id);
    }
}

// ---------- Administrador ----------

// Revisa TODOS los equipos con su última posición y vincula reglas.
async function syncAll() {
    await ensureRules();
    const positions = (await traccar.asService('/api/positions')) || [];
    let linked = 0;
    for (const position of positions) {
        if (!position.protocol) continue;
        remember(position);
        const wanted = await applyProfile(position.deviceId, position.protocol, q.profile.get(position.deviceId));
        known.set(position.deviceId, { protocol: position.protocol, at: Date.now() });
        linked += wanted.length;
    }
    flush();
    return { devices: positions.length, rulesLinked: linked };
}

const XML_SETTINGS = {
    'event.ignoreDuplicateAlerts': 'true',
    'processing.computedAttributes.lastAttributes': 'true',
};

function overview() {
    flush();
    const counts = Object.fromEntries(q.counts.all().map((row) => [row.protocol, row.devices]));
    const samples = Object.fromEntries(
        q.samples.all().map((row) => [
            row.protocol,
            { attributes: json(row.attributes, {}), alarms: json(row.alarms, []), ignitionSeen: Boolean(row.ignition_seen), updatedAt: row.updated_at },
        ]),
    );
    let entries = {};
    try {
        entries = xml.readEntries();
    } catch {
        entries = null;
    }
    const ids = ruleIds();
    const protocols = Object.entries(PROTOCOLS).map(([id, spec]) => ({
        id,
        ...spec,
        devices: counts[id] || 0,
        observed: samples[id] || null,
        rules: rulesFor(id).map(([key, rule]) => ({ key, alert: rule.alert, description: rule.description, expression: rule.expression, created: Boolean(ids[key]) })),
    }));
    // Protocolos que llegan pero no están en el catálogo.
    Object.keys({ ...counts, ...samples })
        .filter((id) => !PROTOCOLS[id])
        .forEach((id) => protocols.push({ id, label: id, unknown: true, devices: counts[id] || 0, observed: samples[id] || null, rules: [] }));
    return {
        alerts: ALERTS,
        protocols,
        settings: entries
            ? Object.fromEntries(Object.entries(XML_SETTINGS).map(([key, value]) => [key, entries[key] === value]))
            : null,
    };
}

function applySettings(user) {
    return channels.saveSettings({ ...XML_SETTINGS }, user);
}

async function testRule(key, deviceId) {
    const rule = RULES[key];
    if (!rule) throw new HttpError(404, 'Regla desconocida');
    const id = Number(deviceId);
    if (!id) throw new HttpError(400, 'Elige un dispositivo');
    const result = await traccar.asService(`/api/attributes/computed/test?deviceId=${id}`, {
        method: 'POST',
        json: { description: rule.description, attribute: rule.attribute, expression: rule.expression, type: rule.type },
    });
    return { result: result ?? null };
}

module.exports = { onPosition, syncAll, overview, applySettings, testRule, ensureRules, refreshRules };
