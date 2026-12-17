const express = require('express');
const service = require('./service');
const access = require('../access/service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// Ícono y color del vehículo: { category, attributes: { customIcon, markerColor, iconSize, iconNoHalo } }
router.put('/devices/:id/appearance', requireSession, access.requireModule('deviceIcon'), async (req, res) => {
    res.json(await service.save(req.traccarAuth, req.params.id, req.body));
});

module.exports = router;
