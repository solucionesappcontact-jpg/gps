const express = require('express');
const service = require('./service');
const { requireSession, requireManager } = require('../../middleware/auth');

const router = express.Router();

// Canales configurados en el servidor (para mostrar cuáles se pueden usar).
router.get('/announcements/channels', requireSession, requireManager, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.availableChannels());
});

// Enviar un anuncio: { title, message, users: [ids] | all: true, channels, urgent }
// El gerente solo puede enviar a sus propios usuarios.
router.post('/announcements', requireSession, requireManager, async (req, res) => {
    res.status(201).json(await service.send(req.body, req.user));
});

// Reporte «Avisos enviados»: ?from=&to= (el administrador ve todos; el gerente, los suyos).
router.get('/announcements/log', requireSession, requireManager, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.log(req.user, req.query));
});

module.exports = router;
