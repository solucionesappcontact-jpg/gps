const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');
const { requireModule } = require('../access/service');

const videoOn = requireModule('video');

// Video → Eventos y Reportes: eventos ADAS/DSM de las cámaras con sus fotos.
// Cada usuario ve solo los eventos de los vehículos que tiene.
const router = express.Router();
const noStore = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
};

router.get('/video/events/types', requireSession, videoOn, (req, res) => res.json(service.types()));
router.get('/video/events/summary', requireSession, videoOn, noStore, async (req, res) => res.json(await service.summary(req, req.query)));
router.get('/video/events', requireSession, videoOn, noStore, async (req, res) => res.json(await service.list(req, req.query)));
router.get('/video/events/:id', requireSession, videoOn, noStore, async (req, res) => res.json(await service.detail(req, req.params.id)));
// Marcar como revisado (o volver a «nuevo») y nota.
router.patch('/video/events/:id', requireSession, videoOn, async (req, res) => res.json(await service.review(req, req.params.id, req.body)));
// Volver a pedir las fotos/videos a la cámara.
router.post('/video/events/:id/attachments', requireSession, videoOn, async (req, res) => res.json(await service.retryAttachments(req, req.params.id)));
// Foto o video del evento.
router.get('/video/events/:id/files/:fileId', requireSession, videoOn, async (req, res) => {
    const file = await service.file(req, req.params.id, req.params.fileId);
    res.set('Cache-Control', file.complete ? 'private, max-age=86400' : 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(file.mime);
    if (req.query.download) res.attachment(file.name);
    res.sendFile(file.absolute);
});

module.exports = router;
