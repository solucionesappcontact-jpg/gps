const fs = require('fs');
const path = require('path');
const config = require('../../config/env');
const xml = require('../../integrations/traccarXml');
const { HttpError } = require('../../utils/http');
const { toVelocityText, VELOCITY_PREAMBLE } = require('./render');
const { ALARMS } = require('./defaults');

// ===================================================================
// PLANTILLAS DE TRACCAR (.vm) — mensajes cortos en español
// ===================================================================
// Traccar 6.9 o más nuevo:  templates/notifications/<idioma>/<evento>.vm
//   Cada archivo trae el asunto ($subject), el texto corto ($digest, el que
//   usan SMS/WhatsApp, Telegram, Push y el aviso de la web) y el correo.
//   Aquí solo se cambia $digest de la carpeta "es" (usuarios en español).
// Traccar 6.8 o anterior:   templates/short/<evento>.vm  (sin idiomas: el
//   cambio vale para todos los usuarios).
// Antes del primer cambio se guarda el original en templates/.vz-backup/.
// Traccar lee las plantillas en cada aviso: no hace falta reiniciarlo.
// ===================================================================

const START = '## vz:inicio';
const END = '## vz:fin';
const HEADER_NOTE = `${START} (texto generado por platform-api: Configuración → Plantillas. No lo edites a mano)`;

const installDir = () => config.backups.traccarDir || path.dirname(path.dirname(config.traccarConfig.file));

function templatesDir() {
    if (process.env.TRACCAR_TEMPLATES_DIR) return path.resolve(process.env.TRACCAR_TEMPLATES_DIR);
    let root = '';
    try {
        if (xml.status().readable) root = xml.readEntries()['templates.root'] || '';
    } catch {
        root = '';
    }
    if (root) return path.isAbsolute(root) ? root : path.resolve(installDir(), root);
    return path.join(installDir(), 'templates');
}

const canWrite = (target) => {
    try {
        fs.accessSync(target, fs.constants.W_OK);
        return true;
    } catch {
        return false;
    }
};

function info() {
    const dir = templatesDir();
    let layout = 'missing';
    let folder = null;
    if (fs.existsSync(path.join(dir, 'notifications'))) {
        layout = 'notifications';
        folder = path.join(dir, 'notifications', 'es');
    } else if (fs.existsSync(path.join(dir, 'short'))) {
        layout = 'legacy';
        folder = path.join(dir, 'short');
    }
    const writable = Boolean(folder) && (fs.existsSync(folder) ? canWrite(folder) : canWrite(path.dirname(folder))) && canWrite(dir);
    return { dir, layout, folder, writable };
}

const fileFor = (state, event) => path.join(state.folder, `${event}.vm`);
const backupFor = (state, file) => path.join(state.dir, '.vz-backup', path.relative(state.dir, file));
const createdMark = (backup) => `${backup}.creado`;

// Original (el de Traccar antes de nuestro primer cambio).
function original(state, event) {
    const file = fileFor(state, event);
    const backup = backupFor(state, file);
    if (fs.existsSync(backup)) return fs.readFileSync(backup, 'utf8');
    if (fs.existsSync(createdMark(backup))) return null;
    if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8');
        if (!text.includes(START)) return text;
    }
    return null;
}

function ensureBackup(state, event) {
    const file = fileFor(state, event);
    const backup = backupFor(state, file);
    if (fs.existsSync(backup) || fs.existsSync(createdMark(backup))) return;
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    if (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes(START)) fs.copyFileSync(file, backup);
    else fs.writeFileSync(createdMark(backup), 'Archivo creado por platform-api (no existía en Traccar)\n');
}

// Si la carpeta "es" no tiene el archivo, se parte del inglés (asunto y correo).
function baseText(state, event) {
    const own = original(state, event);
    if (own) return own;
    if (state.layout === 'notifications') {
        const en = path.join(state.dir, 'notifications', 'en', `${event}.vm`);
        if (fs.existsSync(en)) return fs.readFileSync(en, 'utf8');
    }
    return `#set($subject = "$device.name")\n`;
}

// ---------- Variables → Velocity ----------
const DATE = "$dateTool.format('dd/MM/yyyy HH:mm', $event.eventTime, $locale, $timezone)";

function variableMap(event, spec, company) {
    return {
        vehicle: { value: '$!{device.name}' },
        event: { value: toVelocityText(spec.event, {}) },
        time: { value: `#if($event.eventTime)${DATE}#{end}` },
        address: { value: '#if($position && $position.address)${position.address}#{else}#if($position)${position.latitude}, ${position.longitude}#{else}Sin ubicación#{end}#{end}' },
        mapUrl: { value: '#if($position)https://www.google.com/maps?q=${position.latitude},${position.longitude}#{end}', cond: '$position' },
        speed: { value: '$!{vzSpeed}', cond: '$position' },
        geofence: { value: '#if($geofence)$!{geofence.name}#{end}', cond: '$geofence' },
        alarm: { value: '$!{vzAlarm}', cond: '$vzAlarm' },
        driver: { value: "#if($driver)$!{driver.name}#{else}$!{event.getString('driverUniqueId')}#{end}" },
        maintenance: { value: '#if($maintenance)$!{maintenance.name}#{end}', cond: '$maintenance' },
        result: { value: "#if($position)$!{position.getString('result')}#{end}", cond: '$position' },
        user: { value: '$!{user.name}', cond: '$user' },
        company: { value: toVelocityText(company || '', {}) },
    };
}

const quote = (text) => String(text).replace(/["\\$#]/g, '');

function preamble(body) {
    const lines = [HEADER_NOTE, VELOCITY_PREAMBLE.trimEnd()];
    if (/\{\{\s*[#^/]?\s*speed\s*\}\}/.test(body)) {
        lines.push(
            "#set($vzSpeed = '')",
            '#if($position)',
            "#if($speedUnit == 'mph')",
            '#set($vzSpeedValue = $position.speed * 1.15078)',
            "#set($vzSpeed = \"$numberTool.format('0', $vzSpeedValue) mph\")",
            "#elseif($speedUnit == 'kn')",
            "#set($vzSpeed = \"$numberTool.format('0', $position.speed) kn\")",
            '#else',
            '#set($vzSpeedValue = $position.speed * 1.852)',
            "#set($vzSpeed = \"$numberTool.format('0', $vzSpeedValue) km/h\")",
            '#end',
            '#end',
        );
    }
    if (/\{\{\s*[#^/]?\s*alarm\s*\}\}/.test(body)) {
        const map = Object.entries(ALARMS).map(([k, v]) => `"${quote(k)}": "${quote(v)}"`).join(', ');
        lines.push(
            `#set($vzAlarms = {${map}})`,
            "#set($vzAlarmKey = $event.getString('alarm'))",
            "#set($vzAlarm = '')",
            '#if($vzAlarmKey)',
            '#set($vzAlarm = $vzAlarmKey)',
            '#if($vzAlarms.get($vzAlarmKey))',
            '#set($vzAlarm = $vzAlarms.get($vzAlarmKey))',
            '#end',
            '#end',
        );
    }
    return lines;
}

// Arma el archivo .vm completo a partir del original.
function build(state, event, spec, body, company) {
    const compiled = toVelocityText(body, variableMap(event, spec, company));
    const block = [...preamble(body), `#define($vzDigest)${compiled}#{end}##`];
    const source = baseText(state, event).replace(/\r\n?/g, '\n');
    let lines = source.split('\n');
    // Por si quedó un bloque nuestro (no debería: se parte del original).
    const s = lines.findIndex((l) => l.startsWith(START));
    const e = lines.findIndex((l) => l.startsWith(END));
    if (s >= 0 && e > s) lines.splice(s, e - s + 1);

    if (state.layout === 'notifications') {
        lines = lines.filter((l) => !/^\s*#set\s*\(\s*\$digest\s*=/.test(l));
        let at = lines.findIndex((l) => /^\s*<(!DOCTYPE|html)/i.test(l));
        if (at < 0) at = lines.length;
        lines.splice(at, 0, ...block, '#set($digest = "$vzDigest")', END);
        return lines.join('\n');
    }
    // Formato antiguo: se conservan las líneas de directivas del inicio
    // (asunto, alarmas…) y el resto del archivo ES el mensaje.
    let head = 0;
    while (head < lines.length && (/^\s*#(set|if|elseif|else|end)\b/.test(lines[head]) || /^\s*#\{?(else|end)\}?\s*$/.test(lines[head]) || !lines[head].trim())) head += 1;
    return [...lines.slice(0, head).filter((l) => l.trim()), ...block, END, '$vzDigest'].join('\n');
}

function assertReady(state) {
    if (state.layout === 'missing') {
        if (process.env.VZ_INSTALL_MODE === 'docker-existente') throw new HttpError(409, 'Tu Traccar guarda las plantillas dentro de su contenedor y no las comparte con Velozatech. En el servidor ejecuta: cd /opt/velozatech && sudo ./docker/existente/plantillas.sh');
        throw new HttpError(409, `No se encontró la carpeta de plantillas de Traccar (${state.dir}). Configura TRACCAR_INSTALL_DIR o TRACCAR_TEMPLATES_DIR en .env.`);
    }
    if (!state.writable) throw new HttpError(503, `La API no tiene permiso para escribir en ${state.folder}. En el servidor: sudo chown -R <usuario-de-la-api> ${state.dir}`);
}

function writeAtomic(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.vz-tmp`;
    try {
        fs.writeFileSync(temp, text, 'utf8');
        fs.renameSync(temp, file);
    } catch (error) {
        // Archivo montado suelto en Docker (EBUSY) o carpeta sin permiso para
        // crear el temporal: se escribe dentro del mismo archivo.
        try {
            fs.rmSync(temp, { force: true });
        } catch {
            // no existe
        }
        if (!['EBUSY', 'EXDEV', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        fs.writeFileSync(file, text, 'utf8');
    }
}

function writeShort(event, spec, body, company) {
    const state = info();
    assertReady(state);
    const text = build(state, event, spec, body, company);
    ensureBackup(state, event);
    writeAtomic(fileFor(state, event), text);
    return { file: fileFor(state, event) };
}

function restoreShort(event) {
    const state = info();
    if (state.layout === 'missing') return { restored: false };
    assertReady(state);
    const file = fileFor(state, event);
    const backup = backupFor(state, file);
    if (fs.existsSync(backup)) {
        writeAtomic(file, fs.readFileSync(backup, 'utf8'));
        return { restored: true };
    }
    if (fs.existsSync(createdMark(backup))) {
        fs.rmSync(file, { force: true });
        fs.rmSync(createdMark(backup), { force: true });
        return { restored: true };
    }
    return { restored: false };
}

// Estado de cada evento: si el archivo existe y si ya tiene nuestro texto.
function shortState(event) {
    const state = info();
    if (!state.folder) return { exists: false, applied: false };
    const file = fileFor(state, event);
    try {
        const text = fs.readFileSync(file, 'utf8');
        return { exists: true, applied: text.includes(START) };
    } catch {
        return { exists: false, applied: false };
    }
}

// ---------- Correo del reporte programado (lo envía Traccar) ----------
// Solo Traccar 6.9+: notifications/es/scheduledReport.vm (si no existe,
// Traccar usa el inglés). Se escribe el diseño de la plataforma.
function writeScheduledReport({ subjectParts, html, digest }) {
    const state = info();
    if (state.layout !== 'notifications') {
        throw new HttpError(409, 'Tu versión de Traccar no permite cambiar el correo de los reportes programados (necesita Traccar 6.9 o más nuevo).');
    }
    assertReady(state);
    const event = 'scheduledReport';
    ensureBackup(state, event);
    const text = [HEADER_NOTE, VELOCITY_PREAMBLE.trimEnd(), ...subjectParts, digest, END, html].join('\n');
    writeAtomic(fileFor(state, event), text);
    return { file: fileFor(state, event) };
}

module.exports = { info, templatesDir, writeShort, restoreShort, shortState, writeScheduledReport, build, START };
