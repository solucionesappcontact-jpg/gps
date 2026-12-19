const express = require('express');
const { requireSession, requireManager } = require('../../middleware/auth');
const { HttpError, toId } = require('../../utils/http');
const crypto = require('crypto');
const config = require('../../config/env');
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

// ---------- Integración con otra plataforma (solo lectura) ----------
// Otra plataforma (p. ej. Ruta, la de la empresa de transporte) consulta el estado de
// sus manifiestos con la llave RNDC_INTEGRATION_KEY en la cabecera X-Integration-Key.
// Nunca devuelve credenciales y no permite cambiar nada.
function requireIntegrationKey(req, res, next) {
    const expected = config.rndc.integrationKey;
    if (!expected || expected.length < 16) throw new HttpError(503, 'RNDC_INTEGRATION_KEY no está configurada (mínimo 16 caracteres)');
    const received = String(req.headers['x-integration-key'] || '');
    const a = crypto.createHash('sha256').update(received).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    if (!crypto.timingSafeEqual(a, b)) throw new HttpError(401, 'Llave de integración inválida');
    next();
}

// ?managerId=N (obligatorio: la empresa dueña en el GPS) &radicado=… &plate=… &status=…
router.get('/integration/rndc/manifests', requireIntegrationKey, (req, res) => {
    const managerId = Number(req.query.managerId);
    if (!Number.isInteger(managerId) || managerId < 0) throw new HttpError(400, 'managerId es obligatorio');
    if (!req.query.radicado && !req.query.plate && !req.query.status) {
        throw new HttpError(400, 'Indica radicado, plate o status para filtrar');
    }
    res.set('Cache-Control', 'no-store');
    res.json(service.listManifests({
        managerId,
        radicado: req.query.radicado ? String(req.query.radicado) : null,
        plate: req.query.plate ? String(req.query.plate) : null,
        status: req.query.status ? String(req.query.status) : null,
    }).map((m) => ({
        ...m,
        // Sin datos internos: solo lo que la otra plataforma necesita mostrar.
        events: m.events.map(({ id, pointId, kind, status, attempts, lastError, sentAt }) => ({ id, pointId, kind, status, attempts, lastError, sentAt })),
    })));
});

module.exports = router;
