const express = require('express');
const service = require('./service');
const traccar = require('../../integrations/traccar');
const { requireSession } = require('../../middleware/auth');
const { requireModule } = require('../access/service');
const { HttpError } = require('../../utils/http');

const router = express.Router();

// El administrador puede apagar el módulo para todos (incluido él) en
// Servidor → Módulos: la API también lo respeta (se consulta 1 vez por minuto).
let serverOff = { value: false, at: 0 };
const SERVER_CACHE_MS = Number(process.env.SCHEDULED_REPORTS_SERVER_CACHE_MS ?? 60_000);
async function serverAllows(req, res, next) {
    try {
        if (Date.now() - serverOff.at >= SERVER_CACHE_MS) {
            const server = await traccar.asService('/api/server').catch(() => null);
            const flag = server?.attributes?.['ui.disableScheduledReports'];
            serverOff = { value: flag === true || flag === 'true', at: Date.now() };
        }
        if (serverOff.value) throw new HttpError(403, 'Los reportes programados están apagados en Servidor → Módulos');
        next();
    } catch (error) {
        next(error);
    }
}
const guard = [requireSession, serverAllows, requireModule('scheduledReports')];

router.get('/scheduled-reports/options', ...guard, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ...service.options(), canSchedule: service.canSchedule(req.user) });
});

router.get('/scheduled-reports', ...guard, async (req, res, next) => {
    try {
        res.set('Cache-Control', 'no-store');
        res.json(await service.list(req.user));
    } catch (error) {
        next(error);
    }
});

router.post('/scheduled-reports', ...guard, async (req, res, next) => {
    try {
        res.status(201).json(await service.create(req.body || {}, req.user));
    } catch (error) {
        next(error);
    }
});

router.put('/scheduled-reports/:id', ...guard, async (req, res, next) => {
    try {
        res.json(await service.update(req.params.id, req.body || {}, req.user));
    } catch (error) {
        next(error);
    }
});

router.post('/scheduled-reports/:id/toggle', ...guard, (req, res, next) => {
    try {
        res.json(service.toggle(req.params.id, Boolean(req.body?.enabled), req.user));
    } catch (error) {
        next(error);
    }
});

router.post('/scheduled-reports/:id/run', ...guard, async (req, res, next) => {
    try {
        res.status(201).json(await service.runNow(req.params.id, req.user));
    } catch (error) {
        next(error);
    }
});

router.delete('/scheduled-reports/:id', ...guard, (req, res, next) => {
    try {
        res.json(service.remove(req.params.id, req.user));
    } catch (error) {
        next(error);
    }
});

// Historial de lo generado
router.get('/scheduled-reports/runs', ...guard, (req, res, next) => {
    try {
        res.set('Cache-Control', 'no-store');
        res.json(service.runs(req.user));
    } catch (error) {
        next(error);
    }
});

router.delete('/scheduled-reports/runs/:id', ...guard, (req, res, next) => {
    try {
        res.json(service.removeRun(req.params.id, req.user));
    } catch (error) {
        next(error);
    }
});

const sendFile = (res, file) => {
    res.set('Cache-Control', 'private, no-store');
    res.download(file.path, file.name);
};

// Descarga con sesión (botón del centro de notificaciones y de la lista).
router.get('/scheduled-reports/runs/:id/download', requireSession, (req, res, next) => {
    try {
        sendFile(res, service.fileById(req.params.id, req.user));
    } catch (error) {
        next(error);
    }
});

// Descarga por enlace (el del correo): el token es secreto y vence con el archivo.
router.get('/scheduled-reports/files/:token', (req, res, next) => {
    try {
        sendFile(res, service.fileByToken(req.params.token));
    } catch (error) {
        next(error);
    }
});

module.exports = router;
