const express = require('express');
const settings = require('./settings');
const ai = require('./ai');
const reports = require('./reports');
const { requireSession, requireAdmin } = require('../../middleware/auth');

const router = express.Router();

// Configuración → Asistente (solo administrador).
router.get('/assistant/settings', requireSession, requireAdmin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(settings.view());
});

router.put('/assistant/settings', requireSession, requireAdmin, (req, res) => {
    res.json(settings.save(req.body || {}));
});

// Prueba la clave de la IA con una llamada mínima.
router.post('/assistant/ai/test', requireSession, requireAdmin, async (req, res) => {
    if (!settings.apiKey()) return res.status(400).json({ error: 'Primero guarda la clave de API' });
    try {
        res.json(await ai.test());
    } catch (error) {
        res.status(400).json({ error: `La IA respondió con error: ${String(error.message).slice(0, 200)}` });
    }
});

// Descarga del reporte que armó el bot (botón del chat). El token es secreto
// (128 bits) y el archivo vence a los 7 días, como el enlace de los reportes
// programados; así también abre en la app del celular.
router.get('/assistant/files/:token', (req, res) => {
    const file = reports.fileByToken(req.params.token);
    if (!file) return res.status(404).json({ error: 'El reporte ya no está disponible (se guardan 7 días). Pídeselo de nuevo al asistente.' });
    res.set('Cache-Control', 'private, no-store');
    return res.download(file.path, file.name);
});

module.exports = router;
