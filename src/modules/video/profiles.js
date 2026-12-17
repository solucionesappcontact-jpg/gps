const db = require('../../database/database');
const config = require('../../config/env');
const owners = require('./owners');
const { HttpError } = require('../../utils/http');

// ===================================================================
// PERFILES DE CÁMARA POR MODELO (Configuración → Video, solo admin)
// ===================================================================
// Cada perfil dice cómo se habla con ese tipo de cámara:
//   mode: 'traccar'  → un solo servidor: los comandos van por Traccar
//         'gateway'  → dos servidores: la cámara también se conecta a
//                      nuestra pasarela (lista de grabaciones exacta)
//         'auto'     → pasarela si está conectada; si no, Traccar
//   (los CANALES ya no van en el perfil: cada cámara tiene los suyos,
//    se configuran en el dispositivo: video.channels y video.channelNames)
//   version:  'auto' | '2013' | '2019' (JT808)
//   stream:   'sub' (liviana, para ver en cuadrícula) | 'main' (mejor calidad)
// El perfil se elige así:
//   1. «Perfil de video» del dispositivo (atributo video.profile = id),
//   2. si no, el primero cuyo patrón coincide con el atributo «video.model»
//      o con el campo Modelo («Jimi IoT JC450» → perfil Jimi),
//   3. si no, «General» (defaults).
// Cada dispositivo puede cambiarlo con atributos:
// video.mode, video.version, video.stream.
// Canales de cada cámara: video.channels (cuántos) y video.channelNames
// (nombres, JSON ["Frontal","Cabina"]). Si no los tiene: 4 (o el valor
// antiguo del perfil, si se guardó con una versión anterior).
//
// GRABACIÓN EN LA NUBE (en este servidor), por perfil:
//   cloud: { enabled, when: 'ignition'|'always', channels: '12'|'1'|'all', days }
//   Recomendado: motor encendido, canales 1 y 2, calidad ligera, 7 días.
//   Cada vehículo puede cambiar su plan con el atributo video.cloudDays
//   ('0' = no grabar, o 1 / 3 / 7 / 12 / 15 días).
//
// DESPERTAR CÁMARAS DORMIDAS (JT/T 1078 5.8), por perfil:
//   wake: { enabled, minutes }  → si al pedir video la cámara no responde,
//   se le manda el SMS «WAKEUPminutos» (ver wake.js) y se vuelve a pedir.
//   Cada vehículo puede cambiarlo con video.wake ('true'/'false') y
//   video.wakeMinutes.
//
// MÁS DATOS DEL PERFIL (1.1.40), cada vehículo puede cambiarlos:
//   timezone:    hora del reloj de la cámara ('' = la detecta sola por la
//                pasarela, o la del servidor) → video.timezone
//   talkChannel: canal para conversar (1 por defecto)     → video.talkChannel
//   setup:       comandos de texto (como SMS) para dejar lista una cámara
//                nueva; se envían desde Dispositivo → Cámaras de video.
//
// PERFILES DEL GERENTE (1.1.43): un gerente con el módulo Video tiene sus
// propios perfiles (clave video.profiles.m<id>). Hasta que guarda algo usa
// los del administrador; desde que guarda, son solo suyos. Sus vehículos
// (los que tiene asignados) usan sus perfiles; los demás, los del admin.
// ===================================================================

const KEY = 'video.profiles';

// Planes de grabación en la nube (días que se guardan).
const CLOUD_DAYS = [1, 3, 7, 12, 15];
const CLOUD_WHEN = ['ignition', 'always'];
const CLOUD_CHANNELS = ['12', '1', 'all'];
const CLOUD_DEFAULT = { enabled: false, when: 'ignition', channels: '12', days: 7 };
const WAKE_DEFAULT = { enabled: false, minutes: 10 };
const SETUP_MAX = 20;

const DEFAULTS = {
    defaults: { mode: 'auto', version: 'auto', stream: 'sub', cloud: CLOUD_DEFAULT, wake: WAKE_DEFAULT },
    models: [
        { id: 'jimi', label: 'Jimi IoT (JC400, JC450, JC181…)', match: 'JC*, JIMI*', mode: 'traccar', version: 'auto', stream: 'sub' },
        { id: 'st600', label: 'ST600', match: 'ST600*', mode: 'gateway', version: 'auto', stream: 'sub' },
        { id: 'trackerking', label: 'TrackerKing', match: 'TK*, TRACKERKING*', mode: 'gateway', version: 'auto', stream: 'sub' },
        {
            id: 'at603',
            label: 'AT603 (dashcam ADAS/DSM)',
            match: 'AT603*, AT-603*, AD58*',
            mode: 'gateway',
            version: 'auto',
            stream: 'sub',
            timezone: '',
            talkChannel: 1,
            // Comandos de la lista oficial «AT603 Series Text Commands» que una
            // AT603 real aceptó («SET OK»): DMS y ADS encendidos y 1 foto + 1
            // video por alarma. EVENTALERT (envío de cada alarma a la plataforma)
            // y VOICESW,7 (voz en español) están en la lista, pero esa AT603
            // (firmware V26071701) contestó «Unknown instruction» / «launage not
            // support»: no todas las variantes los traen.
            setup: ['CONFIGS,@DMSSW,DMS,ON@DMSSW,ADS,ON@EVENTMEDIA,1,1'],
        },
    ],
};
// Perfiles de fábrica nuevos: aparecen solos en servidores que ya habían
// guardado sus perfiles (salvo que el administrador los haya borrado).
const NEW_BUILTINS = ['at603'];

const MODES = ['auto', 'traccar', 'gateway'];
const VERSIONS = ['auto', '2013', '2019'];
const STREAMS = ['sub', 'main'];

let statements = null;
const st = () => {
    if (!statements) {
        statements = {
            get: db.prepare('SELECT value FROM settings WHERE key = ?'),
            put: db.prepare(`
                INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, CURRENT_TIMESTAMP, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
            `),
        };
    }
    return statements;
};

const withExtras = (m) => ({ ...m, cloud: cleanCloud(m.cloud), wake: cleanWake(m.wake), timezone: timezoneOf(m.timezone), talkChannel: talkChannelOf(m.talkChannel, 1), setup: setupOf(m.setup) });

// Memoria de lo ya interpretado, por clave de settings: { raw, value }. Se
// relee solo el texto guardado (consulta por clave, barata) y únicamente si
// cambió se vuelve a interpretar el JSON y armar los perfiles. Así cualquier
// forma de guardar (save, saveFor, restaurar un respaldo) se nota sola.
// Lo devuelto se comparte entre llamadas: no se debe modificar.
const memo = new Map();
function readParsed(key, build) {
    const raw = st().get.get(key)?.value ?? null;
    const hit = memo.get(key);
    if (hit && hit.raw === raw) return hit.value;
    const value = build(raw);
    memo.set(key, { raw, value });
    return value;
}

function getAll() {
    return readParsed(KEY, (raw) => {
        try {
            const saved = JSON.parse(raw || 'null');
            if (saved && Array.isArray(saved.models)) {
                const dismissed = Array.isArray(saved.dismissed) ? saved.dismissed : [];
                const added = DEFAULTS.models.filter((m) => NEW_BUILTINS.includes(m.id) && !dismissed.includes(m.id) && !saved.models.some((x) => x.id === m.id));
                return {
                    defaults: withExtras({ ...DEFAULTS.defaults, ...(saved.defaults || {}) }),
                    models: [...saved.models, ...added].map(withExtras),
                    dismissed,
                };
            }
        } catch {
            // valor dañado: se usan los de fábrica
        }
        return { defaults: withExtras(DEFAULTS.defaults), models: DEFAULTS.models.map(withExtras), dismissed: [] };
    });
}

const pick = (value, list, fallback) => (list.includes(String(value)) ? String(value) : fallback);
const channelsOf = (value, fallback) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 16 ? n : fallback;
};

function cleanCloud(c) {
    const days = Number(c?.days);
    return {
        enabled: c?.enabled === true,
        when: pick(c?.when, CLOUD_WHEN, CLOUD_DEFAULT.when),
        channels: pick(c?.channels, CLOUD_CHANNELS, CLOUD_DEFAULT.channels),
        days: CLOUD_DAYS.includes(days) ? days : CLOUD_DEFAULT.days,
    };
}

// Minutos que la cámara queda despierta tras el SMS (0 = hasta encender el motor).
const wakeMinutesOf = (value, fallback) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : fallback;
};

// Diferencia fija con UTC («+08:00», «UTC-5», «-03:30») → minutos, o null.
function offsetMinutesOf(value) {
    const m = /^(?:UTC|GMT)?\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i.exec(String(value || '').trim());
    if (!m) return null;
    const minutes = (Number(m[2]) * 60 + Number(m[3] || 0)) * (m[1] === '-' ? -1 : 1);
    return Math.abs(minutes) <= 14 * 60 && Number(m[3] || 0) % 15 === 0 ? minutes : null;
}
const offsetText = (minutes) => {
    const abs = Math.abs(minutes);
    return `${minutes < 0 ? '-' : '+'}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
};

// Hora de la cámara: diferencia con UTC («+08:00», como en la lista de la web),
// una zona IANA (ej. Asia/Shanghai, de versiones anteriores) o '' = automática.
function timezoneOf(value) {
    const zone = String(value || '').trim();
    if (!zone) return '';
    const offset = offsetMinutesOf(zone);
    if (offset !== null) return offsetText(offset);
    if (/^(?:UTC|GMT)?\s*[+-]\s*\d/i.test(zone)) return ''; // diferencia fuera de rango
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(new Date());
        return zone;
    } catch {
        return '';
    }
}

function talkChannelOf(value, fallback) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 255 ? n : fallback;
}

// Comandos de configuración: uno por renglón, como un SMS (sin tildes).
function setupOf(value) {
    const list = Array.isArray(value) ? value : String(value || '').split(/\r?\n/);
    return list
        .map((line) => String(line || '').trim().slice(0, 400))
        .filter((line) => line && !/[^\x20-\x7e]/.test(line))
        .slice(0, SETUP_MAX);
}

function cleanWake(w) {
    return { enabled: w?.enabled === true, minutes: wakeMinutesOf(w?.minutes, WAKE_DEFAULT.minutes) };
}

function cleanProfile(p, index) {
    const label = String(p?.label || '').trim().slice(0, 80);
    const match = String(p?.match || '').trim().slice(0, 200);
    if (!label || !match) throw new HttpError(400, `Perfil ${index + 1}: falta el nombre o el modelo`);
    return {
        id: String(p.id || `p${Date.now().toString(36)}${index}`).replace(/[^a-z0-9_-]/gi, '').slice(0, 40) || `p${index}`,
        label,
        match,
        mode: pick(p.mode, MODES, 'auto'),
        version: pick(p.version, VERSIONS, 'auto'),
        stream: pick(p.stream, STREAMS, 'sub'),
        cloud: cleanCloud(p.cloud),
        wake: cleanWake(p.wake),
        timezone: timezoneOf(p.timezone),
        talkChannel: talkChannelOf(p.talkChannel, 1),
        setup: setupOf(p.setup),
    };
}

function cleanSet(body) {
    const models = (Array.isArray(body?.models) ? body.models : []).slice(0, 50).map(cleanProfile);
    const d = body?.defaults || {};
    return {
        defaults: {
            mode: pick(d.mode, MODES, 'auto'),
            version: pick(d.version, VERSIONS, 'auto'),
            stream: pick(d.stream, STREAMS, 'sub'),
            cloud: cleanCloud(d.cloud),
            wake: cleanWake(d.wake),
            timezone: timezoneOf(d.timezone),
            talkChannel: talkChannelOf(d.talkChannel, 1),
            setup: setupOf(d.setup),
        },
        models,
    };
}

function save(body, user) {
    const value = cleanSet(body);
    // De fábrica borrados a propósito: no vuelven a aparecer.
    value.dismissed = [...new Set([...(getAll().dismissed || []), ...NEW_BUILTINS.filter((id) => !value.models.some((m) => m.id === id))])];
    st().put.run(KEY, JSON.stringify(value), user?.id ?? null);
    memo.delete(KEY);
    return getAll();
}

// ---------- Perfiles propios de cada gerente ----------
const managerKey = (managerId) => `video.profiles.m${Number(managerId)}`;

function savedFor(managerId) {
    if (!managerId) return null;
    return readParsed(managerKey(managerId), (raw) => {
        try {
            const saved = JSON.parse(raw || 'null');
            if (saved && Array.isArray(saved.models)) {
                return { defaults: withExtras({ ...DEFAULTS.defaults, ...(saved.defaults || {}) }), models: saved.models.map(withExtras) };
            }
        } catch {
            // valor dañado: los del administrador
        }
        return null;
    });
}

// Perfiles que usa un gerente: los suyos o, si nunca guardó, los del admin.
function getFor(managerId) {
    const own = savedFor(managerId);
    if (own) return { ...own, inherited: false };
    const all = getAll();
    return { defaults: all.defaults, models: all.models, inherited: true };
}

function saveFor(managerId, body, user) {
    st().put.run(managerKey(managerId), JSON.stringify(cleanSet(body)), user?.id ?? null);
    memo.delete(managerKey(managerId));
    owners.invalidate();
    return getFor(managerId);
}

// Gerentes que tienen perfiles propios (para saber de quién es cada vehículo).
const managersWithProfiles = () =>
    db.prepare("SELECT key FROM settings WHERE key LIKE 'video.profiles.m%'").all()
        .map((row) => Number(String(row.key).slice('video.profiles.m'.length)))
        .filter((id) => Number.isInteger(id) && id > 0);

// Perfiles que tocan a un vehículo: los de su gerente (si tiene propios) o los del admin.
function setForDevice(device) {
    const managerId = owners.managerOfDevice(device?.id);
    return (managerId && savedFor(managerId)) || getAll();
}

// «JC*, JIMI*» → ¿coincide con el modelo? Las expresiones de cada patrón se
// arman una sola vez (los patrones son pocos: los de los perfiles).
const compiled = new Map();
function matchersOf(pattern) {
    let list = compiled.get(pattern);
    if (!list) {
        if (compiled.size > 500) compiled.clear();
        list = pattern
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean)
            .map((part) => new RegExp(`^${part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i'));
        compiled.set(pattern, list);
    }
    return list;
}
const matches = (pattern, model) => matchersOf(String(pattern)).some((re) => re.test(model));

const DEFAULT_CHANNELS = 4;

// Nombres de los canales: JSON ["Frontal","Cabina"] o «Frontal, Cabina».
function channelNamesOf(value, count) {
    let list = [];
    if (Array.isArray(value)) list = value;
    else if (typeof value === 'string' && value.trim()) {
        try {
            const parsed = JSON.parse(value);
            list = Array.isArray(parsed) ? parsed : [];
        } catch {
            list = value.split(',');
        }
    }
    return Array.from({ length: count }, (_, i) => String(list[i] ?? '').trim().slice(0, 40) || `Canal ${i + 1}`);
}

// Grabación en la nube del vehículo: la del perfil o su plan propio.
function cloudOf(profileCloud, deviceDays, channelCount) {
    const c = cleanCloud(profileCloud);
    let { enabled, days } = c;
    let source = 'profile';
    if (deviceDays !== undefined && deviceDays !== null && String(deviceDays).trim() !== '') {
        const n = Number(deviceDays);
        source = 'device';
        if (n === 0) enabled = false;
        else if (CLOUD_DAYS.includes(n)) {
            enabled = true;
            days = n;
        }
    }
    let list = [1, 2];
    if (c.channels === '1') list = [1];
    if (c.channels === 'all') list = Array.from({ length: channelCount }, (_, i) => i + 1);
    return { enabled, when: c.when, channelsMode: c.channels, channels: list.filter((n) => n <= channelCount), days, source };
}

const modelOf = (device) => String(device?.attributes?.['video.model'] || device?.model || '').trim();

// Perfil efectivo para un dispositivo de Traccar.
function resolve(device) {
    const all = setForDevice(device);
    const model = modelOf(device);
    const a = device?.attributes || {};
    const chosen = a['video.profile'] ? all.models.find((p) => p.id === String(a['video.profile'])) : null;
    const profile = chosen || (model ? all.models.find((p) => matches(p.match, model)) : null);
    const base = { ...all.defaults, ...(profile || {}) };
    const channels = channelsOf(a['video.channels'], channelsOf(base.channels, DEFAULT_CHANNELS));
    return {
        model,
        profileId: profile?.id || null,
        profileLabel: profile?.label || 'General',
        profileChosen: Boolean(chosen),
        mode: pick(a['video.mode'], MODES, base.mode),
        channels,
        channelNames: channelNamesOf(a['video.channelNames'], channels),
        cloud: cloudOf(base.cloud, a['video.cloudDays'], channels),
        version: pick(a['video.version'], VERSIONS, base.version),
        stream: pick(a['video.stream'], STREAMS, base.stream),
        wake: wakeOf(base.wake, a),
        timezone: timezoneOf(a['video.timezone']) || timezoneOf(base.timezone),
        talkChannel: talkChannelOf(a['video.talkChannel'], talkChannelOf(base.talkChannel, 1)),
        setup: setupOf(base.setup),
    };
}

// Despertar del vehículo: el del perfil, salvo que el dispositivo lo cambie.
function wakeOf(profileWake, attributes) {
    const w = cleanWake(profileWake);
    const own = attributes?.['video.wake'];
    let enabled = w.enabled;
    if (own !== undefined && own !== null && String(own).trim() !== '') enabled = ['true', '1', 'yes', 'si', 'sí'].includes(String(own).trim().toLowerCase());
    return { enabled, minutes: wakeMinutesOf(attributes?.['video.wakeMinutes'], w.minutes) };
}

// Lo que el formulario del dispositivo muestra como «Según el perfil».
const pickBrief = (p) => ({
    mode: p.mode,
    version: p.version,
    stream: p.stream,
    cloud: p.cloud,
    wake: p.wake,
    timezone: p.timezone || '',
    talkChannel: p.talkChannel || 1,
    setupCount: (p.setup || []).length,
});

// Lista corta para el formulario del dispositivo (cualquier usuario con sesión).
const brief = (set = getAll()) => {
    const all = set;
    return {
        defaults: pickBrief(all.defaults),
        cloudDays: CLOUD_DAYS,
        models: all.models.map((m) => ({ id: m.id, label: m.label, match: m.match, ...pickBrief(m) })),
    };
};

// Minutos de diferencia con UTC de la zona horaria de las cámaras.
function tzOffsetMinutes(date = new Date(), timeZone = config.timeZone) {
    const fixed = offsetMinutesOf(timeZone);
    if (fixed !== null) return fixed;
    try {
        const parts = Object.fromEntries(
            new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
                .formatToParts(date)
                .map((p) => [p.type, p.value]),
        );
        const local = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
        return Math.round((local - date.getTime()) / 60000);
    } catch {
        return 0;
    }
}

module.exports = { getFor, saveFor, setForDevice, managersWithProfiles, DEFAULTS, CLOUD_DAYS, WAKE_DEFAULT, getAll, save, resolve, brief, matches, modelOf, channelNamesOf, cloudOf, wakeOf, tzOffsetMinutes };
