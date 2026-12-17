const fs = require('fs');
const express = require('express');
const service = require('./service');
const { requireSession, requireAdmin } = require('../../middleware/auth');

const router = express.Router();
const admin = [requireSession, requireAdmin];

// Estado completo: ajustes, archivos, base de datos, Drive y hora del servidor.
// ?refresh=1 vuelve a medir la base; ?base= dirección de la API vista por la web.
router.get('/backups', ...admin, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await service.view(req, { refresh: req.query.refresh === '1', base: req.query.base }));
});

// body: { retention: { enabled, days }, schedule: { type, periodDays, hour, keep } }
router.put('/backups/settings', ...admin, async (req, res) => {
    await service.saveSettings(req.body || {});
    res.json(await service.view(req, { base: req.query.base }));
});

// Crea un respaldo ahora (en segundo plano). Consultar GET /backups/jobs/:id.
router.post('/backups/run', ...admin, (req, res) => {
    const { job } = service.runBackup(req.user, 'manual');
    res.status(202).json({ job });
});

// Borra ya el historial antiguo (según los días guardados).
router.post('/backups/cleanup', ...admin, (req, res) => {
    const { job } = service.runCleanup(req.user, 'manual');
    res.status(202).json({ job });
});

router.get('/backups/jobs/:id', ...admin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.job(req.params.id));
});

// Descarga (enlace normal: viaja la cookie de sesión de Traccar).
router.get('/backups/files/:name/download', ...admin, (req, res) => {
    const file = service.filePath(req.params.name);
    res.set('Content-Type', 'application/gzip');
    res.set('Content-Length', String(fs.statSync(file).size));
    res.set('Content-Disposition', `attachment; filename="${req.params.name}"`);
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
});

router.delete('/backups/files/:name', ...admin, (req, res) => {
    res.json(service.deleteFile(req.params.name));
});

// ---------- Restaurar y subir ----------
// body: { files: [nombres], confirm: 'RESTAURAR' }. En segundo plano:
// consultar GET /backups/restore (la API puede reiniciarse a la mitad).
router.post('/backups/restore', ...admin, async (req, res) => {
    res.status(202).json(await service.runRestore(req.user, req.body || {}));
});

router.get('/backups/restore', ...admin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.restoreStatus());
});

router.delete('/backups/restore', ...admin, (req, res) => {
    res.json(service.dismissRestore());
});

// Subir un respaldo en partes de hasta 8 MB (cuerpo binario).
// ?id=&index=&total=&name=
router.post('/backups/upload', ...admin, express.raw({ type: 'application/octet-stream', limit: '12mb' }), async (req, res) => {
    res.json(await service.uploadChunk(req.query, req.body));
});

// ---------- Google Drive ----------
// body: { clientId, clientSecret, upload }
router.put('/backups/drive', ...admin, (req, res) => {
    service.saveDrive(req.body || {});
    res.json(service.driveView(req, req.query.base));
});

// Dirección de Google para dar permiso (se abre en una ventana nueva).
router.get('/backups/drive/auth', ...admin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(service.driveAuth(req, req.query.base));
});

// Google vuelve aquí. Sin sesión: lo protege el "state" de un solo uso.
router.get('/backups/drive/callback', async (req, res) => {
    const { status, html } = await service.driveCallback(req.query);
    res.set('Cache-Control', 'no-store');
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.status(status).send(html);
});

router.post('/backups/drive/disconnect', ...admin, async (req, res) => {
    await service.driveDisconnect();
    res.json(service.driveView(req, req.query.base));
});

module.exports = router;
