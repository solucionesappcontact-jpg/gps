const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// Webhooks del usuario (uno por alerta).
router.get('/alert-webhooks', requireSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.list(req.user));
});

// Probar una dirección: envía un ejemplo ahora mismo. { url, alertKey? }
// (va antes de /:key para que "test" no se tome como nombre de alerta)
router.post('/alert-webhooks/test', requireSession, async (req, res) => {
    res.json(await service.test(req.user, req.body));
});

// Guardar: { url, enabled, newSecret? }
router.put('/alert-webhooks/:key', requireSession, async (req, res) => {
    res.json(await service.save(req.user, req.traccarAuth, req.params.key, req.body));
});

router.delete('/alert-webhooks/:key', requireSession, (req, res) => {
    res.json(service.remove(req.user, req.params.key));
});

module.exports = router;
