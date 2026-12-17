const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// La app avisa "estoy abierta". body: { client: 'web' | 'mobile-web' | 'app' }
router.post('/activity/ping', requireSession, (req, res) => {
    res.json(
        service.ping(req.user, {
            client: req.body?.client,
            userAgent: req.headers['user-agent'],
            ip: req.ip,
        }),
    );
});

// Último acceso de los usuarios que puedes ver.
router.get('/activity/users', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.list(req.user, req.traccarAuth));
});

module.exports = router;
