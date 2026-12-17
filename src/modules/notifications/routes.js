const express = require('express');
const controller = require('./controller');
const { requireSession, requireAdmin } = require('../../middleware/auth');

const router = express.Router();

// El usuario sale de la sesión de Traccar: ya no se acepta ?userId=
router.get('/notifications', requireSession, controller.list);
router.patch('/notifications/:id/read', requireSession, controller.markAsRead);
router.post('/notifications', requireSession, requireAdmin, controller.create);

module.exports = router;
