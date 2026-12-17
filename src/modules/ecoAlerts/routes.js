const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// Alertas de conducción del usuario: { alerts: { harshAcceleration, … }, channels, thresholds }
router.get('/eco-alerts', requireSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.getAlerts(req.user));
});

// Encender / configurar (igual que /route-alerts): { enabled, deviceIds|null, channels, schedule, command }
router.put('/eco-alerts/:type', requireSession, async (req, res) => {
    res.json(await service.saveAlert(req.user, req.traccarAuth, req.params.type, req.body));
});

module.exports = router;
