const express = require('express');
const service = require('./service');
const access = require('../access/service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// Combustible del vehículo: { measure, rate, cost, type } (vacío = borrar)
router.put('/devices/:id/fuel', requireSession, access.requireModule('fuel'), async (req, res) => {
    res.json(await service.save(req.traccarAuth, req.params.id, req.body));
});

module.exports = router;
