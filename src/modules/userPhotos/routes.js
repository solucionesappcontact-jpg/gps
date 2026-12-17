const express = require('express');
const service = require('./service');
const { requireSession } = require('../../middleware/auth');

const router = express.Router();

router.get('/users/me/photo', requireSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.get(req.user));
});

// { dataUrl: "data:image/jpeg;base64,..." }
router.post('/users/me/photo', requireSession, async (req, res) => {
    res.json(await service.upload(req.user, req.body?.dataUrl));
});

router.delete('/users/me/photo', requireSession, (req, res) => {
    res.json(service.destroy(req.user));
});

module.exports = router;
