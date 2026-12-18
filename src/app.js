const express = require('express');
const cors = require('cors');
const config = require('./config/env');
const { notFound, errorHandler } = require('./middleware/errors');

const healthRoutes = require('./modules/health/routes');
const notificationRoutes = require('./modules/notifications/routes');
const alertRoutes = require('./modules/alerts/routes');
const parkSafeRoutes = require('./modules/parkSafe/routes');
const traccarEventRoutes = require('./modules/traccarEvents/routes');
const brandingRoutes = require('./modules/branding/routes');
const activityRoutes = require('./modules/activity/routes');
const tenantRoutes = require('./modules/tenants/routes');
const channelRoutes = require('./modules/channels/routes');
const profileRoutes = require('./modules/profiles/routes');
const iconRoutes = require('./modules/icons/routes');
const routeRoutes = require('./modules/routes/routes');
const devicePhotoRoutes = require('./modules/devicePhotos/routes');
const messageRoutes = require('./modules/messages/routes');
const userPhotoRoutes = require('./modules/userPhotos/routes');
const backupRoutes = require('./modules/backups/routes');
const templateRoutes = require('./modules/templates/routes');
const deviceCatalogRoutes = require('./modules/deviceCatalog/routes');
const sessionRoutes = require('./modules/sessions/routes');
const ecodrivingRoutes = require('./modules/ecodriving/routes');
const vehicleServiceRoutes = require('./modules/vehicleServices/routes');
const announcementRoutes = require('./modules/announcements/routes');
const webhookRoutes = require('./modules/webhooks/routes');
const ecoAlertRoutes = require('./modules/ecoAlerts/routes');
const eyeAlertRoutes = require('./modules/eyeAlerts/routes');
const assistantRoutes = require('./modules/assistant/routes');
const scheduledReportRoutes = require('./modules/scheduledReports/routes');
const alertAssignmentRoutes = require('./modules/alertAssignments/routes');
const videoRoutes = require('./modules/video/routes');
const smsRoutes = require('./modules/sms/routes');
const accessRoutes = require('./modules/access/routes');
const videoEventRoutes = require('./modules/videoEvents/routes');
const notificationAssignmentRoutes = require('./modules/notificationAssignments/routes');
const commandLogRoutes = require('./modules/commandLog/routes');
const devicePinRoutes = require('./modules/devicePins/routes');
const deviceAppearanceRoutes = require('./modules/deviceAppearance/routes');
const deviceFuelRoutes = require('./modules/deviceFuel/routes');
const rndcRoutes = require('./modules/rndc/routes');

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', 'loopback');

// CORS: antes estaba abierto a cualquier sitio. Ahora solo a los dominios
// de CORS_ORIGINS (si el frontend está en el mismo dominio no hace falta).
app.use(
    cors({
        origin: (origin, callback) => callback(null, !origin || config.corsOrigins.includes(origin)),
        credentials: true,
    }),
);

// Cuerpos JSON: 1 MB normal; 10 MB solo para subir imágenes (marca e íconos).
const smallJson = express.json({ limit: '1mb' });
const largeJson = express.json({ limit: '10mb' });
app.use((req, res, next) =>
    (req.path.includes('/branding/assets/') || /\/icons\/?$/.test(req.path) || /\/devices\/\d+\/photo$/.test(req.path) || /\/users\/me\/photo$/.test(req.path) ? largeJson : smallJson)(req, res, next),
);

// Archivos subidos (logos, fondo, favicon). Nombres únicos => caché larga.
// Cabeceras de seguridad: un archivo subido nunca puede ejecutar código.
const uploads = express.static(config.uploadsDir, {
    index: false,
    dotfiles: 'deny',
    maxAge: '365d',
    immutable: true,
    setHeaders: (res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    },
});

const api = express.Router();
api.use(healthRoutes);
api.use(notificationRoutes);
api.use(alertRoutes);
api.use(parkSafeRoutes);
api.use(traccarEventRoutes);
api.use(brandingRoutes);
api.use(activityRoutes);
api.use(tenantRoutes);
api.use(channelRoutes);
api.use(profileRoutes);
api.use(iconRoutes);
api.use(routeRoutes);
api.use(devicePhotoRoutes);
api.use(messageRoutes);
api.use(userPhotoRoutes);
api.use(backupRoutes);
api.use(templateRoutes);
api.use(deviceCatalogRoutes);
api.use(sessionRoutes);
api.use(ecodrivingRoutes);
api.use(vehicleServiceRoutes);
api.use(announcementRoutes);
api.use(webhookRoutes);
api.use(ecoAlertRoutes);
api.use(eyeAlertRoutes);
api.use(assistantRoutes);
api.use(scheduledReportRoutes);
api.use(alertAssignmentRoutes);
api.use(accessRoutes);
api.use(videoRoutes);
api.use(smsRoutes);
api.use(videoEventRoutes);
api.use(notificationAssignmentRoutes);
api.use(commandLogRoutes);
api.use(devicePinRoutes);
api.use(deviceAppearanceRoutes);
api.use(deviceFuelRoutes);
api.use(rndcRoutes);
api.use('/uploads', uploads);

// Funciona tanto si nginx quita el prefijo /platform-api como si no.
app.use('/platform-api', api);
app.use(api);

app.get('/', (req, res) => {
    res.send('Platform API funcionando');
});

app.use(notFound);
app.use(errorHandler);

module.exports = app;
