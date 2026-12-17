const express = require('express');
const service = require('./service');
const { requireSession, requireAdmin } = require('../../middleware/auth');

const router = express.Router();

router.get('/profiles', requireSession, requireAdmin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.overview());
});

// Revisa todos los equipos y vincula las reglas que correspondan.
router.post('/profiles/sync', requireSession, requireAdmin, async (req, res) => {
    res.json(await service.syncAll());
});

// Escribe en traccar.xml los ajustes que necesitan las alertas.
router.post('/profiles/settings', requireSession, requireAdmin, (req, res) => {
    res.json(service.applySettings(req.user));
});

// Prueba una regla con la última posición de un equipo.
router.post('/profiles/rules/:key/test', requireSession, requireAdmin, async (req, res) => {
    res.json(await service.testRule(req.params.key, req.body?.deviceId));
});

module.exports = router;
