const express = require('express');
const service = require('./service');
const access = require('../access/service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// Fijar el vehículo en una coordenada: { latitude, longitude }
router.put('/devices/:id/pin', requireSession, access.requireModule('pinGps'), async (req, res) => {
    res.json(await service.pin(req.user, req.traccarAuth, req.params.id, req.body));
});

// Quitar la fijación: vuelve a la posición real.
router.delete('/devices/:id/pin', requireSession, access.requireModule('pinGps'), async (req, res) => {
    res.json(await service.unpin(req.traccarAuth, req.params.id));
});

module.exports = router;
