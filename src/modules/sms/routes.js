const express = require('express');
const service = require('./service');
const { requireSession, requireAdmin } = require('../../middleware/auth');

// ===================================================================
// PASARELA SMS: configuración (admin), estado y envío de comandos por SMS.
// ===================================================================

const router = express.Router();
const noStore = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
};

router.get('/sms/settings', requireSession, requireAdmin, noStore, (req, res) => res.json(service.view()));
router.put('/sms/settings', requireSession, requireAdmin, (req, res) => res.json(service.save(req.body, req.user)));
// Prueba: { phone, text } (por defecto un texto de prueba).
router.post('/sms/test', requireSession, requireAdmin, async (req, res) => {
    const text = String(req.body?.text || '').trim() || 'Prueba de la pasarela SMS de la plataforma';
    res.json(await service.sendText(req.body?.phone, text.slice(0, 300)));
});
// ¿Se puede elegir «SMS» al enviar un comando?
router.get('/sms/status', requireSession, noStore, (req, res) => res.json(service.status()));
// Comando por SMS al número SIM del vehículo: { text }.
router.post('/sms/devices/:id/send', requireSession, noStore, async (req, res) => res.json(await service.sendToDevice(req, req.params.id, req.body)));

module.exports = router;
