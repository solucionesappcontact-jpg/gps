const config = require('./config/env');
const { runMigrations } = require('./database/migrations');

// 1. La base de datos debe estar al día ANTES de cargar los módulos.
runMigrations();

// 2. Recién ahora se cargan la app y la cola de envíos.
const app = require('./app');
const outbox = require('./outbox/outbox');
const backups = require('./modules/backups/service');
const templates = require('./modules/templates/service');
const vehicleServices = require('./modules/vehicleServices/service');
const allDevices = require('./modules/allDevices/service');
const videoMedia = require('./modules/video/media');
const videoGateway = require('./modules/video/gateway');
const videoRecorder = require('./modules/video/recorder');
const videoEvents = require('./modules/videoEvents/service');
const videoAttachments = require('./modules/videoEvents/attachments');
const retention = require('./modules/retention/service');
const rndc = require('./modules/rndc/service');

const server = app.listen(config.port, () => {
    console.log(`Platform API escuchando en el puerto ${config.port}`);
    console.log(`Traccar: ${config.traccar.url}`);
    if (!config.forwardSecret) {
        console.warn('[AVISO] FORWARD_SECRET vacío: Parqueo Seguro y SOS del GPS no funcionarán.');
    }
    if (!config.traccar.serviceToken && !config.traccar.serviceEmail) {
        console.warn('[AVISO] Falta el usuario de servicio de Traccar (TRACCAR_SERVICE_TOKEN).');
    }
});

outbox.startWorker();
backups.startScheduler();
templates.startScheduler();
rndc.startScheduler();
// Reportes programados: revisa cada minuto qué toca generar.
require('./modules/scheduledReports/service').start();
vehicleServices.start();
// Usuarios con «Todos los dispositivos»: reciben también los vehículos nuevos.
allDevices.start();
// Video: receptor JT1078 (puerto de video) y pasarela JT808 (servidor 2).
videoMedia.startServer();
videoGateway.startServer();
// Eventos ADAS/DSM: servidor de adjuntos (fotos y videos) y limpieza diaria.
videoEvents.start();
videoAttachments.startServer();
// Grabación en la nube (perfiles con «Grabación en la nube» activada).
videoRecorder.start();
// Limpieza diaria de la base (avisos, envíos y registros viejos).
retention.start();
// Qué usuarios tiene cada gerente (canales y plantillas propios): se carga de fondo.
require('./modules/tenants/membership').refresh();

// Reglas de los perfiles GPS que cambiaron en esta versión (sin bloquear el arranque).
setTimeout(() => {
    require('./modules/profiles/service').refreshRules().catch((error) => console.warn('[PERFILES GPS] No se pudieron revisar las reglas:', error.message));
}, 15000).unref();

const shutdown = (signal) => {
    console.log(`${signal} recibido, cerrando...`);
    outbox.stopWorker();
    backups.stopScheduler();
    templates.stopScheduler();
    rndc.stopScheduler();
    allDevices.stop();
    videoMedia.stopServer();
    videoGateway.stopServer();
    videoEvents.stop();
    videoAttachments.stopServer();
    videoRecorder.stop();
    retention.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
