const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// Servicios y mantenimientos de un vehículo (Dispositivo → Servicios).
// Ver: quien tenga acceso al vehículo. Cambiar: además sin "solo lectura".
router.get('/devices/:id/services', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.list(req.user, req.traccarAuth, req.params.id));
});

router.post('/devices/:id/services', requireSession, async (req, res) => {
    res.status(201).json(await service.create(req.user, req.traccarAuth, req.params.id, req.body));
});

// Todos los servicios de mis vehículos (Perfil → Mis servicios).
router.get('/services/mine', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.mine(req.user, req.traccarAuth));
});

router.put('/services/:id', requireSession, async (req, res) => {
    res.json(await service.update(req.user, req.traccarAuth, req.params.id, req.body));
});

router.delete('/services/:id', requireSession, async (req, res) => {
    res.json(await service.remove(req.user, req.traccarAuth, req.params.id));
});

// "Servicio realizado": reinicia el ciclo desde la lectura actual (o la indicada).
router.post('/services/:id/done', requireSession, async (req, res) => {
    res.json(await service.done(req.user, req.traccarAuth, req.params.id, req.body));
});

module.exports = router;
