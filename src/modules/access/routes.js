const express = require('express');
const { requireSession } = require('../../middleware/auth');
const service = require('./service');

const router = express.Router();

// Módulos apagados para quien inició sesión (incluye los de su gerente) y
// la bandera que hereda de su gerente (null = la del servidor).
router.get('/modules/me', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ disabled: await service.disabledFor(req.user), flag: await service.inheritedFlag(req.user) });
});

module.exports = router;
