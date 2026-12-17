const express = require('express');
const service = require('./service');
const traccar = require('../../integrations/traccar');
const channelConfig = require('../../integrations/channelConfig');
const { deliver } = require('../delivery/service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

// Aviso al celular (Push) cuando llega un mensaje, si Push está activo.
const notifyPush = (toUserId, from, text) => {
    if (!channelConfig.enabledChannels().push) return;
    traccar.getUser(toUserId)
        .then((user) => deliver({
            users: [user],
            channels: ['push'],
            title: `Mensaje de ${from.name || 'un usuario'}`,
            message: text.length > 140 ? `${text.slice(0, 137)}…` : text,
            type: 'message',
            createdBy: from.id,
        }))
        .catch((error) => console.warn('[MENSAJES] No se pudo enviar el aviso push:', error.message));
};

router.get('/messages/contacts', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.contacts(req.user));
});

router.get('/messages/unread', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.unread(req.user));
});

router.get('/messages/thread/:userId', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.thread(req.user, req.params.userId, req.query.after, req.traccarAuth));
});

router.post('/messages/thread/:userId', requireSession, async (req, res) => {
    res.status(201).json(await service.send(req.user, req.params.userId, req.body?.body, notifyPush, { option: req.body?.option, auth: req.traccarAuth }));
});

module.exports = router;
