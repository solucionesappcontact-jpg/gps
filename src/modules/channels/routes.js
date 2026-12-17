const express = require('express');
const service = require('./service');
const { requireSession, requireAdmin } = require('../../middleware/auth');

const router = express.Router();

// Todo esto es solo para el administrador.
router.get('/channels', requireSession, requireAdmin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.view());
});

// body según el canal (ver service.js). enabled:false = desactivar.
router.put('/channels/:id', requireSession, requireAdmin, (req, res) => {
    res.json(service.save(req.params.id, req.body, req.user));
});

// Reinicia Traccar para que lea los cambios (en segundo plano).
router.post('/channels/apply', requireSession, requireAdmin, (req, res) => {
    res.status(202).json(service.apply(req.user));
});

// WhatsApp: mensaje de prueba a cualquier número con lo guardado (no
// necesita reiniciar Traccar). body: { phone }
router.post('/channels/whatsapp/send-test', requireSession, requireAdmin, async (req, res) => {
    res.json(await service.sendWhatsappTest(req.body?.phone, null));
});

// Envía una prueba al administrador por ese canal (ya aplicado).
router.post('/channels/:id/test', requireSession, requireAdmin, async (req, res) => {
    res.json(await service.test(req.params.id, req.traccarAuth));
});

module.exports = router;
