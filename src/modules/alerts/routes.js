const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');
const { toId } = require('../../utils/http');

const router = express.Router();

// Botón SOS de la app. El navegador solo envía { deviceId }.
router.post('/alerts/sos', requireSession, async (req, res) => {
    const result = await service.sosFromApp({
        user: req.user,
        auth: req.traccarAuth,
        deviceId: toId(req.body?.deviceId, 'deviceId'),
    });
    res.json(result);
});

module.exports = router;
