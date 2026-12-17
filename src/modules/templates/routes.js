const express = require('express');
const service = require('./service');
const { requireSession, requireAdmin } = require('../../middleware/auth');
const membership = require('../tenants/membership');
const { HttpError } = require('../../utils/http');

const router = express.Router();
const KINDS = /^(email|short|command|route)$/;

// ---------- Públicas ----------
// La web pregunta si el correo está activo (Compartir, recuperar contraseña).
router.get('/templates/status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.status());
});

// Recuperar contraseña (siempre responde igual: no revela si el correo existe).
router.post('/password/forgot', async (req, res) => {
    res.json(await service.forgot(req.body?.email, req));
});
router.get('/password/check', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.checkToken(req.query.token));
});
router.post('/password/reset', async (req, res) => {
    res.json(await service.resetPassword(req.body || {}, req));
});

// Bienvenida después de registrarse desde el inicio de sesión.
router.post('/templates/send/registered', async (req, res) => {
    res.json(await service.sendRegistered(req.body || {}, req));
});

// ---------- Con sesión ----------
router.post('/templates/send/account-created', requireSession, async (req, res) => {
    res.json(await service.sendAccountCreated(req.body || {}, req));
});
router.post('/templates/send/share', requireSession, async (req, res) => {
    res.json(await service.sendShare(req.body || {}, req));
});

// ---------- Administrador y gerentes ----------
// El administrador edita las plantillas generales; un gerente, las suyas
// (se usan para él y sus usuarios, con su marca). req.templateScope:
// null = generales, id del gerente = las del gerente.
const requireTemplateEditor = (req, res, next) => {
    if (req.user?.administrator) req.templateScope = null;
    else if (membership.isManager(req.user)) req.templateScope = req.user.id;
    else throw new HttpError(403, 'Solo el administrador o un gerente editan plantillas');
    next();
};

router.get('/templates', requireSession, requireTemplateEditor, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.view(req, req.templateScope));
});
router.put('/templates/settings', requireSession, requireAdmin, (req, res) => {
    res.json(service.saveSettings(req.body, req.user));
});
router.post('/templates/expiry/run', requireSession, requireAdmin, async (req, res) => {
    res.json(await service.runExpiryAndSave('manual'));
});
router.post('/templates/:kind/:id/preview', requireSession, requireTemplateEditor, (req, res, next) => {
    if (!KINDS.test(req.params.kind)) return next();
    return res.json(service.preview(req.params.kind, req.params.id, req.body || {}, req, req.templateScope));
});
router.post('/templates/email/:id/test', requireSession, requireTemplateEditor, async (req, res) => {
    res.json(await service.testEmail(req.params.id, req.body || {}, req, req.templateScope));
});
router.put('/templates/:kind/:id', requireSession, requireTemplateEditor, (req, res, next) => {
    if (!KINDS.test(req.params.kind)) return next();
    return res.json(service.save(req.params.kind, req.params.id, req.body || {}, req.user, req.templateScope));
});
router.delete('/templates/:kind/:id', requireSession, requireTemplateEditor, (req, res, next) => {
    if (!KINDS.test(req.params.kind)) return next();
    return res.json(service.restore(req.params.kind, req.params.id, req.templateScope));
});

module.exports = router;
