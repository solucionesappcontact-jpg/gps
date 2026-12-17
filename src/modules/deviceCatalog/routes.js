const express = require('express');
const service = require('./service');
const { requireSession, requireAdmin } = require('../../middleware/auth');
const { HttpError } = require('../../utils/http');

// Puertos de dispositivos y plantillas de activación.
// Leer: administrador y gerentes (los que agregan equipos). Cambiar: solo el administrador.
const router = express.Router();

const requireManagerOrAdmin = (req, res, next) => {
    if (!req.user?.administrator && Number(req.user?.userLimit || 0) === 0) {
        throw new HttpError(403, 'Solo administradores y gerentes');
    }
    next();
};

const reader = [requireSession, requireManagerOrAdmin];
const writer = [requireSession, requireAdmin];

router.get('/device-catalog/search', ...reader, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.search(req.query.q));
});

// Modelos de un protocolo: ?protocol=jt808 (lista con búsqueda del Dispositivo).
router.get('/device-catalog/models', ...reader, (req, res) => {
    res.json(service.models(req.query.protocol));
});

router.get('/device-catalog/ports', ...reader, (req, res) => {
    res.json(service.ports());
});

router.get('/device-catalog/settings', ...reader, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.settings());
});

router.put('/device-catalog/settings', ...writer, (req, res) => {
    res.json(service.saveSettings(req.body, req.user));
});

router.get('/device-catalog/activation', ...reader, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.list());
});

// Vuelve a crear las plantillas de fábrica borradas.
router.post('/device-catalog/activation/restore-missing', ...writer, (req, res) => {
    res.json(service.restoreMissing(req.user));
});

router.get('/device-catalog/activation/:id', ...reader, (req, res) => {
    res.json(service.get(req.params.id));
});

router.post('/device-catalog/activation', ...writer, (req, res) => {
    res.status(201).json(service.create(req.body, req.user));
});

router.put('/device-catalog/activation/:id', ...writer, (req, res) => {
    res.json(service.update(req.params.id, req.body, req.user));
});

router.post('/device-catalog/activation/:id/restore', ...writer, (req, res) => {
    res.json(service.restore(req.params.id, req.user));
});

router.delete('/device-catalog/activation/:id', ...writer, (req, res) => {
    res.json(service.remove(req.params.id));
});

module.exports = router;
