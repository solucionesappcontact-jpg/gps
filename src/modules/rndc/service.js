const db = require('../../database/database');
const config = require('../../config/env');
const traccar = require('../../integrations/traccar');
const { HttpError } = require('../../utils/http');
const secret = require('./secret');
const client = require('./client');
const geo = require('./geo');

// ===================================================================
// RNDC · REPORTE DE TIEMPOS LOGÍSTICOS (empresa de monitoreo de flota)
// ===================================================================
// Flujo (Guía de monitoreo de flota v8, Ministerio de Transporte):
//   1. Cada ≥ 15 min se consultan los manifiestos que las empresas de
//      transporte autorizaron (tipo 9, proceso 4) y se guardan con sus
//      puntos de control (cargue, descargue…).
//   2. Cada manifiesto se liga al vehículo (dispositivo de Traccar) por la placa.
//   3. Con cada posición que reenvía Traccar se detecta la llegada y la salida
//      de la geocerca (círculo) de cada punto.
//   4. Al salir se envía el RMM con las horas reales (proceso 60), dentro de las
//      72 h; si el vehículo se queda más de ~70 h se envía «sin salida».
//   5. Si el vehículo nunca llegó (novedad 1) o la placa no está en la
//      plataforma (novedad 2) se envía la novedad RNMM (proceso 46).
// Un manager_id = 0 es la cuenta general del administrador.
// ===================================================================

const TZ = 'America/Bogota'; // Colombia no tiene horario de verano (UTC-5 fijo).
const HOUR = 3600_000;
const MINUTE = 60_000;
const HYSTERESIS = 1.25; // para dar la salida hay que alejarse 25 % más que el radio
const OUT_CONFIRMATIONS = 2; // posiciones seguidas fuera para confirmar la salida
const NO_EXIT_AFTER_H = 68; // antes de las 72 h del RNDC
const NOVELTY1_WINDOW_H = [24, 25]; // la novedad 1 se reporta pasadas 24 h y máximo 1 h después
const NOVELTY2_MAX_H = 36;
const RETRY_MAX_MIN = 60;

const iso = (date = new Date()) => new Date(date).toISOString();

let statements = null;
const st = () => {
    if (!statements) {
        statements = {
            account: db.prepare('SELECT * FROM rndc_accounts WHERE manager_id = ?'),
            accounts: db.prepare('SELECT * FROM rndc_accounts'),
            upsertAccount: db.prepare(`
                INSERT INTO rndc_accounts (manager_id, enabled, environment, username, password, nit, radius_m, auto_novelties, min_dwell_minutes, updated_at)
                VALUES (@manager_id, @enabled, @environment, @username, @password, @nit, @radius_m, @auto_novelties, @min_dwell_minutes, @updated_at)
                ON CONFLICT(manager_id) DO UPDATE SET enabled=excluded.enabled, environment=excluded.environment,
                    username=excluded.username, password=excluded.password, nit=excluded.nit, radius_m=excluded.radius_m,
                    auto_novelties=excluded.auto_novelties, min_dwell_minutes=excluded.min_dwell_minutes, updated_at=excluded.updated_at`),
            deleteAccount: db.prepare('DELETE FROM rndc_accounts WHERE manager_id = ?'),
            pollMark: db.prepare('UPDATE rndc_accounts SET last_poll_at=?, last_poll_ok=?, last_poll_message=? WHERE manager_id=?'),
            allMark: db.prepare('UPDATE rndc_accounts SET last_all_at=? WHERE manager_id=?'),
            manifestByRadicado: db.prepare('SELECT * FROM rndc_manifests WHERE manager_id=? AND radicado=?'),
            manifestById: db.prepare('SELECT * FROM rndc_manifests WHERE id=?'),
            insertManifest: db.prepare(`
                INSERT INTO rndc_manifests (manager_id, radicado, number, transport_nit, plate, device_id, informed_at, updated_at)
                VALUES (@manager_id, @radicado, @number, @transport_nit, @plate, @device_id, @now, @now)`),
            updateManifest: db.prepare('UPDATE rndc_manifests SET plate=@plate, number=@number, updated_at=@now WHERE id=@id'),
            setManifestStatus: db.prepare('UPDATE rndc_manifests SET status=?, suspended_reason=?, updated_at=? WHERE id=?'),
            setManifestDevice: db.prepare('UPDATE rndc_manifests SET device_id=?, updated_at=? WHERE id=?'),
            markNovelty2: db.prepare('UPDATE rndc_manifests SET novelty2_sent=1, updated_at=? WHERE id=?'),
            activeManifests: db.prepare("SELECT * FROM rndc_manifests WHERE status='active'"),
            pointsOf: db.prepare('SELECT * FROM rndc_points WHERE manifest_id=? ORDER BY code'),
            pointById: db.prepare('SELECT * FROM rndc_points WHERE id=?'),
            pointByCode: db.prepare('SELECT * FROM rndc_points WHERE manifest_id=? AND code=?'),
            insertPoint: db.prepare(`
                INSERT INTO rndc_points (manifest_id, code, address, municipality, latitude, longitude, appointment_at, agreed_minutes, updated_at)
                VALUES (@manifest_id, @code, @address, @municipality, @latitude, @longitude, @appointment_at, @agreed_minutes, @now)`),
            updatePointPlan: db.prepare(`
                UPDATE rndc_points SET address=@address, municipality=@municipality, latitude=@latitude, longitude=@longitude,
                    appointment_at=@appointment_at, agreed_minutes=@agreed_minutes, updated_at=@now WHERE id=@id`),
            livePoints: db.prepare(`
                SELECT p.*, m.manager_id AS manager_id FROM rndc_points p JOIN rndc_manifests m ON m.id = p.manifest_id
                WHERE m.device_id = ? AND m.status = 'active' AND p.state IN ('pending','inside')`),
            arrive: db.prepare("UPDATE rndc_points SET state='inside', arrived_at=?, arrival_lat=?, arrival_lon=?, updated_at=? WHERE id=? AND state='pending'"),
            resetArrival: db.prepare("UPDATE rndc_points SET state='pending', arrived_at=NULL, arrival_lat=NULL, arrival_lon=NULL, updated_at=? WHERE id=? AND state='inside'"),
            setPointState: db.prepare('UPDATE rndc_points SET state=?, departed_at=COALESCE(?, departed_at), updated_at=? WHERE id=?'),
            insertEvent: db.prepare(`
                INSERT INTO rndc_events (manager_id, manifest_id, point_id, kind, payload, deadline_at, next_attempt_at, created_at)
                VALUES (@manager_id, @manifest_id, @point_id, @kind, @payload, @deadline_at, @now, @now)`),
            dueEvents: db.prepare("SELECT * FROM rndc_events WHERE status='pending' AND next_attempt_at <= ? ORDER BY id LIMIT 50"),
            eventById: db.prepare('SELECT * FROM rndc_events WHERE id=?'),
            finishEvent: db.prepare('UPDATE rndc_events SET status=?, attempts=attempts+1, last_error=?, rndc_id=COALESCE(?, rndc_id), sent_at=?, next_attempt_at=? WHERE id=?'),
            retryEvent: db.prepare("UPDATE rndc_events SET status='pending', attempts=attempts+1, last_error=?, next_attempt_at=? WHERE id=?"),
            resetEvent: db.prepare("UPDATE rndc_events SET status='pending', next_attempt_at=?, last_error=NULL WHERE id=? AND status IN ('rejected','expired')"),
            eventsForPoint: db.prepare("SELECT 1 FROM rndc_events WHERE point_id=? AND kind='rmm' AND status IN ('pending','sent')"),
            noveltyExists: db.prepare("SELECT 1 FROM rndc_events WHERE manifest_id=? AND kind='rnmm' AND status IN ('pending','sent') AND json_extract(payload,'$.codnovedad')=? AND (? IS NULL OR point_id=?)"),
            insidePoints: db.prepare("SELECT p.*, m.manager_id FROM rndc_points p JOIN rndc_manifests m ON m.id=p.manifest_id WHERE p.state='inside' AND m.status='active'"),
            pendingPoints: db.prepare(`
                SELECT p.*, m.manager_id, m.device_id, m.informed_at FROM rndc_points p JOIN rndc_manifests m ON m.id=p.manifest_id
                WHERE p.state='pending' AND m.status='active'`),
            unlinked: db.prepare("SELECT * FROM rndc_manifests WHERE status='active' AND device_id IS NULL"),
        };
    }
    return statements;
};

// ---------- Fechas (Colombia) ----------

// «2026/03/05» + «08:30» (hora de Bogotá) → ISO en UTC. Sin hora = fin del día.
function parseAppointment(date, time) {
    const d = /^(\d{4})[/-](\d{2})[/-](\d{2})$/.exec(String(date || '').trim());
    if (!d) return null;
    const t = /^(\d{1,2}):(\d{2})/.exec(String(time || '').trim());
    const hh = t ? Number(t[1]) : 23;
    const mm = t ? Number(t[2]) : 59;
    const value = new Date(`${d[1]}-${d[2]}-${d[3]}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00-05:00`);
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
}

// ISO → { fecha: 'dd/mm/yyyy', hora: 'HH:MM' } en hora de Bogotá.
function localParts(value) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(value));
    const get = (type) => parts.find((p) => p.type === type).value;
    return { fecha: `${get('day')}/${get('month')}/${get('year')}`, hora: `${get('hour')}:${get('minute')}` };
}

// ---------- Placas ----------

const normalizePlate = (value) => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Placa de un dispositivo: atributo «placa» o la que esté escrita en el nombre.
function plateOfDevice(device) {
    const attribute = normalizePlate(device?.attributes?.placa || device?.attributes?.plate);
    if (attribute) return attribute;
    const match = /(?:^|[^A-Z0-9])([A-Z]{3}[- ]?\d{2}[A-Z0-9])(?:[^A-Z0-9]|$)/i.exec(String(device?.name || ''));
    return match ? normalizePlate(match[1]) : '';
}

const devicesCache = new Map();
async function devicesOf(managerId, { fresh = false } = {}) {
    const cached = devicesCache.get(managerId);
    if (!fresh && cached && cached.at > Date.now() - 5 * MINUTE) return cached.list;
    const path = managerId ? `/api/devices?userId=${Number(managerId)}` : '/api/devices?all=true';
    const list = (await traccar.asService(path)) || [];
    devicesCache.set(managerId, { at: Date.now(), list });
    return list;
}

async function findDevice(managerId, plate) {
    const wanted = normalizePlate(plate);
    if (!wanted) return null;
    const list = await devicesOf(managerId);
    return list.find((device) => plateOfDevice(device) === wanted) || null;
}

// ---------- Cuentas ----------

function loadAccount(managerId) {
    const row = st().account.get(Number(managerId));
    return row || null;
}

// Credenciales descifradas (solo para llamar al RNDC; nunca se muestran ni se registran).
function credentials(row) {
    return {
        environment: row.environment,
        nit: row.nit,
        username: secret.decrypt(row.username),
        password: secret.decrypt(row.password),
    };
}

function mask(value) {
    const text = String(value || '');
    if (!text) return '';
    return text.length <= 4 ? '••••' : `${text.slice(0, 2)}••••${text.slice(-2)}`;
}

function viewAccount(managerId) {
    const row = loadAccount(managerId);
    const base = { managerId: Number(managerId), configured: false, enabled: false, environment: 'pruebas', nit: '', radiusM: 200, minDwellMinutes: 5, autoNovelties: true, username: '', hasPassword: false };
    const extra = { keyConfigured: Boolean(config.rndc.secretKey && config.rndc.secretKey.length >= 16), pollMinutes: config.rndc.pollMinutes };
    if (!row) return { ...base, ...extra };
    let username = '';
    try { username = mask(secret.decrypt(row.username)); } catch { username = '(ilegible)'; }
    return {
        ...base, ...extra,
        configured: Boolean(row.username && row.password && row.nit),
        enabled: Boolean(row.enabled),
        environment: row.environment,
        nit: row.nit,
        radiusM: row.radius_m,
        minDwellMinutes: row.min_dwell_minutes,
        autoNovelties: Boolean(row.auto_novelties),
        username,
        hasPassword: Boolean(row.password),
        lastPollAt: row.last_poll_at,
        lastPollOk: row.last_poll_ok === null ? null : Boolean(row.last_poll_ok),
        lastPollMessage: row.last_poll_message,
    };
}

function saveAccount(managerId, input = {}) {
    const current = loadAccount(managerId);
    const environment = input.environment ?? current?.environment ?? 'pruebas';
    if (!['pruebas', 'produccion'].includes(environment)) throw new HttpError(400, 'El ambiente debe ser «pruebas» o «produccion»');
    const nit = String(input.nit ?? current?.nit ?? '').replace(/\D/g, '');
    if (input.nit !== undefined && input.nit !== '' && (nit.length < 6 || nit.length > 12)) throw new HttpError(400, 'El NIT debe llevar solo números (sin dígito de verificación)');
    const radius = Number(input.radiusM ?? current?.radius_m ?? 200);
    if (!Number.isInteger(radius) || radius < 50 || radius > 2000) throw new HttpError(400, 'El radio debe estar entre 50 y 2000 metros');

    const dwell = Number(input.minDwellMinutes ?? current?.min_dwell_minutes ?? 5);
    if (!Number.isInteger(dwell) || dwell < 0 || dwell > 120) throw new HttpError(400, 'La permanencia mínima debe estar entre 0 y 120 minutos');

    const username = input.username ? secret.encrypt(String(input.username).trim()) : current?.username || '';
    const password = input.password ? secret.encrypt(String(input.password)) : current?.password || '';
    const enabled = input.enabled ?? Boolean(current?.enabled);
    if (enabled && !(username && password && nit)) throw new HttpError(400, 'Para activarlo faltan el usuario, la contraseña o el NIT');
    st().upsertAccount.run({
        manager_id: Number(managerId),
        enabled: enabled ? 1 : 0,
        environment,
        username,
        password,
        nit,
        radius_m: radius,
        min_dwell_minutes: dwell,
        auto_novelties: (input.autoNovelties ?? Boolean(current ? current.auto_novelties : 1)) ? 1 : 0,
        updated_at: iso(),
    });
    return viewAccount(managerId);
}

function removeAccount(managerId) {
    st().deleteAccount.run(Number(managerId));
}

// ---------- Manifiestos ----------

// Guarda un manifiesto recibido del RNDC (nuevo o con ajustes). Devuelve 'new' | 'updated' | 'ignored'.
async function ingestManifest(accountRow, manifest) {
    const now = iso();
    const managerId = accountRow.manager_id;
    const points = manifest.points.filter((p) => p.latitude !== null && p.longitude !== null && Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180);
    const existing = st().manifestByRadicado.get(managerId, manifest.radicado);

    // Anulado (4) o trasbordo no planeado (5): se suspende el monitoreo.
    if (manifest.adjustment === 4 || manifest.adjustment === 5) {
        if (!existing) return 'ignored';
        if (existing.status === 'active') {
            st().setManifestStatus.run('suspended', manifest.adjustment === 4 ? 'Manifiesto anulado' : 'Trasbordo no planeado', now, existing.id);
            return 'updated';
        }
        return 'ignored';
    }
    if (!points.length || !manifest.plate) return 'ignored';

    if (!existing) {
        const device = await findDevice(managerId, manifest.plate).catch(() => null);
        const info = st().insertManifest.run({
            manager_id: managerId, radicado: manifest.radicado, number: manifest.number, transport_nit: manifest.transportNit,
            plate: normalizePlate(manifest.plate), device_id: device?.id ?? null, now,
        });
        for (const p of points) insertPoint(info.lastInsertRowid, p, now);
        return 'new';
    }

    let changed = false;
    for (const p of points) {
        const current = st().pointByCode.get(existing.id, p.code);
        if (!current) {
            insertPoint(existing.id, p, now);
            changed = true;
        } else if (p.adjustment && current.state === 'pending') {
            // Ajuste de fecha/hora (1), de sitio (2) o de ambos (3).
            st().updatePointPlan.run({
                id: current.id, address: p.address, municipality: p.municipality, latitude: p.latitude, longitude: p.longitude,
                appointment_at: parseAppointment(p.date, p.time), agreed_minutes: p.agreedMinutes, now,
            });
            changed = true;
        }
    }
    if (normalizePlate(manifest.plate) !== existing.plate) {
        // Cambió el vehículo del manifiesto.
        const device = await findDevice(managerId, manifest.plate).catch(() => null);
        st().updateManifest.run({ id: existing.id, plate: normalizePlate(manifest.plate), number: manifest.number || existing.number, now });
        st().setManifestDevice.run(device?.id ?? null, now, existing.id);
        changed = true;
    }
    return changed ? 'updated' : 'ignored';
}

function insertPoint(manifestId, p, now) {
    st().insertPoint.run({
        manifest_id: manifestId, code: p.code, address: p.address, municipality: p.municipality, latitude: p.latitude, longitude: p.longitude,
        appointment_at: parseAppointment(p.date, p.time), agreed_minutes: p.agreedMinutes, now,
    });
}

// Consulta al RNDC los manifiestos autorizados de una cuenta.
async function pollAccount(managerId, { all = false } = {}) {
    const row = loadAccount(managerId);
    if (!row || !row.username || !row.password || !row.nit) throw new HttpError(400, 'Falta configurar usuario, contraseña y NIT del RNDC');
    const account = credentials(row);
    const now = iso();
    const summary = { new: 0, updated: 0, ignored: 0 };
    try {
        const manifests = await client.queryManifests(account, { which: all ? 'TODOS' : 'NUEVOS' });
        for (const manifest of manifests) {
            // eslint-disable-next-line no-await-in-loop
            summary[await ingestManifest(row, manifest)] += 1;
        }
        st().pollMark.run(now, 1, `${manifests.length} manifiesto(s): ${summary.new} nuevos, ${summary.updated} con cambios`, row.manager_id);
        if (all) st().allMark.run(now, row.manager_id);
        return { ok: true, received: manifests.length, ...summary };
    } catch (error) {
        st().pollMark.run(now, 0, String(error.message).slice(0, 300), row.manager_id);
        if (error instanceof client.RndcError) return { ok: false, error: error.message, code: error.code };
        throw error;
    }
}

async function pollDue() {
    if (!config.rndc.enabled) return;
    const now = Date.now();
    for (const row of st().accounts.all()) {
        if (!row.enabled || !row.username || !row.password || !row.nit) continue;
        if (row.last_poll_at && now - Date.parse(row.last_poll_at) < config.rndc.pollMinutes * MINUTE) continue;
        // Una vez al día se piden también TODOS, para recibir los ajustes de los ya conocidos.
        const all = !row.last_all_at || now - Date.parse(row.last_all_at) >= 24 * HOUR + MINUTE;
        try {
            // eslint-disable-next-line no-await-in-loop
            const result = await pollAccount(row.manager_id, { all });
            if (!result.ok) console.warn(`[RNDC] Consulta de la cuenta ${row.manager_id}: ${result.error}`);
        } catch (error) {
            console.warn(`[RNDC] Consulta de la cuenta ${row.manager_id} falló: ${error.message}`);
        }
    }
}

// Liga a su vehículo los manifiestos que aún no lo tienen (por si registraron la placa después).
async function relink() {
    for (const manifest of st().unlinked.all()) {
        try {
            // eslint-disable-next-line no-await-in-loop
            const device = await findDevice(manifest.manager_id, manifest.plate);
            if (device) st().setManifestDevice.run(device.id, iso(), manifest.id);
        } catch (error) {
            console.warn(`[RNDC] No se pudo buscar la placa ${manifest.plate}: ${error.message}`);
        }
    }
}

// ---------- Eventos hacia el RNDC ----------

function queueEvent({ managerId, manifestId, pointId = null, kind, variables, deadlineAt = null }) {
    const info = st().insertEvent.run({
        manager_id: managerId, manifest_id: manifestId, point_id: pointId, kind, payload: JSON.stringify(variables),
        deadline_at: deadlineAt, now: iso(),
    });
    return Number(info.lastInsertRowid);
}

function queueRmm(point, manifest, { noExit = false } = {}) {
    if (st().eventsForPoint.get(point.id)) return null;
    const arrival = localParts(point.arrived_at);
    const variables = {
        ingresoidmanifiesto: manifest.radicado,
        numplaca: manifest.plate,
        codpuntocontrol: point.code,
        latitud: point.arrival_lat ?? point.latitude,
        longitud: point.arrival_lon ?? point.longitude,
        fechallegada: arrival.fecha,
        horallegada: arrival.hora,
    };
    if (noExit) {
        variables.sinsalida = 'S';
    } else {
        const exit = localParts(point.departed_at);
        variables.fechasalida = exit.fecha;
        variables.horasalida = exit.hora;
    }
    return queueEvent({
        managerId: manifest.manager_id, manifestId: manifest.id, pointId: point.id, kind: 'rmm', variables,
        deadlineAt: iso(Date.parse(point.arrived_at) + 72 * HOUR),
    });
}

function queueNovelty(manifest, code, { point = null, deadlineHours = NOVELTY2_MAX_H } = {}) {
    if (st().noveltyExists.get(manifest.id, code, point ? point.id : null, point ? point.id : null)) return null;
    const variables = { ingresoidmanifiesto: manifest.radicado, numplaca: manifest.plate, codnovedad: code };
    if (point) variables.codpuntocontrol = point.code;
    const base = point?.appointment_at ? Date.parse(point.appointment_at) : Date.now();
    return queueEvent({
        managerId: manifest.manager_id, manifestId: manifest.id, pointId: point?.id ?? null, kind: 'rnmm', variables,
        deadlineAt: iso(base + deadlineHours * HOUR),
    });
}

// Los puntos de un manifiesto terminan cuando ya no esperan nada: se cierra el manifiesto.
function closeIfDone(manifestId) {
    const points = st().pointsOf.all(manifestId);
    if (points.length && points.every((p) => !['pending', 'inside'].includes(p.state))) {
        st().setManifestStatus.run('done', null, iso(), manifestId);
    }
}

const backoffMinutes = (attempts) => Math.min(RETRY_MAX_MIN, 2 ** Math.min(attempts, 6));

// Envía los eventos pendientes (con reintentos hasta su plazo).
async function sendDue() {
    if (!config.rndc.enabled) return;
    const rows = st().dueEvents.all(iso());
    for (const event of rows) {
        const account = loadAccount(event.manager_id);
        const now = iso();
        if (event.deadline_at && event.deadline_at < now) {
            st().finishEvent.run('expired', 'Venció el plazo para reportar al RNDC', null, null, now, event.id);
            continue;
        }
        if (!account || !account.enabled || !account.username || !account.password) {
            st().retryEvent.run('La cuenta del RNDC está apagada o sin credenciales', iso(Date.now() + 10 * MINUTE), event.id);
            continue;
        }
        try {
            // eslint-disable-next-line no-await-in-loop
            const rndcId = await client.send(credentials(account), event.kind, JSON.parse(event.payload));
            st().finishEvent.run('sent', null, rndcId || null, now, now, event.id);
            afterSent(event);
        } catch (error) {
            if (error instanceof client.RndcError && error.duplicate) {
                // Ya estaba registrado en el RNDC: se da por enviado.
                st().finishEvent.run('sent', `Duplicado: ${error.message}`.slice(0, 300), null, now, now, event.id);
                afterSent(event);
            } else if (error instanceof client.RndcError && !error.retryable) {
                st().finishEvent.run('rejected', String(error.message).slice(0, 300), null, null, now, event.id);
                console.warn(`[RNDC] Rechazado ${event.kind} #${event.id}: ${error.message}`);
            } else {
                st().retryEvent.run(String(error.message).slice(0, 300), iso(Date.now() + backoffMinutes(event.attempts) * MINUTE), event.id);
            }
        }
    }
}

function afterSent(event) {
    if (event.kind === 'rnmm' && event.point_id) {
        const point = st().pointById.get(event.point_id);
        if (point && point.state === 'pending') st().setPointState.run('novelty', null, iso(), point.id);
    }
    closeIfDone(event.manifest_id);
}

// ---------- Posiciones ----------

// Seguimiento de salida en memoria: pointId → { count, since }
const leaving = new Map();

function onPosition({ device, position }) {
    if (!config.rndc.enabled || !device || !position) return;
    const points = st().livePoints.all(device.id);
    if (!points.length) return;
    const fix = Date.parse(position.fixTime || position.deviceTime);
    if (Number.isNaN(fix)) return;
    const lat = Number(position.latitude);
    const lon = Number(position.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;

    for (const point of points) {
        const manifest = st().manifestById.get(point.manifest_id);
        if (!manifest || fix < Date.parse(manifest.informed_at)) continue; // antes de estar informados
        const account = loadAccount(point.manager_id);
        if (!account || !account.enabled) continue;
        const radius = account.radius_m;
        const meters = geo.distance(lat, lon, point.latitude, point.longitude);

        if (point.state === 'pending') {
            if (meters <= radius) {
                st().arrive.run(iso(fix), lat, lon, iso(), point.id);
                leaving.delete(point.id);
            }
        } else if (point.state === 'inside') {
            if (meters > radius * HYSTERESIS) {
                const track = leaving.get(point.id) || { count: 0, since: fix };
                track.count += 1;
                leaving.set(point.id, track);
                if (track.count >= OUT_CONFIRMATIONS) {
                    leaving.delete(point.id);
                    const departedAtMs = Math.max(track.since, Date.parse(point.arrived_at));
                    // Solo pasó por la geocerca (menos de la permanencia mínima): no cuenta como llegada.
                    if (departedAtMs - Date.parse(point.arrived_at) < account.min_dwell_minutes * MINUTE) {
                        st().resetArrival.run(iso(), point.id);
                        continue;
                    }
                    const departedAt = iso(departedAtMs);
                    st().setPointState.run('departed', departedAt, iso(), point.id);
                    queueRmm({ ...point, departed_at: departedAt }, manifest);
                    closeIfDone(manifest.id);
                }
            } else {
                leaving.delete(point.id);
            }
        }
    }
}

// ---------- Tareas periódicas (cada minuto) ----------

function checkLongStays() {
    const limit = Date.now() - NO_EXIT_AFTER_H * HOUR;
    for (const point of st().insidePoints.all()) {
        if (Date.parse(point.arrived_at) > limit) continue;
        const manifest = st().manifestById.get(point.manifest_id);
        st().setPointState.run('no_exit', null, iso(), point.id);
        queueRmm(point, manifest, { noExit: true });
        closeIfDone(manifest.id);
    }
}

// Novedad 1: no llegó dentro de la ventana de tolerancia. Novedad 2: placa sin vehículo en la plataforma.
// Todo punto pendiente se cierra (vence) pasada su ventana, se envíe novedad o no.
function checkNovelties() {
    const now = Date.now();
    for (const point of st().pendingPoints.all()) {
        const account = loadAccount(point.manager_id);
        const manifest = st().manifestById.get(point.manifest_id);
        // Sin cita legible se usa la fecha en que se informó el manifiesto + 24 h.
        const appointment = point.appointment_at ? Date.parse(point.appointment_at) : Date.parse(point.informed_at) + 24 * HOUR;
        const [from, to] = NOVELTY1_WINDOW_H.map((h) => appointment + h * HOUR);
        const sends = account && account.enabled && account.auto_novelties && point.appointment_at;
        if (sends) {
            if (!manifest.device_id) {
                // Sin vehículo con esa placa: novedad 2 una sola vez, pasada la cita del primer punto.
                if (!manifest.novelty2_sent && now >= appointment && now <= appointment + NOVELTY2_MAX_H * HOUR && point.code === minCode(manifest.id)) {
                    queueNovelty(manifest, 2);
                    st().markNovelty2.run(iso(), manifest.id);
                }
            } else if (now >= from && now <= to) {
                queueNovelty(manifest, 1, { point, deadlineHours: 36 });
            }
        }
        if (now > to) st().setPointState.run('expired', null, iso(), point.id);
    }
    for (const manifest of st().activeManifests.all()) closeIfDone(manifest.id);
}

const minCode = (manifestId) => st().pointsOf.all(manifestId)[0]?.code;

let timer = null;
let running = false;
async function tick() {
    if (running) return;
    running = true;
    try {
        await pollDue();
        await relink();
        checkLongStays();
        checkNovelties();
        await sendDue();
    } catch (error) {
        console.warn('[RNDC] Error en la tarea periódica:', error.message);
    } finally {
        running = false;
    }
}

function startScheduler() {
    clearInterval(timer);
    if (!config.rndc.enabled) return;
    timer = setInterval(() => tick(), 60_000);
    timer.unref();
}
const stopScheduler = () => clearInterval(timer);

// ---------- Consultas y acciones manuales para la pantalla ----------

function listManifests({ managerId = null, status = null, radicado = null, plate = null } = {}) {
    const wantedPlate = plate ? normalizePlate(plate) : null;
    const rows = db.prepare(`SELECT * FROM rndc_manifests WHERE (? IS NULL OR manager_id = ?) AND (? IS NULL OR status = ?)
            AND (? IS NULL OR radicado = ?) AND (? IS NULL OR plate = ?) ORDER BY id DESC LIMIT 200`)
        .all(managerId, managerId, status, status, radicado, radicado, wantedPlate, wantedPlate);
    return rows.map((m) => ({
        id: m.id, managerId: m.manager_id, radicado: m.radicado, number: m.number, transportNit: m.transport_nit, plate: m.plate,
        deviceId: m.device_id, status: m.status, suspendedReason: m.suspended_reason, informedAt: m.informed_at,
        points: st().pointsOf.all(m.id).map((p) => ({
            id: p.id, code: p.code, address: p.address, municipality: p.municipality, latitude: p.latitude, longitude: p.longitude,
            appointmentAt: p.appointment_at, agreedMinutes: p.agreed_minutes, state: p.state, arrivedAt: p.arrived_at, departedAt: p.departed_at,
        })),
        events: db.prepare('SELECT id, point_id AS pointId, kind, status, attempts, last_error AS lastError, rndc_id AS rndcId, sent_at AS sentAt FROM rndc_events WHERE manifest_id = ? ORDER BY id').all(m.id),
    }));
}

function listEvents({ managerId = null, status = null } = {}) {
    return db.prepare(`SELECT id, manager_id AS managerId, manifest_id AS manifestId, point_id AS pointId, kind, payload, status, attempts,
            last_error AS lastError, rndc_id AS rndcId, created_at AS createdAt, sent_at AS sentAt, deadline_at AS deadlineAt
        FROM rndc_events WHERE (? IS NULL OR manager_id = ?) AND (? IS NULL OR status = ?) ORDER BY id DESC LIMIT 200`)
        .all(managerId, managerId, status, status)
        .map((e) => ({ ...e, payload: JSON.parse(e.payload) }));
}

// Comprueba que el manifiesto/evento pertenece a la cuenta (null = administrador, ve todo).
function ownManifest(id, managerId) {
    const m = st().manifestById.get(Number(id));
    if (!m || (managerId !== null && m.manager_id !== managerId)) throw new HttpError(404, 'Manifiesto no encontrado');
    return m;
}

function retryEvent(id, managerId) {
    const e = st().eventById.get(Number(id));
    if (!e || (managerId !== null && e.manager_id !== managerId)) throw new HttpError(404, 'Envío no encontrado');
    if (!['rejected', 'expired'].includes(e.status)) throw new HttpError(409, 'Solo se puede reintentar un envío rechazado o vencido');
    // Se amplía el plazo 24 h: el RNDC acepta el envío tras una contingencia.
    db.prepare('UPDATE rndc_events SET deadline_at = ? WHERE id = ?').run(iso(Date.now() + 24 * HOUR), e.id);
    st().resetEvent.run(iso(), e.id);
}

// Novedad enviada a mano (3 vehículo suspendido, 4 falla de unidad, 5 NIT sin relación, 6 sin vías de acceso…).
function manualNovelty(manifestId, managerId, { code, pointCode }) {
    const manifest = ownManifest(manifestId, managerId);
    const novelty = Number(code);
    if (![1, 2, 3, 4, 5, 6].includes(novelty)) throw new HttpError(400, 'La novedad debe ser un número del 1 al 6');
    let point = null;
    if (novelty === 1 || novelty === 6) {
        point = st().pointByCode.get(manifest.id, Number(pointCode));
        if (!point) throw new HttpError(400, 'Esta novedad necesita el punto de control (pointCode)');
    }
    const id = queueNovelty(manifest, novelty, { point });
    if (!id) throw new HttpError(409, 'Esa novedad ya fue enviada o está en cola');
    return id;
}

// Reporte manual de un punto (si el GPS falló): horas reales de llegada y salida.
function manualReport(pointId, managerId, { arrivedAt, departedAt, noExit = false }) {
    const point = st().pointById.get(Number(pointId));
    if (!point) throw new HttpError(404, 'Punto no encontrado');
    const manifest = ownManifest(point.manifest_id, managerId);
    const arrived = Date.parse(arrivedAt);
    const departed = noExit ? null : Date.parse(departedAt);
    if (Number.isNaN(arrived) || (!noExit && (Number.isNaN(departed) || departed < arrived))) throw new HttpError(400, 'Fechas de llegada y salida inválidas');
    if (arrived > Date.now() || (departed && departed > Date.now())) throw new HttpError(400, 'Las horas no pueden estar en el futuro');
    if (['departed', 'no_exit'].includes(point.state)) throw new HttpError(409, 'Este punto ya fue reportado');
    st().setPointState.run(noExit ? 'no_exit' : 'departed', departed ? iso(departed) : null, iso(), point.id);
    db.prepare('UPDATE rndc_points SET arrived_at = ? WHERE id = ?').run(iso(arrived), point.id);
    const fresh = st().pointById.get(point.id);
    const id = queueRmm(fresh, manifest, { noExit });
    if (!id) throw new HttpError(409, 'Este punto ya tiene un reporte en cola');
    closeIfDone(manifest.id);
    return id;
}

// Anula un RMM ya enviado (proceso 68).
function annulRmm(eventId, managerId, observations) {
    const e = st().eventById.get(Number(eventId));
    if (!e || (managerId !== null && e.manager_id !== managerId)) throw new HttpError(404, 'Envío no encontrado');
    if (e.kind !== 'rmm' || e.status !== 'sent' || !e.rndc_id) throw new HttpError(409, 'Solo se puede anular un RMM ya enviado');
    const text = String(observations || '').trim();
    if (text.length < 5) throw new HttpError(400, 'Escribe el motivo de la anulación (observaciones)');
    const p = JSON.parse(e.payload);
    return queueEvent({
        managerId: e.manager_id, manifestId: e.manifest_id, pointId: e.point_id, kind: 'anulacion',
        variables: { ingresoidrmm: e.rndc_id, ingresoidmanifiesto: p.ingresoidmanifiesto, numplaca: p.numplaca, codpuntocontrol: p.codpuntocontrol, observaciones: text.slice(0, 200) },
        deadlineAt: iso(Date.now() + 24 * HOUR),
    });
}

module.exports = {
    // cuentas
    viewAccount, saveAccount, removeAccount, pollAccount,
    // posiciones y ciclo
    onPosition, tick, startScheduler, stopScheduler, sendDue, checkLongStays, checkNovelties, relink, pollDue,
    // pantalla
    listManifests, listEvents, retryEvent, manualNovelty, manualReport, annulRmm,
    // utilidades (pruebas)
    parseAppointment, localParts, plateOfDevice, normalizePlate, ingestManifest,
};
