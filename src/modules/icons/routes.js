const express = require('express');
const service = require('./service');
const { requireSession, requireAdmin } = require('../../middleware/auth');

const router = express.Router();

// Lista de íconos (cualquier usuario con sesión: el mapa los necesita).
router.get('/icons', requireSession, (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.json(service.list());
});

// Agregar: { name, type: 'rotating' | 'normal', dataUrl: 'data:image/png;base64,...' }
router.post('/icons', requireSession, requireAdmin, (req, res) => {
    res.status(201).json(service.create(req.body, req.user));
});

// Quitar de la biblioteca (los vehículos que lo usaban vuelven al ícono del sistema).
router.delete('/icons/:id', requireSession, requireAdmin, (req, res) => {
    res.json(service.remove(req.params.id));
});

module.exports = router;
