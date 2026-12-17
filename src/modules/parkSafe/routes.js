const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');
const { toId } = require('../../utils/http');

const router = express.Router();

// Activar / desactivar Parqueo Seguro: { enabled: true | false }
router.post('/park-safe/:deviceId', requireSession, async (req, res) => {
    const device = await service.toggle({
        user: req.user,
        auth: req.traccarAuth,
        deviceId: toId(req.params.deviceId, 'deviceId'),
        enabled: req.body?.enabled === true,
    });
    res.json(device);
});

// ¿Puede funcionar en este vehículo? Lista de lo que falta, en palabras simples.
router.get('/park-safe/:deviceId/status', requireSession, async (req, res) => {
    res.json(await service.status({ auth: req.traccarAuth, deviceId: toId(req.params.deviceId, 'deviceId') }));
});

module.exports = router;
