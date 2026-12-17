const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

router.get('/devices/:id/photo', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.get(req.traccarAuth, req.params.id));
});

// { dataUrl: "data:image/jpeg;base64,..." }
router.post('/devices/:id/photo', requireSession, async (req, res) => {
    res.json(await service.upload(req.traccarAuth, req.user, req.params.id, req.body?.dataUrl));
});

router.delete('/devices/:id/photo', requireSession, async (req, res) => {
    res.json(await service.destroy(req.traccarAuth, req.user, req.params.id));
});

module.exports = router;
