const express = require('express');
const service = require('./service');
const channelConfig = require('../../integrations/channelConfig');
const { requireSession } = require('../../middleware/auth');
const { requireModule } = require('../access/service');

const routesOn = requireModule('routes');
const membership = require('../tenants/membership');

const router = express.Router();

// Canales que la API puede usar ahora (Servidor → Canales).
router.get('/delivery/channels', requireSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(channelConfig.enabledChannels(membership.managerOf(req.user.id)));
});

// Alertas de ruta del usuario: { alerts: { routeStart, routeEnd, routeDeviation }, channels }
router.get('/route-alerts', requireSession, routesOn, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.getAlerts(req.user));
});

// Encender / configurar: { enabled, routeIds|null, deviceIds|null, channels: [...], schedule: {grid, tz}|null, command: {type, attributes, description}|null }
router.put('/route-alerts/:type', requireSession, routesOn, async (req, res) => {
    res.json(await service.saveAlert(req.user, req.traccarAuth, req.params.type, req.body));
});

module.exports = router;
