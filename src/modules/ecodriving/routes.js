const express = require('express');
const service = require('./service');
const { requireSession, requireAdmin } = require('../../middleware/auth');

const router = express.Router();

// Cualquier usuario con sesión lo lee: el reporte de conducción lo necesita.
router.get('/ecodriving', requireSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.view());
});

// Cambiar los umbrales generales. Solo administrador.
router.put('/ecodriving', requireSession, requireAdmin, (req, res) => {
    res.json(service.update(req.body, req.user));
});

// Restaurar los valores de fábrica. Solo administrador.
router.delete('/ecodriving', requireSession, requireAdmin, (req, res) => {
    res.json(service.reset());
});

module.exports = router;
