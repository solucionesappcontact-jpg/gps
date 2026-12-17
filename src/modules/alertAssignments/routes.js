const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// Alertas asignadas a mí (Alertas → «Asignadas por tu administrador»).
router.get('/alert-assignments/mine', requireSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.mine(req.user));
});

// Admin / gerente: lo que tiene asignado un usuario y lo que puede asignarle.
router.get('/users/:userId/alert-assignments', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.listFor(req.user, req.params.userId));
});

// Reemplaza la lista: { items: [{ kind: 'route'|'eco', type }] }
router.put('/users/:userId/alert-assignments', requireSession, async (req, res) => {
    res.json(await service.saveFor(req.user, req.params.userId, req.body?.items));
});

module.exports = router;
