const express = require('express');
const db = require('../../database/database');
const traccar = require('../../integrations/traccar');
const outbox = require('../../outbox/outbox');
const { requireSession, requireAdmin } = require('../../middleware/auth');

const router = express.Router();

// Público: sirve para saber si la API está viva (monitoreo, pm2, etc.)
router.get('/health', async (req, res) => {
    let database = false;
    try {
        database = db.prepare('SELECT 1 AS ok').get().ok === 1;
    } catch {
        database = false;
    }
    const traccarOk = await traccar.ping().catch(() => false);
    const ok = database && traccarOk;
    res.status(ok ? 200 : 503).json({ estado: ok ? 'ok' : 'con problemas', database, traccar: traccarOk });
});

// Solo administrador: últimos envíos de la cola (para revisar si Telegram falló).
router.get('/admin/outbox', requireSession, requireAdmin, (req, res) => {
    res.json(outbox.list(req.query.status || null));
});

module.exports = router;
