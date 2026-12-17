const config = require('../../config/env');
const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');
const media = require('./media');
const gateway = require('./gateway');
const profiles = require('./profiles');
const transport = require('./transport');
const cmd = require('./commands');
const recorder = require('./recorder');
const wake = require('./wake');
const tenants = require('../tenants/service');
const { isManager } = require('../../utils/roles');

// ===================================================================
// VIDEO: en vivo (con audio), grabaciones de la memoria SD y perfiles.
// Todo pasa por la sesión de Traccar del usuario: solo ve las cámaras
// de los vehículos que tiene asignados.
// ===================================================================

const v = config.video;
const PLAY_ACTIONS = ['start', 'pause', 'stop', 'forward', 'rewind', 'seek'];
const SPEEDS = [1, 2, 4, 8, 16];
const MAX_PLAYBACK_MS = 24 * 3600 * 1000;
// Tiempo total para despertar una cámara por SMS y que pida el video.
const WAKE_TOTAL_MS = 150000;

function ensureReady() {
    if (!v.enabled) throw new HttpError(503, 'El video está desactivado en el servidor (VIDEO_ENABLED=false).');
    if (!v.publicHost) throw new HttpError(503, 'Falta VIDEO_PUBLIC_HOST en el .env de la API (IP o dominio público al que se conecta la cámara).');
    if (!media.ffmpegAvailable()) throw new HttpError(503, 'Falta instalar ffmpeg en el servidor (sudo apt install ffmpeg).');
}

async function deviceFor(req, id) {
    const device = await traccar.getDeviceForUser(req.traccarAuth, toId(id, 'Vehículo'));
    if (!device) throw new HttpError(404, 'Vehículo no encontrado');
    return device;
}

// Zona horaria con la que la cámara nombra sus grabaciones: la del
// dispositivo o su perfil; si no, la de su reloj (visto en sus posiciones
// por la pasarela); si no, la del servidor.
function tzOf(device) {
    const chosen = profiles.resolve(device).timezone;
    if (chosen) return profiles.tzOffsetMinutes(new Date(), chosen);
    const clock = gateway.sessionFor(device.uniqueId)?.clockOffset;
    if (Number.isFinite(clock)) return clock;
    return profiles.tzOffsetMinutes(new Date(), config.timeZone);
}

function channelOf(value, profile) {
    const channel = Number(value);
    if (!Number.isInteger(channel) || channel < 1 || channel > profile.channels) {
        throw new HttpError(400, `Canal inválido (esta cámara tiene ${profile.channels})`);
    }
    return channel;
}

// ?v= cambia cuando se salta a otra hora: el reproductor carga el video nuevo.
const playlistUrl = (session, token) => `video/hls/${session.id}/${token}/index.m3u8?v=${session.version || 0}`;

function viewFor(session, user) {
    const token = media.grantViewer(session, user.id);
    return { ...media.publicView(session), token, playlist: playlistUrl(session, token) };
}

// ---------- Información ----------
function publicConfig() {
    return {
        enabled: v.enabled,
        ready: v.enabled && Boolean(v.publicHost) && media.ffmpegAvailable(),
        publicHost: Boolean(v.publicHost),
        ffmpeg: v.enabled ? media.ffmpegAvailable() : false,
        gateway: v.gatewayEnabled,
        mediaPort: v.mediaPort,
        gatewayPort: v.gatewayPort,
    };
}

async function deviceInfo(req, id) {
    const device = await deviceFor(req, id);
    const profile = profiles.resolve(device);
    const connected = Boolean(gateway.sessionFor(device.uniqueId));
    const via = profile.mode === 'gateway' || (profile.mode === 'auto' && connected) ? 'gateway' : 'traccar';
    const warnings = [];
    if (profile.mode === 'gateway' && !connected) {
        warnings.push('La cámara no está conectada a la pasarela de video (servidor 2). Las funciones de video no responderán hasta que se conecte.');
    }
    if (via === 'traccar' && transport.traccarBlocks(device.model)) {
        warnings.push(`El campo «Modelo» en Traccar es «${device.model}»: así Traccar no envía los comandos de video. Cámbialo a «Jimi IoT ${device.model}» (en Dispositivo → Modelo, o con «Corregir modelos Jimi» en Configuración → Video y cámaras).`);
    }
    const active = media.listSessions()
        .filter((s) => s.deviceId === device.id && s.status !== 'ended' && s.kind === 'live')
        .map((s) => s.channel);
    const session = gateway.sessionFor(device.uniqueId);
    return {
        // Despertar por SMS: si está activo, si tiene teléfono y qué dijo la cámara.
        wake: {
            enabled: profile.wake.enabled,
            minutes: profile.wake.minutes,
            phone: Boolean(String(device.phone || '').replace(/\D/g, '').length >= 7),
            smsConfigured: wake.configured(),
            gprs: Boolean(wake.gprsSession(device, profile)),
            sleep: gateway.sleepInfo(session),
            last: wake.lastWake(device.id),
        },
        deviceId: device.id,
        model: profile.model,
        profile: profile.profileLabel,
        mode: profile.mode,
        via,
        channels: profile.channels,
        channelNames: profile.channelNames,
        stream: profile.stream,
        gatewayConnected: connected,
        // Lista exacta de grabaciones: solo si la cámara habla con la pasarela.
        fileList: via === 'gateway',
        capabilities: gateway.sessionFor(device.uniqueId)?.attributes || null,
        // Hora de la cámara: la detectada en sus posiciones (pasarela), la elegida y la que se usa.
        clock: { detected: session?.clockOffset ?? null, chosen: profile.timezone || '', used: tzOf(device) },
        // Memoria SD y canales sin señal, según lo que avisa la cámara en su posición.
        health: session?.health ? { storageFault: session.health.storageFault, backupFault: session.health.backupFault, lostChannels: session.health.lostChannels, at: new Date(session.health.at).toISOString() } : null,
        activeChannels: active,
        cloud: {
            enabled: profile.cloud.enabled,
            days: profile.cloud.days,
            when: profile.cloud.when,
            channels: profile.cloud.channels,
            recordingNow: profile.cloud.channels.filter((c) => recorder.isRecording(device.id, c)),
        },
        warnings,
    };
}

// ---------- En vivo ----------
async function startLive(req, id, body = {}) {
    ensureReady();
    const device = await deviceFor(req, id);
    const profile = profiles.resolve(device);
    const channel = channelOf(body.channel, profile);
    const stream = ['main', 'sub'].includes(body.stream) ? body.stream : profile.stream;

    // Si alguien ya está mirando ese canal, se comparte el mismo video.
    const existing = media.findActive(device.id, channel, 'live');
    // Se está grabando en la nube: se ve ese mismo video (no se corta la grabación).
    if (existing && (existing.meta.stream === stream || existing.recording)) return viewFor(existing, req.user);
    if (existing) media.endSession(existing.id, 'replaced');

    const session = media.createSession({ deviceId: device.id, uniqueId: device.uniqueId, channel, kind: 'live', meta: { stream } });
    const request = () => transport.send(device, profile, cmd.MSG.LIVE_REQUEST, cmd.liveRequest({ host: v.publicHost, port: v.mediaPort, channel, type: 'av', stream }));
    try {
        const sent = await request();
        session.meta.via = sent.via;
    } catch (error) {
        if (!wake.applies(device, profile, error)) {
            media.endSession(session.id, 'failed');
            throw error;
        }
        // La cámara no escucha: se la despierta por SMS y se vuelve a pedir
        // en segundo plano. El navegador ve el estado «waking» en su latido.
        wakeAndRetry(session, device, profile, request).catch(() => {});
    }
    session.onEnd = () =>
        transport.send(device, profile, cmd.MSG.LIVE_CONTROL, cmd.liveControl({ channel, action: 'close', closeType: 0 }), { timeoutMs: 5000 }).catch(() => {});
    return viewFor(session, req.user);
}

// Despertar y volver a pedir el video: primero «WAKEUPxx» por internet
// (gratis); si no despierta, el SMS → esperar a que se conecte → pedir otra vez.
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function wakeAndRetry(session, device, profile, request) {
    session.status = 'waking';
    const gprsMs = wake.timing.gprsAckMs + wake.timing.gprsWaitMs + v.connectTimeoutMs;
    session.wakeDeadline = Date.now() + gprsMs + WAKE_TOTAL_MS + v.connectTimeoutMs;
    const done = (sent) => {
        session.meta.via = sent.via;
        session.meta.woken = true;
        session.status = 'waiting';
        session.note = null;
        session.wakeDeadline = Date.now() + v.connectTimeoutMs;
    };
    try {
        const gprs = await wake.sendWakeGprs(device, profile, profile.wake.minutes);
        if (session.status === 'ended') return;
        if (gprs) {
            session.note = `Se le mandó «${gprs.text}» por internet. Esperando a que la cámara despierte…`;
            session.meta.wake = { text: gprs.text, via: gprs.via, at: new Date(gprs.at).toISOString() };
            await sleepMs(wake.timing.gprsWaitMs);
            if (session.status === 'ended') return;
            try {
                const sent = await request();
                if (session.status === 'ended') return;
                done(sent);
                return;
            } catch (error) {
                if (!wake.unreachable(error)) throw error;
            }
            if (!wake.smsReady(device)) {
                throw new HttpError(504, 'no despertó con el mensaje por internet y para el SMS falta el Teléfono del dispositivo o la Pasarela SMS');
            }
        }
        const sms = await wake.sendWake(device, profile.wake.minutes);
        session.note = `SMS «${sms.text}» enviado al ${sms.to}. Esperando a que la cámara despierte…`;
        session.meta.wake = { to: sms.to, text: sms.text, via: sms.via, at: new Date(sms.at).toISOString() };
        await wake.waitReachable(device, profile, WAKE_TOTAL_MS);
        if (session.status === 'ended') return;
        session.note = 'La cámara ya está conectada. Pidiendo el video…';
        const sent = await request();
        if (session.status === 'ended') return;
        done(sent);
    } catch (error) {
        if (session.status === 'ended') return;
        console.warn(`[VIDEO] Despertar: falló para ${device.name || device.id}: ${error.message}`);
        session.status = 'error';
        session.error = `No se pudo despertar la cámara: ${error.message}`;
        media.endSession(session.id, 'wake-failed');
    }
}

// Botón «Despertar ahora»: primero por internet (y se comprueba si
// despertó); si no, por SMS. No pide video.
async function wakeDevice(req, id) {
    const device = await deviceFor(req, id);
    const profile = profiles.resolve(device);
    const minutes = profile.wake.minutes;
    const gprs = await wake.sendWakeGprs(device, profile, minutes);
    if (gprs) {
        await sleepMs(wake.timing.gprsWaitMs);
        if (await wake.isAwake(device, profile)) {
            return { sent: true, awake: true, via: 'gprs', text: gprs.text, minutes };
        }
    }
    if (!wake.smsReady(device)) {
        if (gprs) return { sent: true, awake: false, via: 'gprs', text: gprs.text, minutes };
        throw new HttpError(409, 'La cámara no está conectada a la pasarela para despertarla por internet, y para el SMS falta el Teléfono del dispositivo o la Pasarela SMS (Servidor → Pasarela SMS).');
    }
    const sms = await wake.sendWake(device, minutes);
    return { sent: true, awake: null, triedGprs: Boolean(gprs), repeated: Boolean(sms.repeated), to: sms.to, text: sms.text, via: sms.via, minutes };
}

// Activa en la cámara el «despertar manual» (parámetro 0x007C, bit 2) sin
// tocar sus otros modos. Solo por la pasarela (necesita la respuesta 0x0104).
async function enableWakeMode(req, id) {
    const device = await deviceFor(req, id);
    const profile = profiles.resolve(device);
    let current = null;
    let assumed = false;
    try {
        const answer = await transport.request(device, profile, cmd.MSG.QUERY_PARAMS, cmd.queryParams([cmd.WAKE_PARAM]), cmd.MSG.PARAMS_RESPONSE, 15000);
        current = answer.params.find((p) => p.id === cmd.WAKE_PARAM)?.value || null;
    } catch (error) {
        // Algunas cámaras no contestan la consulta: se fija solo el manual.
        if (Number(error.status) !== 504) throw error;
        assumed = true;
    }
    const before = cmd.parseWakeMode(current);
    if (before.manual && !assumed) return { changed: false, assumed, before, after: before };
    const value = cmd.wakeModeWithManual(current);
    await transport.send(device, profile, cmd.MSG.SET_PARAMS, cmd.setParams([{ id: cmd.WAKE_PARAM, value }]));
    return { changed: true, assumed, before, after: cmd.parseWakeMode(value) };
}

// ---------- Comando de texto (como SMS, pero por GPRS) ----------
// Traccar espera hexadecimal en el comando «custom» de JT808; aquí el texto
// se envuelve en un mensaje 0x8300, que la cámara ejecuta como si fuera SMS.
const TEXT_REPLY_MS = 8000;
async function sendText(req, id, body = {}) {
    const user = req.user || {};
    if (!user.administrator && (user.readonly || user.limitCommands)) {
        throw new HttpError(403, 'Tu usuario no tiene permiso para enviar comandos');
    }
    const text = String(body.text || '').trim();
    if (!text) throw new HttpError(400, 'Escribe el comando');
    if (text.length > 400) throw new HttpError(400, 'El comando es muy largo (máximo 400 caracteres)');
    if (/[^\x20-\x7e]/.test(text)) throw new HttpError(400, 'Usa solo letras sin tildes, números y signos (como en un SMS de configuración)');
    const device = await deviceFor(req, id);
    const profile = profiles.resolve(device);
    const session = gateway.sessionFor(device.uniqueId);
    const viaGateway = Boolean(session) && profile.mode !== 'traccar';
    const version = viaGateway
        ? session.version
        : profile.version === 'auto' ? (String(device.uniqueId).length > 15 ? 2019 : 2013) : Number(profile.version);
    // La respuesta de texto (si la cámara la manda) llega por la pasarela.
    let reply = null;
    let onText = null;
    const replied = viaGateway
        ? new Promise((resolve) => {
            const wanted = session.ids.map(String);
            onText = ({ ids, text: answer }) => {
                if (!ids.some((x) => wanted.includes(String(x)))) return;
                reply = answer;
                resolve();
            };
            gateway.events.on('text', onText);
        })
        : null;
    let timer = null;
    try {
        if (!viaGateway && transport.traccarBlocks(device.model)) {
            // Con estos modelos Traccar mismo envía el texto como 0x8300.
            await traccar.sendCommand({ deviceId: device.id, type: 'custom', attributes: { data: text } }).catch((error) => {
                throw new HttpError(502, `Traccar no pudo enviar el comando a la cámara: ${String(error.message || '').slice(0, 160)}`);
            });
            return { via: 'traccar', reply: null };
        }
        const sent = await transport.send(device, { ...profile, mode: viaGateway ? 'gateway' : 'traccar' }, cmd.MSG.TEXT_MESSAGE, cmd.textMessage(text, version === 2019));
        if (replied) {
            const waitMs = Math.min(Math.max(Number(body.waitMs ?? TEXT_REPLY_MS) || 0, 0), 15000);
            await Promise.race([replied, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
        }
        return { via: sent.via, reply };
    } finally {
        clearTimeout(timer);
        if (onText) gateway.events.off('text', onText);
    }
}

// Comandos de configuración del perfil, uno tras otro (Dispositivo →
// Cámaras de video → «Enviar configuración del perfil»).
async function sendSetup(req, id) {
    const device = await deviceFor(req, id);
    const { setup, profileLabel } = profiles.resolve(device);
    if (!setup.length) throw new HttpError(400, `El perfil «${profileLabel}» no tiene comandos de configuración (Configuración → Video y cámaras).`);
    const results = [];
    for (const text of setup) {
        try {
            // eslint-disable-next-line no-await-in-loop
            // 2,5 s por respuesta: el perfil puede traer una docena de comandos.
            const sent = await sendText(req, id, { text, waitMs: 2500 });
            results.push({ text, ok: true, via: sent.via, reply: sent.reply });
        } catch (error) {
            results.push({ text, ok: false, error: error.message });
            if (error.status === 403) break;
        }
    }
    return { profile: profileLabel, results };
}

// ---------- Grabaciones ----------
function parseDate(value, name) {
    const date = new Date(value);
    if (!value || Number.isNaN(date.getTime())) throw new HttpError(400, `${name} inválida`);
    return date;
}

// Parte [from, to] en la medianoche del reloj de la cámara (tz = minutos con UTC).
const DAY_MS = 86_400_000;
function splitAtCameraMidnight(from, to, tz) {
    const parts = [];
    let start = from.getTime();
    const end = to.getTime();
    while (start < end) {
        const local = start + tz * 60_000;
        const midnight = (Math.floor(local / DAY_MS) + 1) * DAY_MS - tz * 60_000; // en UTC
        const partEnd = Math.min(end, midnight - 1000);
        parts.push([new Date(start), new Date(partEnd)]);
        start = midnight;
    }
    return parts.length ? parts : [[from, to]];
}
const cameraClock = (date, tz) => new Date(date.getTime() + tz * 60_000).toISOString().slice(0, 16).replace('T', ' ');

// La lista de la SD se guarda 60 s: volver a abrir el mismo día es instantáneo.
const fileCache = new Map();
const STORAGE_FAULT = 'La cámara avisa una falla en su memoria SD (o no tiene tarjeta): no está guardando grabaciones. Revisa la tarjeta SD en la cámara (que esté bien puesta, formateada desde el menú de la cámara, o cámbiala).';

async function listFiles(req, id, query = {}) {
    const device = await deviceFor(req, id);
    const cacheKey = `${device.id}|${query.channel || 0}|${query.from}|${query.to}`;
    const hit = fileCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 60000) return hit.value;
    const value = await listFilesFresh(device, query);
    fileCache.set(cacheKey, { at: Date.now(), value });
    if (fileCache.size > 300) fileCache.delete(fileCache.keys().next().value);
    return value;
}

async function listFilesFresh(device, query) {
    const profile = profiles.resolve(device);
    const from = parseDate(query.from, 'Fecha de inicio');
    const to = parseDate(query.to, 'Fecha de fin');
    if (to <= from || to - from > 7 * MAX_PLAYBACK_MS) throw new HttpError(400, 'El rango debe ser de hasta 7 días');
    const channel = query.channel ? channelOf(query.channel, profile) : 0;
    const tz = tzOf(device);
    const route = transport.routeFor(device, profile);
    if (route.session) route.session.tz = tz;
    // Muchas cámaras no buscan en un rango que pasa la medianoche (de SU reloj):
    // se pregunta día por día y se juntan las listas.
    const ask = async (media) => {
        const files = [];
        for (const [start, end] of splitAtCameraMidnight(from, to, tz)) {
            // eslint-disable-next-line no-await-in-loop
            const part = await transport.request(device, profile, cmd.MSG.QUERY_FILES, cmd.queryFiles({ channel, from: start, to: end, tz, media }), cmd.MSG.FILE_LIST, 25000);
            files.push(...part.files);
        }
        const seen = new Set();
        return { files: files.filter((f) => { const k = `${f.channel}|${f.start?.getTime()}|${f.end?.getTime()}`; if (seen.has(k)) return false; seen.add(k); return true; }) };
    };
    let list = await ask(0);
    // Hay cámaras que guardan «solo video» y con «audio y video» no dan nada.
    if (!list.files.length) list = await ask(3);
    console.log(`[VIDEO] Lista de la SD de ${device.uniqueId} (canal ${channel || 'todos'}, hora de la cámara UTC${tz >= 0 ? '+' : ''}${tz / 60}): ${list.files.length} grabaciones`);
    return {
        storageFault: Boolean(route.session?.health?.storageFault),
        files: list.files
            .filter((f) => f.start && f.end)
            .map((f) => ({ ...f, start: f.start.toISOString(), end: f.end.toISOString() }))
            .sort((a, b) => a.start.localeCompare(b.start)),
    };
}

async function startPlayback(req, id, body = {}) {
    ensureReady();
    const device = await deviceFor(req, id);
    const profile = profiles.resolve(device);
    const channel = channelOf(body.channel, profile);
    const from = parseDate(body.from, 'Hora de inicio');
    const to = parseDate(body.to, 'Hora de fin');
    if (to <= from || to - from > MAX_PLAYBACK_MS) throw new HttpError(400, 'Elige un rango de hasta 24 horas');
    if (from > new Date()) throw new HttpError(400, 'La hora de inicio está en el futuro');
    const tz = tzOf(device);
    // Pasar la medianoche de la cámara hace que muchas no respondan: se pide
    // hasta su medianoche (para seguir, se toca la línea después de esa hora).
    const [[, dayEnd]] = splitAtCameraMidnight(from, to, tz);
    const until = dayEnd < to ? dayEnd : to;

    // La cámara reproduce una grabación por canal: se cierra la anterior.
    media.listSessions()
        .filter((s) => s.deviceId === device.id && s.channel === channel && s.kind === 'playback' && s.status !== 'ended')
        .forEach((s) => media.endSession(s.id, 'replaced'));

    const session = media.createSession({
        deviceId: device.id,
        uniqueId: device.uniqueId,
        channel,
        kind: 'playback',
        meta: { from: from.toISOString(), to: until.toISOString(), speed: 1, tz, owner: req.user.id },
    });
    try {
        // Calidad: 'any' (la que tenga la cámara) o 'sub' (ligera, carga más rápido si la grabó).
        const stream = ['sub', 'main'].includes(body.stream) ? body.stream : 'any';
        session.meta.stream = stream;
        console.log(`[VIDEO] Reproducir SD de ${device.uniqueId} canal ${channel}: ${cameraClock(from, tz)} → ${cameraClock(until, tz)} (hora de la cámara UTC${tz >= 0 ? '+' : ''}${tz / 60})`);
        const sent = await transport.send(device, profile, cmd.MSG.PLAYBACK_REQUEST, cmd.playbackRequest({ host: v.publicHost, port: v.mediaPort, channel, from, to: until, tz, stream }));
        session.meta.via = sent.via;
        // Contestó con la lista de lo que va a mandar (0x1205): si está vacía, no hay nada que esperar.
        const files = sent.response?.files;
        if (Array.isArray(files)) {
            console.log(`[VIDEO] Reproducir SD de ${device.uniqueId}: la cámara contestó con ${files.length} grabaciones para ese período`);
            if (!files.length) {
                if (gateway.sessionFor(device.uniqueId)?.health?.storageFault) throw new HttpError(404, STORAGE_FAULT);
                throw new HttpError(404, 'La cámara dice que no tiene grabaciones de este canal en ese período (memoria SD). Revisa que tenga la tarjeta SD puesta y grabando, o elige otro período.');
            }
        }
    } catch (error) {
        // Hay cámaras que no contestan el pedido pero igual mandan la grabación.
        const arrived = Number(error.status) === 504 && (session.socket || session.status === 'streaming');
        if (arrived) {
            session.meta.via = 'gateway';
            console.log(`[VIDEO] Reproducir SD de ${device.uniqueId}: la cámara no contestó el pedido, pero ya está mandando la grabación`);
            return finishPlayback(session);
        }
        media.endSession(session.id, 'failed');
        if (Number(error.status) === 504 && !error.reason) {
            throw new HttpError(504, 'La cámara no contestó el pedido de la grabación. Revisa en Dispositivo → Cámaras de video que la «Hora de la cámara» sea la misma que se ve impresa en el video en vivo, y que haya grabaciones en ese período.');
        }
        throw error;
    }
    return finishPlayback(session);

    function finishPlayback(started) {
        started.onEnd = () =>
            transport.send(device, profile, cmd.MSG.PLAYBACK_CONTROL, cmd.playbackControl({ channel, action: 'stop' }), { timeoutMs: 5000 }).catch(() => {});
        return viewFor(started, req.user);
    }
}

// ---------- Sesiones (latido, control, cerrar) ----------
async function sessionFor(req, sid) {
    const session = media.getSession(sid);
    if (!session) throw new HttpError(404, 'El video ya terminó');
    const known = [...session.viewers.values()].some((info) => info.userId === req.user.id);
    if (!known && !(await traccar.getDeviceForUser(req.traccarAuth, session.deviceId))) throw new HttpError(404, 'El video ya terminó');
    return session;
}

async function keepalive(req, sid) {
    const session = await sessionFor(req, sid);
    if (session.status === 'ended') return { ...media.publicView(session), token: null, playlist: null };
    return viewFor(session, req.user);
}

async function control(req, sid, body = {}) {
    const session = await sessionFor(req, sid);
    if (session.kind !== 'playback' || session.status === 'ended') throw new HttpError(400, 'Solo se controla una grabación en reproducción');
    const action = PLAY_ACTIONS.includes(body.action) ? body.action : null;
    if (!action) throw new HttpError(400, 'Acción inválida');
    if (action === 'stop') {
        media.endSession(session.id, 'stopped');
        return media.publicView(session);
    }
    const device = await traccar.getDevice(session.deviceId);
    if (!device) throw new HttpError(404, 'Vehículo no encontrado');
    const profile = profiles.resolve(device);
    const speed = SPEEDS.includes(Number(body.speed)) ? Number(body.speed) : 1;
    let at = null;
    if (action === 'seek') {
        at = parseDate(body.at, 'Hora');
        if (at < new Date(session.meta.from) || at > new Date(session.meta.to)) throw new HttpError(400, 'Esa hora está fuera de la grabación');
    }
    await transport.send(device, profile, cmd.MSG.PLAYBACK_CONTROL, cmd.playbackControl({ channel: session.channel, action, speed, at, tz: session.meta.tz }));
    if (action === 'forward' || action === 'rewind') session.meta.speed = speed;
    if (action === 'start') session.meta.speed = 1;
    session.meta.paused = action === 'pause';
    if (action === 'seek') {
        // Misma conexión con la cámara; solo empieza un video nuevo desde esa hora.
        media.restartOutput(session);
        session.meta.position = at.toISOString();
        session.meta.speed = 1;
        session.meta.paused = false;
        return viewFor(session, req.user);
    }
    return media.publicView(session);
}

async function leave(req, sid) {
    const session = await sessionFor(req, sid);
    session.viewers.forEach((info, token) => {
        if (info.userId === req.user.id) session.viewers.delete(token);
    });
    // Un video en vivo compartido sigue mientras alguien más lo mire.
    if (session.kind === 'playback' || (session.viewers.size === 0 && !session.recording)) media.endSession(session.id, 'closed');
    return { ok: true };
}

// Archivo HLS (lo pide el reproductor; el token reemplaza a la cookie).
function hls(sid, token, file) {
    const session = media.getSession(sid);
    if (!session || !media.checkViewer(session, token)) throw new HttpError(404, 'No encontrado');
    const path = media.hlsFile(session, file);
    if (!path) throw new HttpError(404, 'Todavía no hay video');
    session.lastSeen = Date.now();
    return path;
}

// ---------- Administración ----------
async function status(req) {
    const all = {
        config: publicConfig(),
        sessions: media.listSessions().filter((s) => s.status !== 'ended').map((s) => ({ ...media.publicView(s), viewers: s.viewers.size })),
        gateway: gateway.status(),
        cloud: recorder.status(),
    };
    if (!req || req.user?.administrator) return all;
    // Gerente: solo sus cámaras; sin datos del servidor (disco, puertos).
    const devices = await traccar.asUser(req.traccarAuth, '/api/devices?excludeAttributes=true').catch(() => []);
    const ids = new Set(devices.map((d) => d.id));
    const uniqueIds = new Set(devices.map((d) => String(d.uniqueId).replace(/^0+/, '')));
    const mine = (cloudDevices) => (cloudDevices || []).filter((d) => ids.has(d.deviceId));
    const ownCloud = mine(all.cloud.devices);
    return {
        config: { ready: all.config.ready, enabled: all.config.enabled },
        limited: true,
        sessions: all.sessions.filter((s) => ids.has(s.deviceId)),
        gateway: all.gateway.filter((g) => g.ids.some((id) => uniqueIds.has(String(id).replace(/^0+/, '')))),
        cloud: {
            recording: mine(all.cloud.recording),
            devices: ownCloud,
            bytes: ownCloud.reduce((sum, d) => sum + (Number(d.bytes) || 0), 0),
            files: ownCloud.reduce((sum, d) => sum + (Number(d.files) || 0), 0),
        },
    };
}

// Perfiles de la página Video y cámaras: los del servidor (admin) o los propios del gerente.
const getProfiles = (req) => (req.user?.administrator ? profiles.getAll() : profiles.getFor(req.user.id));
const saveProfiles = (req, body) => (req.user?.administrator ? profiles.save(body, req.user) : profiles.saveFor(req.user.id, body, req.user));

// Lista corta para el formulario del dispositivo.
async function profileList(req) {
    const deviceId = Number(req.query?.deviceId);
    if (deviceId) {
        const device = await traccar.getDeviceForUser(req.traccarAuth, deviceId).catch(() => null);
        if (device) return profiles.brief(profiles.setForDevice(device));
    }
    if (req.user?.administrator) return profiles.brief();
    const managerId = isManager(req.user) ? req.user.id : await tenants.managerOf(req.user.id).catch(() => null);
    return profiles.brief(managerId ? profiles.getFor(managerId) : undefined);
}

module.exports = {
    publicConfig,
    deviceInfo,
    startLive,
    listFiles,
    startPlayback,
    keepalive,
    control,
    leave,
    hls,
    status,
    wakeDevice,
    enableWakeMode,
    sendText,
    sendSetup,
    wakeSmsView: wake.view,
    saveWakeSms: wake.save,
    wakeSmsTest: (body) => wake.sendText(body?.phone, cmd.wakeSms(body?.minutes ?? 1)),
    getProfiles,
    profileList,
    saveProfiles,
};
