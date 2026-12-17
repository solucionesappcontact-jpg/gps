const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// Usuario → Conexiones → Alertas: qué alertas de Traccar tiene asignadas.
router.get('/users/:userId/notification-assignments', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.listFor(req.user, req.traccarAuth, req.params.userId));
});

// Asignar: { key: 'preset:sos' | 'notification:12', template?: { type, alarms, description } }
router.post('/users/:userId/notification-assignments', requireSession, async (req, res) => {
    res.status(201).json(await service.assign(req.user, req.traccarAuth, req.params.userId, req.body));
});

router.delete('/users/:userId/notification-assignments/:notificationId', requireSession, async (req, res) => {
    res.json(await service.unassign(req.user, req.traccarAuth, req.params.userId, req.params.notificationId));
});

module.exports = router;
