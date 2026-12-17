const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// La web registra un comando que acaba de enviar a Traccar.
// body: { deviceId, type, description, source: control|custom|saved|settings|video, client: web|mobile-web|app }
router.post('/command-log', requireSession, async (req, res) => {
    res.status(201).json(await service.record(req.user, req.traccarAuth, req.body, { ip: req.ip, userAgent: req.headers['user-agent'] }));
});

// Reporte «Comandos enviados»: ?from=&to=&userId=&deviceId=
router.get('/command-log', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.list(req.user, req.traccarAuth, req.query));
});

// Usuarios por los que se puede filtrar.
router.get('/command-log/users', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.users(req.user, req.traccarAuth));
});

module.exports = router;
