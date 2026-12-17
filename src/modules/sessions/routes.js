const express = require('express');
const service = require('./service');
const { requireSession, requireAdmin } = require('../../middleware/auth');

const router = express.Router();

// La web pregunta si su sesión sigue válida (y la renueva). Sin
// requireSession: también debe responder a usuarios deshabilitados.
router.get('/auth/check', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.check(req, res));
});

// Avisar que cambió la contraseña de un usuario (cierra sus otras sesiones).
router.post('/auth/password-changed', requireSession, async (req, res) => {
    res.json(await service.passwordChanged(req.user, req.traccarAuth, req.body));
});

// Contraseña cambiada con el enlace de Traccar (sin sesión).
router.post('/auth/password-reset-done', async (req, res) => {
    res.json(await service.passwordResetDone(req, req.body));
});

// Configuración → Servidor → Permisos y seguridad → Sesiones.
router.get('/sessions/settings', requireSession, requireAdmin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.settings());
});

router.put('/sessions/settings', requireSession, requireAdmin, (req, res) => {
    res.json(service.saveSettings(req.body, req.user));
});

module.exports = router;
