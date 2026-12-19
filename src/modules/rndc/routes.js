const express = require('express');
const { requireSession, requireManager } = require('../../middleware/auth');
const { HttpError, toId } = require('../../utils/http');
const roles = require('../../utils/roles');
const service = require('./service');

// ===================================================================
// RUTAS DEL RNDC (tiempos logísticos)
// ===================================================================
// Cada gerente administra la cuenta del RNDC de su empresa; el administrador
// ve y administra todas (cuenta general = 0, o ?managerId=N).
// ===================================================================

const router = express.Router();
const guard = [requireSession, requireManager];

// Cuenta sobre la que se actúa. El gerente: la suya. El administrador: la indicada o la general (0).
const accountOf = (req) => {
    if (roles.isAdmin(req.user)) {
        const raw = req.query.managerId ?? req.body?.managerId;
        return raw === undefined || raw === '' ? 0 : Number(raw);
    }
    return req.user.id;
};

// Filtro de listas: el gerente solo ve lo suyo; el administrador todo (o ?managerId=N).
const filterOf = (req) => {
    if (!roles.isAdmin(req.user)) return req.user.id;
    return req.query.managerId === undefined || req.query.managerId === '' ? null : Number(req.query.managerId);
};

router.get('/rndc/account', ...guard, (req, res) => {
    res.json(service.viewAccount(accountOf(req)));
});

router.put('/rndc/account', ...guard, (req, res) => {
    const { enabled, environment, username, password, nit, radiusM, minDwellMinutes, autoNovelties } = req.body || {};
    res.json(service.saveAccount(accountOf(req), { enabled, environment, username, password, nit, radiusM, minDwellMinutes, autoNovelties }));
});

router.delete('/rndc/account', ...guard, (req, res) => {
    service.removeAccount(accountOf(req));
    res.status(204).end();
});

// Consulta ahora los manifiestos (sirve también para probar las credenciales).
router.post('/rndc/poll', ...guard, async (req, res) => {
    res.json(await service.pollAccount(accountOf(req), { all: req.body?.all === true }));
});

router.get('/rndc/manifests', ...guard, (req, res) => {
    res.json(service.listManifests({ managerId: filterOf(req), status: req.query.status || null }));
});

router.get('/rndc/events', ...guard, (req, res) => {
    res.json(service.listEvents({ managerId: filterOf(req), status: req.query.status || null }));
});

router.post('/rndc/events/:id/retry', ...guard, (req, res) => {
    service.retryEvent(toId(req.params.id), filterOf(req));
    res.status(204).end();
});

router.post('/rndc/events/:id/annul', ...guard, (req, res) => {
    res.status(201).json({ id: service.annulRmm(toId(req.params.id), filterOf(req), req.body?.observaciones) });
});

router.post('/rndc/manifests/:id/novelty', ...guard, (req, res) => {
    res.status(201).json({ id: service.manualNovelty(toId(req.params.id), filterOf(req), { code: req.body?.codnovedad, pointCode: req.body?.codpuntocontrol }) });
});

router.post('/rndc/points/:id/report', ...guard, (req, res) => {
    const { arrivedAt, departedAt, noExit } = req.body || {};
    if (!arrivedAt) throw new HttpError(400, 'Indica la hora de llegada (arrivedAt)');
    res.status(201).json({ id: service.manualReport(toId(req.params.id), filterOf(req), { arrivedAt, departedAt, noExit: noExit === true }) });
});

module.exports = router;
