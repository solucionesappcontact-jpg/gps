const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const commandLog = require('../commandLog/service');
const membership = require('../tenants/membership');
const { serverTimeZone } = require('../../utils/serverTime');
const { formatDateTime } = require('../../utils/format');
const access = require('../access/service');
const generator = require('../scheduledReports/generator');
const settings = require('./settings');
const ai = require('./ai');
const reportFiles = require('./reports');

// ===================================================================
// EL BOT DEL CHAT («Asistente»)
// ===================================================================
// Conversación por pasos con botones de respuesta rápida. Cada respuesta
// del bot es { body, meta: { options: [{ id, label }], card } }.
// Lo que el usuario toca llega como «option» (id del botón); lo que
// escribe llega como texto y se interpreta con palabras clave o, si está
// encendida, con la IA (ai.js). Las acciones corren con la sesión del
// propio usuario: el bot nunca puede hacer lo que él no podría.
// ===================================================================

const BOT_ID = 0;

const q = {
    state: db.prepare('SELECT state FROM assistant_state WHERE user_id = ?'),
    saveState: db.prepare(`
        INSERT INTO assistant_state (user_id, state, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(user_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at
    `),
};
const parse = (text, fallback) => {
    try {
        return text ? JSON.parse(text) : fallback;
    } catch {
        return fallback;
    }
};
const getState = (userId) => parse(q.state.get(userId)?.state, {});
const setState = (userId, state) => q.saveState.run(userId, JSON.stringify(state || {}));

// ---------- Textos ----------
const MENU = {
    support: { label: '🛠️ Soporte', id: 'support' },
    lock: { label: '🔒 Bloquear vehículo', id: 'lock' },
    unlock: { label: '🔓 Desbloquear vehículo', id: 'unlock' },
    door: { label: '🚪 Abrir puertas', id: 'door' },
    reports: { label: '📊 Reportes', id: 'reports' },
    gps: { label: '📡 Actualizar GPS', id: 'gps' },
    share: { label: '📍 Compartir ubicación', id: 'share' },
    human: { label: '🧑‍💼 Hablar con una persona', id: 'human' },
};
// Reportes que el bot arma en PDF o Excel (mismos tipos que los programados).
const REPORTS = {
    trips: { label: '🚗 Viajes', text: 'cada recorrido con origen, destino, distancia y duración' },
    stops: { label: '🅿️ Paradas', text: 'dónde y cuánto tiempo estuvo detenido' },
    summary: { label: '📋 Resumen', text: 'kilómetros, velocidad máxima y horas de motor' },
    events: { label: '🔔 Eventos', text: 'alarmas, excesos de velocidad, encendido y apagado…' },
    geofences: { label: '🗺️ Geocercas', text: 'entradas y salidas de tus geocercas' },
    route: { label: '📍 Posiciones', text: 'cada punto que envió el GPS' },
    fuel: { label: '⛽ Combustible', text: 'consumo y rendimiento' },
};
const PERIODS = {
    today: { label: 'Hoy' },
    yesterday: { label: 'Ayer' },
    thisWeek: { label: 'Esta semana' },
    lastWeek: { label: 'Semana pasada' },
    thisMonth: { label: 'Este mes' },
    lastMonth: { label: 'Mes pasado' },
};
const FORMATS = { pdf: 'PDF', excel: 'Excel' };
const SHARE_HOURS = [
    { id: 1, label: '1 hora' }, { id: 4, label: '4 horas' }, { id: 24, label: '1 día' }, { id: 72, label: '3 días' }, { id: 168, label: '7 días' },
];
const BACK = { id: 'menu', label: '↩️ Menú' };

const reply = (body, options = [], card = null) => ({ body, meta: { options: options.filter(Boolean), card } });
const esc = (text) => String(text || '').trim();
// Nombre de la marca que ve este usuario: la de su gerente (Mi empresa) o la
// principal (Configuración → Servidor → Marca). Sin nombre, «la plataforma».
function platformName(user) {
    try {
        // eslint-disable-next-line global-require
        const branding = require('../branding/service');
        const managerId = user?.id ? membership.managerOf(user.id) : null;
        const name = branding.effective(managerId || null)?.appName;
        if (name && String(name).trim()) return String(name).trim();
    } catch {
        // la marca aún no está disponible
    }
    return 'la plataforma';
}
const firstName = (user) => esc(user?.name || user?.email || 'cliente').split(/\s+/)[0];

function menuOptions(s, devices = null) {
    const opts = settings.OPTIONS.filter((o) => s.options[o]).map((o) => MENU[o]);
    // «Abrir puertas» solo si algún vehículo tiene guardado el comando.
    return opts.filter((o) => o.id !== 'door' || !devices || devices.some((d) => esc(d.attributes?.['web.doorCommand'])));
}

function welcome(s, user, devices) {
    const text = s.welcome.replace(/\{user\}/g, firstName(user)).replace(/\{name\}/g, s.name).replace(/\{platform\}/g, platformName(user));
    return reply(text, menuOptions(s, devices));
}

const menu = (s, devices, intro = '¿Qué más deseas hacer?') => reply(intro, menuOptions(s, devices));

// ---------- Datos del usuario (con su sesión) ----------
async function devicesOf(auth) {
    const list = (await traccar.asUser(auth, '/api/devices')) || [];
    return (Array.isArray(list) ? list : []).filter((d) => !d.disabled).sort((a, b) => String(a.name).localeCompare(String(b.name), 'es'));
}
async function positionOf(auth, deviceId) {
    const list = (await traccar.asUser(auth, `/api/positions?deviceId=${Number(deviceId)}`).catch(() => [])) || [];
    return Array.isArray(list) && list.length ? list[0] : null;
}
let serverCache = { at: 0, value: null };
async function serverInfo() {
    if (Date.now() - serverCache.at > 60_000) serverCache = { at: Date.now(), value: (await traccar.asService('/api/server').catch(() => null)) || {} };
    return serverCache.value;
}
async function commandsBlocked(user) {
    if (user.administrator) return false;
    const server = await serverInfo();
    return Boolean(server.limitCommands || user.limitCommands || server.readonly || user.readonly);
}
const statusEmoji = (d) => (d.status === 'online' ? '🟢' : d.status === 'offline' ? '🔴' : '⚪');
const minutesAgo = (iso) => (iso ? Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000)) : null);
const agoText = (min) => (min === null ? 'nunca' : min < 1 ? 'ahora mismo' : min < 60 ? `hace ${min} min` : min < 1440 ? `hace ${Math.round(min / 60)} h` : `hace ${Math.round(min / 1440)} días`);

function vehicleCard(device, position) {
    const min = minutesAgo(position?.fixTime || device.lastUpdate);
    const speed = position ? Math.round((Number(position.speed) || 0) * 1.852) : null;
    return {
        type: 'vehicle',
        deviceId: device.id,
        name: device.name,
        status: device.status || 'unknown',
        lastSeen: agoText(min),
        ignition: position?.attributes?.ignition ?? null,
        blocked: position?.attributes?.blocked ?? null,
        speedKmh: speed,
        address: position?.address || null,
    };
}

// ---------- Fechas del reporte (zona horaria del servidor) ----------
function tzOffsetMinutes(at, tz) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(at);
    const get = (type) => Number(parts.find((p) => p.type === type)?.value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    return Math.round((asUtc - at.getTime()) / 60_000);
}
const WEEKDAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
function dateParts(at, tz) {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(at);
    const get = (type) => parts.find((p) => p.type === type)?.value;
    return { year: Number(get('year')), month: Number(get('month')), day: Number(get('day')), weekday: WEEKDAYS[get('weekday')] || 1 };
}
// 00:00 de ese día en la zona del servidor (el día y el mes pueden desbordar: 0 = el último del mes anterior).
function startOfDate(year, month, day, tz) {
    const guess = new Date(Date.UTC(year, month - 1, day));
    return new Date(guess.getTime() - tzOffsetMinutes(guess, tz) * 60_000);
}
// Semanas de lunes a domingo; «este mes» desde el día 1.
function periodRange(period, now = new Date()) {
    const tz = serverTimeZone();
    const p = dateParts(now, tz);
    const day = (offset) => startOfDate(p.year, p.month, p.day + offset, tz);
    const monday = 1 - p.weekday;
    switch (period) {
        case 'yesterday': return { from: day(-1), to: day(0) };
        case 'thisWeek': return { from: day(monday), to: now };
        case 'lastWeek': return { from: day(monday - 7), to: day(monday) };
        case 'thisMonth': return { from: startOfDate(p.year, p.month, 1, tz), to: now };
        case 'lastMonth': return { from: startOfDate(p.year, p.month - 1, 1, tz), to: startOfDate(p.year, p.month, 1, tz) };
        default: return { from: day(0), to: now };
    }
}
const ymd = (at) => new Intl.DateTimeFormat('en-CA', { timeZone: serverTimeZone(), year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// Fechas exactas («del 3 al 10 de octubre»): { from, to } o { error }.
function customRange(fromText, toText, now = new Date()) {
    const tz = serverTimeZone();
    let a = DATE_RE.exec(String(fromText || ''));
    let b = DATE_RE.exec(String(toText || fromText || ''));
    if (!a || !b) return { error: 'No entendí las fechas. Elige un período:' };
    if (b[0] < a[0]) [a, b] = [b, a];
    const from = startOfDate(Number(a[1]), Number(a[2]), Number(a[3]), tz);
    let to = startOfDate(Number(b[1]), Number(b[2]), Number(b[3]) + 1, tz);
    if (to > now) to = now;
    if (Number.isNaN(from.getTime()) || from >= to) return { error: 'Esa fecha todavía no llega 😅. Elige un período de hoy hacia atrás:' };
    if (to - from > (reportFiles.MAX_DAYS + 1) * 86_400_000) return { error: `Puedo armar reportes de hasta ${reportFiles.MAX_DAYS} días. Elige un período más corto:` };
    return { from, to };
}

// ---------- Palabras clave (modo sin IA) ----------
const KEYWORDS = [
    ['human', /\b(persona|humano|asesor|agente|alguien|operador|soporte humano|hablar con)\b/i],
    ['unlock', /\b(desbloque|desbloqu|activar motor|encender motor|quitar bloqueo)/i],
    ['lock', /\b(bloque|apagar motor|cortar|corte de motor|inmoviliz)/i],
    ['door', /\b(puerta|puertas|seguro)/i],
    ['gps', /\b(no reporta|no actualiza|desconectad|sin señal|sin senal|actualizar gps|no se mueve|ultima posicion|última posición|gps)\b/i],
    ['share', /\b(compartir|enlace|link|ubicaci)/i],
    ['reports', /\b(reporte|historial|recorrido|kilometr|kilómetr|viajes|paradas|excel|pdf|resumen)/i],
    ['support', /\b(ayuda|soporte|problema|falla|no funciona|como|cómo|duda)\b/i],
    ['menu', /^(hola|buenas|buenos dias|buenos días|buenas tardes|buenas noches|menu|menú|inicio|hi|hello|volver)\b/i],
];
function guessAction(text) {
    const t = esc(text);
    for (const [action, re] of KEYWORDS) if (re.test(t)) return action;
    return null;
}
// «reporte de viajes de la hilux de ayer en excel» → { report, devices, period, format… }
const REPORT_WORDS = [
    ['geofences', /geocerca|geo-?zona/],
    ['fuel', /combustible|gasolina|di[eé]sel|consumo|rendimiento/],
    ['stops', /parad[ao]|detenid|estacionad/],
    ['events', /evento|alarma|alerta|exceso/],
    ['route', /posici[oó]n|posiciones|puntos|coordenada/],
    ['summary', /resumen|kil[oó]metr|\bkm\b|distancia/],
    ['trips', /viaje|recorrido/],
];
const PERIOD_WORDS = [
    ['lastWeek', /semana pasada|[uú]ltima semana|semana anterior/],
    ['thisWeek', /esta semana|semana actual|en la semana/],
    ['lastMonth', /mes pasado|mes anterior|[uú]ltimo mes/],
    ['thisMonth', /este mes|mes actual|en el mes/],
    ['yesterday', /\bayer\b/],
    ['today', /\bhoy\b/],
];
const fold = (text) => String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const words = (text) => fold(text).split(/[^a-z0-9ñ]+/).filter((w) => w.length >= 3);
function deviceInText(text, devices) {
    const said = new Set(words(text));
    let best = null;
    let tie = false;
    devices.forEach((d) => {
        const hits = words(d.name).filter((w) => said.has(w)).length;
        if (!hits) return;
        if (!best || hits > best.hits) { best = { device: d, hits }; tie = false; } else if (hits === best.hits) tie = true;
    });
    return best && !tie ? best.device : null;
}
function parseReport(text, devices = []) {
    const t = fold(text);
    const out = {};
    const type = REPORT_WORDS.find(([, re]) => re.test(t));
    if (type) [out.report] = type;
    const days = /(?:ultimos|ultimas)\s+(\d{1,2})\s+dias/.exec(t);
    if (days) {
        const n = Math.max(1, Math.min(reportFiles.MAX_DAYS, Number(days[1])));
        out.dateFrom = ymd(new Date(Date.now() - (n - 1) * 86_400_000));
        out.dateTo = ymd(new Date());
    } else {
        const period = PERIOD_WORDS.find(([, re]) => re.test(t));
        if (period) [out.period] = period;
    }
    if (/excel|xlsx|hoja de calculo/.test(t)) out.format = 'excel';
    else if (/\bpdf\b/.test(t)) out.format = 'pdf';
    if (/\b(todos|todas|toda la flota|cada vehiculo)\b/.test(t)) out.devices = 'all';
    else {
        const device = deviceInText(text, devices);
        if (device) out.devices = [device.id];
    }
    return out;
}

function matchArticle(s, text) {
    const t = esc(text).toLowerCase();
    let best = null;
    s.articles.forEach((a) => {
        const hits = (a.keywords || []).filter((k) => k && t.includes(k)).length;
        if (hits && (!best || hits > best.hits)) best = { article: a, hits };
    });
    return best?.article || null;
}

// ---------- Pasos ----------
async function askDevice(ctx, flow, extra = {}) {
    const devices = await ctx.devices();
    const usable = flow === 'door' ? devices.filter((d) => esc(d.attributes?.['web.doorCommand'])) : devices;
    if (!usable.length) {
        setState(ctx.user.id, {});
        return [reply(flow === 'door' ? 'Ninguno de tus vehículos tiene guardado el comando para abrir puertas. Pídele al administrador que lo configure en Dispositivo → Controles.' : 'No tienes vehículos asignados. Pídele al administrador que te asigne uno.', [MENU.human, BACK])];
    }
    if (usable.length === 1) return stepWithDevice(ctx, flow, usable[0], extra);
    setState(ctx.user.id, { flow, step: 'device', ...extra });
    const titles = { lock: '¿Qué vehículo quieres bloquear?', unlock: '¿Qué vehículo quieres desbloquear?', door: '¿De qué vehículo abro las puertas?', gps: '¿Qué vehículo quieres actualizar?', share: '¿Qué vehículo quieres compartir?', reports: '¿De qué vehículo es el reporte?' };
    return [reply(titles[flow] || 'Elige el vehículo:', [...usable.slice(0, 24).map((d) => ({ id: `pick:${d.id}`, label: `${statusEmoji(d)} ${d.name}` })), BACK])];
}

async function stepWithDevice(ctx, flow, device, extra = {}) {
    const s = ctx.settings;
    if (flow === 'lock' || flow === 'unlock' || flow === 'door') {
        const position = await positionOf(ctx.auth, device.id);
        setState(ctx.user.id, { flow, step: 'confirm', deviceId: device.id });
        const verb = flow === 'lock' ? 'bloquear el motor de' : flow === 'unlock' ? 'desbloquear el motor de' : 'abrir las puertas de';
        const warn = flow === 'lock' ? '\n\n⚠️ El bloqueo actúa con el vehículo detenido o a baja velocidad.' : '';
        return [reply(`Vas a **${verb} ${device.name}**.${warn}\n\n¿Confirmas?`, [{ id: 'confirm', label: '✅ Sí, enviar' }, { id: 'cancel', label: '❌ Cancelar' }], vehicleCard(device, position))];
    }
    if (flow === 'gps') return gpsCheck(ctx, device);
    if (flow === 'share') {
        setState(ctx.user.id, { flow, step: 'hours', deviceId: device.id });
        return [reply(`¿Por cuánto tiempo compartes **${device.name}**? Quien tenga el enlace lo verá en tiempo real hasta que venza.`, [...SHARE_HOURS.map((h) => ({ id: `share:${h.id}`, label: h.label })), BACK])];
    }
    if (flow === 'reports') return continueReport(ctx, { ...extra, devices: [device.id] });
    setState(ctx.user.id, {});
    return [menu(s, null)];
}

async function execute(ctx, state) {
    const s = ctx.settings;
    const devices = await ctx.devices();
    const device = devices.find((d) => d.id === Number(state.deviceId));
    setState(ctx.user.id, {});
    if (!device) return [reply('Ya no tienes acceso a ese vehículo.', menuOptions(s, devices))];
    if (await commandsBlocked(ctx.user)) {
        return [reply('Tu usuario no tiene permiso para enviar comandos (tiene «Límite de comandos» o es de solo lectura). Pídele al administrador que te lo habilite o habla con una persona.', [MENU.human, BACK])];
    }
    let type = 'engineStop';
    let attributes = {};
    let description = 'Asistente: bloquear motor';
    if (state.flow === 'unlock') { type = 'engineResume'; description = 'Asistente: desbloquear motor'; }
    if (state.flow === 'door') {
        const data = esc(device.attributes?.['web.doorCommand']);
        if (!data) return [reply('Este vehículo no tiene guardado el comando para abrir puertas.', [MENU.human, BACK])];
        type = 'custom';
        attributes = { data };
        description = 'Asistente: abrir puertas';
    }
    try {
        await traccar.asUser(ctx.auth, '/api/commands/send', { method: 'POST', json: { deviceId: device.id, type, attributes, textChannel: false } });
    } catch (error) {
        return [reply(`No se pudo enviar el comando a ${device.name}: ${esc(error.message).slice(0, 160)}.`, [{ id: state.flow, label: '🔁 Intentar de nuevo' }, MENU.human, BACK])];
    }
    await commandLog.record(ctx.user, ctx.auth, { deviceId: device.id, type, description, source: 'assistant', client: 'web' }, {}).catch(() => {});
    const done = {
        lock: `🔒 Listo, envié el **bloqueo** a **${device.name}**. ${device.status === 'online' ? 'El equipo está conectado: se aplica en segundos.' : 'El equipo está desconectado: quedará en espera y se aplicará cuando vuelva a reportar.'} En el mapa verás el sensor «Bloqueo» activo.`,
        unlock: `🔓 Listo, envié el **desbloqueo** a **${device.name}**. ${device.status === 'online' ? 'El motor podrá encender en segundos.' : 'El equipo está desconectado: se aplicará cuando vuelva a reportar.'}`,
        door: `🚪 Listo, envié el comando de **abrir puertas** a **${device.name}**.`,
    };
    return [reply(done[state.flow], [...(state.flow === 'lock' ? [MENU.unlock] : state.flow === 'unlock' ? [MENU.lock] : []), MENU.gps, BACK].filter((o) => o && s.options[o.id] !== false))];
}

async function gpsCheck(ctx, device) {
    const s = ctx.settings;
    const position = await positionOf(ctx.auth, device.id);
    const min = minutesAgo(position?.fixTime || device.lastUpdate);
    setState(ctx.user.id, {});
    if (min !== null && min < s.staleMinutes) {
        return [reply(`✅ **${device.name}** está reportando bien: su última posición fue **${agoText(min)}**${position?.address ? ` en ${position.address}` : ''}. No hace falta hacer nada.`, [MENU.share, MENU.reports, BACK].filter((o) => s.options[o.id]), vehicleCard(device, position))];
    }
    const steps = [];
    let sent = false;
    try {
        await traccar.asUser(ctx.auth, '/api/commands/send', { method: 'POST', json: { deviceId: device.id, type: 'positionSingle', attributes: {}, textChannel: false } });
        steps.push('📶 Le pedí la posición por datos (GPRS).');
        sent = true;
    } catch (error) {
        steps.push(`📶 No pude enviarle la orden por datos (${esc(error.message).slice(0, 80)}).`);
    }
    if (esc(device.phone)) {
        try {
            await traccar.asUser(ctx.auth, '/api/commands/send', { method: 'POST', json: { deviceId: device.id, type: 'positionSingle', attributes: {}, textChannel: true } });
            steps.push(`✉️ También le envié un SMS al ${device.phone}.`);
            sent = true;
        } catch {
            steps.push('✉️ No hay pasarela SMS configurada para enviarle un SMS.');
        }
    }
    if (sent) {
        await commandLog.record(ctx.user, ctx.auth, { deviceId: device.id, type: 'positionSingle', description: 'Asistente: actualizar GPS', source: 'assistant', client: 'web' }, {}).catch(() => {});
        // En 75 segundos se revisa si volvió a reportar y se avisa en el chat.
        ctx.later(75_000, async () => {
            const after = await positionOf(ctx.auth, device.id);
            const m2 = minutesAgo(after?.fixTime);
            if (m2 !== null && m2 < 3) return [reply(`✅ **${device.name}** volvió a reportar (${agoText(m2)}). ¡Listo!`, menuOptions(s))];
            return [reply(`⌛ **${device.name}** todavía no responde. Suele pasar por falta de batería, de cobertura o de saldo en el chip. Revisa el tema «no reporta» en Soporte o habla con una persona.`, [{ id: 'support:no-reporta', label: '🛠️ Ver solución' }, MENU.human, BACK])];
        });
    }
    return [reply(`**${device.name}** lleva **${agoText(min)}** sin reportar (más de ${s.staleMinutes} min).\n\n${steps.join('\n')}\n\n${sent ? 'Espero un minuto y te aviso aquí si volvió a reportar.' : 'Revisa el tema «no reporta» en Soporte o habla con una persona.'}`, [{ id: 'support:no-reporta', label: '🛠️ ¿Por qué no reporta?' }, MENU.human, BACK], vehicleCard(device, position))];
}

async function shareLink(ctx, device, hours) {
    const s = ctx.settings;
    const until = new Date(Date.now() + hours * 3_600_000);
    setState(ctx.user.id, {});
    try {
        // Traccar devuelve el token como texto (aunque diga JSON): se lee crudo.
        const response = await traccar.asUser(ctx.auth, '/api/share/device', { method: 'POST', form: { deviceId: String(device.id), expiration: until.toISOString() }, raw: true });
        if (!response.ok) throw new Error(`Traccar respondió ${response.status}`);
        const token = esc(await response.text()).replace(/^"|"$/g, '');
        if (!token) throw new Error('Traccar no devolvió el enlace');
        return [reply(`📍 Aquí tienes el enlace de **${device.name}**. Vence el **${formatDateTime(until)}**. Cópialo o envíalo por WhatsApp:`, [MENU.share, BACK].filter((o) => s.options[o.id]), { type: 'share', token, until: until.toISOString(), deviceName: device.name })];
    } catch (error) {
        return [reply(`No pude crear el enlace: ${esc(error.message).slice(0, 160)}.`, [MENU.human, BACK])];
    }
}

// ---------- Reportes: el bot arma el PDF o Excel ----------
const reportName = (type) => REPORTS[type].label.replace(/^\S+\s/, '');
const periodButtons = () => Object.entries(PERIODS).map(([id, p]) => ({ id: `period:${id}`, label: p.label }));
const reportTypeButtons = () => Object.entries(REPORTS).map(([id, r]) => ({ id: `report:${id}`, label: r.label }));
// Lo que ya se sabe del pedido (para seguir donde quedó). Con «afterDone», un
// reporte ya entregado sirve de base («ahora en Excel», «y el de ayer»); el
// formato no se hereda: lo nuevo sale en PDF salvo que pida Excel.
const pending = (state, { afterDone = false } = {}) => {
    if (state.flow !== 'reports') return {};
    if (state.step === 'done') return afterDone && state.last ? { ...state.last, format: null } : {};
    return { report: state.report || null, devices: state.devices || null, period: state.period || null, dateFrom: state.dateFrom || null, dateTo: state.dateTo || null, format: state.format || null };
};

async function reportsAllowed(user) {
    const disabled = await access.disabledFor(user).catch(() => ({}));
    return !disabled.reports;
}

// Pide lo que falta (tipo → vehículo → período) y, con todo, arma el archivo.
async function continueReport(ctx, request) {
    const req = { ...request };
    if (!(await reportsAllowed(ctx.user))) {
        setState(ctx.user.id, {});
        return [reply('Tu usuario no tiene habilitado el módulo **Reportes**. Pídele al administrador que te lo active.', [MENU.human, BACK])];
    }
    if (!req.report || !REPORTS[req.report]) {
        setState(ctx.user.id, { flow: 'reports', step: 'type', ...req, report: null });
        return [reply(`¿Qué reporte necesitas? Te lo armo en PDF (o Excel) para descargarlo aquí mismo.\n\n${Object.values(REPORTS).map((r) => `${r.label}: ${r.text}`).join('\n')}`, [...reportTypeButtons(), BACK])];
    }
    const list = await ctx.devices();
    if (!list.length) {
        setState(ctx.user.id, {});
        return [reply('No tienes vehículos asignados. Pídele al administrador que te asigne uno.', [MENU.human, BACK])];
    }
    if (req.devices !== 'all' && !(Array.isArray(req.devices) && req.devices.length)) {
        if (list.length === 1) req.devices = [list[0].id];
        else {
            setState(ctx.user.id, { flow: 'reports', step: 'device', ...req });
            return [reply(`¿De qué vehículo quieres el reporte de **${reportName(req.report)}**?`, [{ id: 'pick:all', label: '🚘 Todos mis vehículos' }, ...list.slice(0, 24).map((d) => ({ id: `pick:${d.id}`, label: `${statusEmoji(d)} ${d.name}` })), BACK])];
        }
    }
    if (!req.period && !req.dateFrom) {
        setState(ctx.user.id, { flow: 'reports', step: 'period', ...req });
        const who = req.devices === 'all' ? 'todos tus vehículos' : list.find((d) => d.id === req.devices[0])?.name || 'tu vehículo';
        return [reply(`Reporte de **${reportName(req.report)}** de **${who}**. ¿De qué período?`, [...periodButtons(), BACK])];
    }
    return generateReport(ctx, req, list);
}

async function generateReport(ctx, req, list) {
    const chosen = req.devices === 'all' ? list : list.filter((d) => req.devices.includes(Number(d.id)));
    if (!chosen.length) {
        setState(ctx.user.id, {});
        return [reply('Ya no tienes acceso a ese vehículo.', [MENU.reports, BACK])];
    }
    const devices = chosen.slice(0, reportFiles.MAX_DEVICES);
    const range = req.dateFrom ? customRange(req.dateFrom, req.dateTo) : periodRange(PERIODS[req.period] ? req.period : 'today');
    if (range.error) {
        setState(ctx.user.id, { flow: 'reports', step: 'period', ...req, dateFrom: null, dateTo: null });
        return [reply(range.error, [...periodButtons(), BACK])];
    }
    const type = req.report;
    const format = req.format === 'excel' ? 'excel' : 'pdf';
    const name = reportName(type);
    const who = devices.length === 1 ? devices[0].name : `${devices.length} vehículos`;
    const when = !req.dateFrom && PERIODS[req.period] ? PERIODS[req.period].label : generator.periodText(range.from, range.to);
    const title = `${name} · ${who} · ${when}`;
    const keep = { report: type, devices: req.devices, period: req.period || null, dateFrom: req.dateFrom || null, dateTo: req.dateTo || null };

    let rows;
    try {
        rows = await reportFiles.fetchRows(type, devices, range.from, range.to);
    } catch (error) {
        setState(ctx.user.id, { flow: 'reports', step: 'done', last: keep, format });
        return [reply(`No pude consultar el reporte (${esc(error.message).slice(0, 120)}). Intenta de nuevo en un momento.`, [{ id: `format:${format}`, label: '🔁 Intentar de nuevo' }, MENU.human, BACK])];
    }
    if (!rows.length) {
        setState(ctx.user.id, { flow: 'reports', step: 'period', ...keep, period: null, dateFrom: null, dateTo: null, format });
        return [reply(`No hay datos de **${name}** de **${who}** en **${when}** (${when === 'Hoy' ? 'todavía no hay registros hoy' : 'no hubo registros'}). ¿Pruebo con otro período?`, [...periodButtons(), { id: 'reports', label: '📊 Otro reporte' }, BACK])];
    }
    let file;
    try {
        file = await reportFiles.create({ user: ctx.user, type, format, title, from: range.from, to: range.to, devices, rows });
    } catch (error) {
        console.error('[ASISTENTE] Reporte:', error.message);
        setState(ctx.user.id, { flow: 'reports', step: 'done', last: keep, format });
        return [reply('No pude armar el archivo 😓. Intenta de nuevo en un momento o descárgalo desde Reportes.', [{ id: `format:${format}`, label: '🔁 Intentar de nuevo' }, MENU.human, BACK])];
    }
    setState(ctx.user.id, { flow: 'reports', step: 'done', last: keep, format });
    const other = format === 'pdf' ? 'excel' : 'pdf';
    const capped = chosen.length > devices.length ? `\n\nIncluí los primeros ${devices.length} vehículos; para más, usa Reportes.` : '';
    const count = `${rows.length} registro${rows.length === 1 ? '' : 's'}`;
    return [reply(
        `✅ Listo, armé tu reporte de **${name}** de **${who}** (${when}): ${count}. Toca el botón para descargarlo en ${FORMATS[format]}.${capped}`,
        [{ id: `format:${other}`, label: other === 'excel' ? '📊 Descargarlo en Excel' : '📄 Descargarlo en PDF' }, { id: 'reports', label: '📊 Otro reporte' }, BACK],
        { type: 'file', format, title, name: file.fileName, size: file.size, rows: file.rows, path: reportFiles.downloadPath(file.token), days: reportFiles.KEEP_DAYS },
    )];
}

function supportList(s, intro = '¿Sobre qué tema necesitas ayuda?') {
    return reply(intro, [...s.articles.slice(0, 12).map((a) => ({ id: `support:${a.id}`, label: a.title })), MENU.human, BACK]);
}
function article(s, a) {
    setStateNoop();
    return reply(`**${a.title}**\n\n${a.body}\n\n¿Te sirvió esta solución?`, [{ id: 'support-ok', label: '👍 Sí, gracias' }, { id: 'human', label: '🧑‍💼 No, hablar con una persona' }, { id: 'support', label: '📚 Otro tema' }]);
}
const setStateNoop = () => {};

// ---------- Hablar con una persona ----------
async function humanTargets(ctx) {
    const dir = await ctx.directory();
    const managerId = membership.managerOf(ctx.user.id);
    const manager = managerId ? dir.get(managerId) : null;
    if (manager && !manager.disabled) return [{ id: manager.id, name: manager.name || manager.email, role: 'manager' }];
    return [...dir.values()].filter((u) => u.administrator && !u.disabled && (u.name || u.email)).map((u) => ({ id: u.id, name: u.name || u.email, role: 'admin' }));
}
async function human(ctx, chosenId = null) {
    const s = ctx.settings;
    const targets = await humanTargets(ctx);
    if (!targets.length) {
        setState(ctx.user.id, {});
        return [reply('Ahora mismo no hay nadie disponible en el chat. Escríbenos por los contactos de tu empresa (Perfil → Contacta a tu empresa).', [BACK])];
    }
    let target = targets.length === 1 ? targets[0] : targets.find((t) => t.id === Number(chosenId));
    if (!target) {
        setState(ctx.user.id, { flow: 'human', step: 'who', lastQuestion: ctx.state.lastQuestion });
        return [reply('¿Con quién quieres hablar?', [...targets.slice(0, 8).map((t) => ({ id: `human:${t.id}`, label: `🧑‍💼 ${t.name}` })), BACK])];
    }
    const question = esc(ctx.state.lastQuestion);
    setState(ctx.user.id, {});
    const note = `🤖 ${s.name}: ${firstName(ctx.user)} pidió hablar con una persona${question ? `. Último mensaje: «${question.slice(0, 300)}»` : ''}.`;
    ctx.handoff(target.id, note);
    return [reply(`Listo, te conecté con **${target.name}** (${target.role === 'manager' ? 'tu gerente' : 'administrador'}). Le avisé que necesitas ayuda; sigue la conversación con él aquí mismo. 👇`, [BACK], { type: 'contact', userId: target.id, name: target.name, role: target.role })];
}

// ---------- Entrada principal ----------
async function handle(ctx, { text, option }) {
    const s = ctx.settings;
    const state = getState(ctx.user.id);
    ctx.state = state;
    const devices = () => ctx.devices();

    // 1) Botones
    if (option) {
        const [kind, value] = String(option).split(':');
        if (kind === 'menu') { setState(ctx.user.id, {}); return [menu(s, await devices(), '¿Qué deseas hacer?')]; }
        if (kind === 'cancel') { setState(ctx.user.id, {}); return [menu(s, await devices(), 'Cancelado, no envié nada. ¿Qué más deseas hacer?')]; }
        if (kind === 'support-ok') { setState(ctx.user.id, {}); return [menu(s, await devices(), '¡Qué bueno! 😊 ¿Algo más?')]; }
        if (kind === 'support') {
            if (!value) { setState(ctx.user.id, { flow: 'support' }); return [supportList(s)]; }
            const a = s.articles.find((x) => x.id === value);
            return [a ? article(s, a) : supportList(s, 'Ese tema ya no existe. Elige otro:')];
        }
        if (kind === 'human') return human(ctx, value);
        if (['lock', 'unlock', 'door', 'gps', 'share'].includes(kind) && !value) {
            if (!s.options[kind]) return [menu(s, await devices(), 'Esa opción no está disponible.')];
            return askDevice(ctx, kind);
        }
        if (kind === 'reports') {
            if (!s.options.reports) return [menu(s, await devices(), 'Esa opción no está disponible.')];
            return continueReport(ctx, {});
        }
        if (kind === 'report' && REPORTS[value]) return continueReport(ctx, { ...pending(state), report: value });
        if (kind === 'pick' && state.flow === 'reports') {
            if (value === 'all') return continueReport(ctx, { ...pending(state), devices: 'all' });
            const device = (await devices()).find((d) => d.id === Number(value));
            if (!device) return [menu(s, await devices(), 'Ese vehículo ya no está en tu lista.')];
            return continueReport(ctx, { ...pending(state), devices: [device.id] });
        }
        if (kind === 'format' && FORMATS[value] && state.last) return generateReport(ctx, { ...state.last, format: value }, await devices());
        if (kind === 'pick' && state.flow) {
            const device = (await devices()).find((d) => d.id === Number(value));
            if (!device) return [menu(s, await devices(), 'Ese vehículo ya no está en tu lista.')];
            return stepWithDevice(ctx, state.flow, device, { report: state.report });
        }
        if (kind === 'confirm' && state.step === 'confirm') return execute(ctx, state);
        if (kind === 'period' && state.flow === 'reports' && PERIODS[value]) return continueReport(ctx, { ...pending(state), period: value, dateFrom: null, dateTo: null });
        if (kind === 'share' && state.flow === 'share') {
            const device = (await devices()).find((d) => d.id === Number(state.deviceId));
            const hours = SHARE_HOURS.find((h) => h.id === Number(value));
            return device && hours ? shareLink(ctx, device, hours.id) : [menu(s, await devices())];
        }
        setState(ctx.user.id, {});
        return [menu(s, await devices(), 'Ese botón ya no está vigente. ¿Qué deseas hacer?')];
    }

    // 2) Texto escrito
    const clean = esc(text);
    const lastQuestion = clean;
    const withQuestion = (st) => ({ ...st, lastQuestion });

    // Con la IA encendida: entiende la intención y los datos.
    const list = await devices();
    const understood = await ai.interpret({ text: clean, history: ctx.history, platform: platformName(ctx.user), botName: s.name, user: ctx.user, devices: list, articles: s.articles, today: ymd(new Date()) });
    if (understood) {
        const device = understood.deviceId ? list.find((d) => d.id === understood.deviceId) : null;
        const say = understood.reply ? [reply(understood.reply)] : [];
        switch (understood.action) {
            case 'chat': return [reply(understood.reply || '¿En qué te ayudo?', menuOptions(s, list))];
            case 'support': return [reply(understood.reply || '', [{ id: 'support-ok', label: '👍 Me sirvió' }, { id: 'support', label: '📚 Ver todos los temas' }, { id: 'human', label: '🧑‍💼 Hablar con una persona' }])];
            case 'human': setState(ctx.user.id, withQuestion({})); ctx.state = withQuestion(state); return human(ctx);
            case 'menu': return [welcome(s, ctx.user, list)];
            case 'reports': {
                if (!s.options.reports) break;
                // Sigue donde quedó (p. ej. ya eligió el tipo y ahora dice «de ayer»).
                const before = pending(state, { afterDone: true });
                const request = {
                    ...before,
                    report: understood.report || before.report,
                    devices: understood.allDevices ? 'all' : device ? [device.id] : before.devices,
                    period: understood.period || (understood.dateFrom ? null : before.period),
                    dateFrom: understood.dateFrom || (understood.period ? null : before.dateFrom),
                    dateTo: understood.dateTo || (understood.period ? null : before.dateTo),
                    format: understood.format || before.format,
                };
                return [...say, ...(await continueReport(ctx, request))];
            }
            default:
                if (['lock', 'unlock', 'door', 'gps', 'share'].includes(understood.action) && s.options[understood.action]) {
                    return [...say, ...(device ? await stepWithDevice(ctx, understood.action, device) : await askDevice(ctx, understood.action))];
                }
        }
    }

    // Sin IA: palabras clave.
    // «reporte / informe» manda: «reporte de alarmas de la puerta» no es abrir puertas.
    const asked = parseReport(clean, list);
    let action = /\b(reportes?|informes?)\b/i.test(clean) ? 'reports' : guessAction(clean);
    // Sin «reporte»: «alarmas de ayer» sí es un reporte; «no me llegan las alertas» no (es soporte).
    if (!action && asked.report && (asked.period || asked.dateFrom || asked.format)) action = 'reports';
    if (action === 'menu') return [welcome(s, ctx.user, list)];
    if (action === 'human') { ctx.state = withQuestion(state); return human(ctx); }
    if (action === 'support') {
        const a = matchArticle(s, clean);
        setState(ctx.user.id, withQuestion({ flow: 'support' }));
        return [a ? article(s, a) : supportList(s)];
    }
    if (action === 'reports' && s.options.reports) return continueReport(ctx, { ...pending(state), ...asked });
    // Mientras pide un reporte, «de ayer» o «la hilux» completan lo que faltaba.
    if (!action && state.flow === 'reports' && state.step !== 'done' && (asked.period || asked.dateFrom || asked.devices || asked.format)) {
        return continueReport(ctx, { ...pending(state), ...asked });
    }
    if (action && s.options[action]) { setState(ctx.user.id, withQuestion({})); return askDevice(ctx, action); }
    // ¿Coincide con un tema de soporte aunque no diga «ayuda»?
    const a = matchArticle(s, clean);
    if (a) { setState(ctx.user.id, withQuestion({ flow: 'support' })); return [article(s, a)]; }
    setState(ctx.user.id, withQuestion({}));
    return [reply('No te entendí del todo 😅. Elige una opción o escríbeme con otras palabras:', menuOptions(s, list))];
}

// Cuánto «escribe» el bot antes de responder (para la animación del chat).
const typingMs = (replies) => Math.min(2400, 450 + replies.reduce((n, r) => n + String(r.body || '').length, 0) * 9);

module.exports = { BOT_ID, handle, welcome, typingMs, menuOptions, periodRange, customRange, parseReport, guessAction, matchArticle, getState, setState, REPORTS, PERIODS, FORMATS, MENU };
