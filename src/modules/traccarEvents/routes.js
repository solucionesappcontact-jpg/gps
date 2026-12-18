const express = require('express');
const config = require('../../config/env');
const { createQueue } = require('./queue');
const { requireForwardSecret } = require('../../middleware/auth');
const parkSafe = require('../parkSafe/service');
const alerts = require('../alerts/service');
const profiles = require('../profiles/service');
const routes = require('../routes/service');
const vehicleServices = require('../vehicleServices/service');
const webhooks = require('../webhooks/service');
const ecoAlerts = require('../ecoAlerts/service');
const eyeAlerts = require('../eyeAlerts/service');
const allDevices = require('../allDevices/service');
const videoEvents = require('../videoEvents/service');
const videoRecorder = require('../video/recorder');
const rndc = require('../rndc/service');

// ===================================================================
// RUTAS QUE LLAMA TRACCAR
// ===================================================================
// Traccar reenvía aquí cada posición y cada evento (se configura en
// traccar.xml, ver docs/INSTALACION.md). No hace falta tocar el código de
// Traccar, así que se puede actualizar sin perder esto.
//
// Se responde de inmediato y se procesa después, para no hacer esperar a
// Traccar (por una cola con límite, ver queue.js).
// ===================================================================

const router = express.Router();

// Tareas de cada posición: se ejecutan juntas y el error de una no frena a las demás.
const POSITION_TASKS = [
    ['posición', (item) => parkSafe.evaluatePosition(item)],
    ['perfil GPS', (item) => profiles.onPosition(item)],
    ['rutas', (item) => routes.evaluatePosition(item)],
    ['servicios', (item) => vehicleServices.evaluatePosition(item)],
    ['ecodriving', (item) => ecoAlerts.evaluatePosition(item)],
    ['sensores EYE', (item) => eyeAlerts.evaluatePosition(item)],
    ['todos los vehículos', (item) => allDevices.onDevice(item.device)],
    // RNDC: llegada y salida de los puntos de control de los manifiestos.
    ['RNDC', (item) => rndc.onPosition(item)],
    // Eventos de las cámaras (ADAS/DSM): se guardan y se piden sus fotos.
    ['eventos de cámara', (item) => videoEvents.onPosition(item)],
    // Grabación en la nube: motor encendido / apagado.
    ['grabación en la nube', (item) => videoRecorder.onPosition(item)],
];

const runAll = (tasks, item) =>
    Promise.all(
        tasks.map(([label, task]) =>
            Promise.resolve()
                .then(() => task(item))
                .catch((error) => console.error(`[TRACCAR ${label}]`, error.message)),
        ),
    );

// Cola con límite (ver queue.js): pocas posiciones a la vez, en orden por
// vehículo y, si se acumulan, solo la más nueva de cada uno.
const positions = createQueue({
    name: 'posiciones',
    concurrency: config.ingest.concurrency,
    maxLength: config.ingest.maxQueue,
    coalesce: true,
    run: (item) => runAll(POSITION_TASKS, item),
});

// Los eventos (SOS, webhooks) nunca se descartan.
const events = createQueue({
    name: 'eventos',
    concurrency: config.ingest.concurrency,
    maxLength: config.ingest.maxQueue,
    run: ({ event, device, position }) => {
        const tasks = [];
        if (event.type === 'alarm' && event.attributes?.alarm === 'sos') {
            tasks.push(['SOS', () => alerts.sosFromDevice({ device, position, event })]);
        }
        // Webhooks de las alertas de Traccar (Alertas → configurar → Webhook).
        tasks.push(['webhooks', () => webhooks.onTraccarEvent({ event, device, position })]);
        // Aquí se agregarán más eventos (geocercas, exceso de velocidad, etc.)
        // cuando construyas el módulo de Eventos del roadmap.
        return runAll(tasks);
    },
});

// Traccar envía un objeto por petición; también se acepta una lista (lote).
const bodies = (body) => (Array.isArray(body) ? body : [body]).filter((item) => item && typeof item === 'object');

// Cuerpo que envía Traccar (forward.type = json): { position, device }
router.post('/traccar/positions', requireForwardSecret, (req, res) => {
    res.status(202).json({ received: true });
    for (const { position, device } of bodies(req.body)) {
        if (position && device) positions.push(device.id ?? position.deviceId, { device, position });
    }
});

// Cuerpo de eventos: { event, position, device, geofence, maintenance }
router.post('/traccar/events', requireForwardSecret, (req, res) => {
    res.status(202).json({ received: true });
    for (const { event, position, device } of bodies(req.body)) {
        if (event && device) events.push(device.id, { event, device, position });
    }
});

// Para las pruebas: espera a que se procese todo lo recibido.
router.idle = () => Promise.all([positions.idle(), events.idle()]);
router.stats = () => ({ positions: positions.stats(), events: events.stats() });

module.exports = router;
