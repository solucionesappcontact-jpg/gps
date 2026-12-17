const express = require('express');
const service = require('./service');
const cloud = require('./cloud');
const talk = require('./talk');
const { requireSession, requireAdmin } = require('../../middleware/auth');
const { isManager } = require('../../utils/roles');
const { HttpError } = require('../../utils/http');
const { requireModule } = require('../access/service');

// Usuarios con el módulo Video apagado no pueden pedir video.
const videoOn = requireModule('video');
// Configuración de video: administrador, o gerente con el módulo Video.
const videoAdmin = (req, res, next) => {
    if (req.user?.administrator) return next();
    if (!isManager(req.user)) throw new HttpError(403, 'Solo el administrador o un gerente puede hacer esto');
    return videoOn(req, res, next);
};

const router = express.Router();
const noStore = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
};

// Estado general (¿está listo el video en este servidor?).
router.get('/video/config', requireSession, noStore, (req, res) => res.json(service.publicConfig()));

// Cámara de un vehículo: canales, perfil, si tiene lista de grabaciones…
router.get('/video/devices/:id', requireSession, videoOn, noStore, async (req, res) => res.json(await service.deviceInfo(req, req.params.id)));

// Nube (lo que grabó este servidor): tramos, lista HLS, bloques y descarga.
router.get('/video/devices/:id/cloud', requireSession, videoOn, noStore, async (req, res) => res.json(await cloud.info(req, req.params.id, req.query)));
router.get('/video/devices/:id/cloud/index.m3u8', requireSession, videoOn, noStore, async (req, res) => {
    res.type('application/vnd.apple.mpegurl').send(await cloud.playlist(req, req.params.id, req.query));
});
router.get('/video/devices/:id/cloud/segment/:block.ts', requireSession, videoOn, async (req, res) => {
    const file = await cloud.segment(req, req.params.id, req.params.block);
    res.set('Cache-Control', 'private, max-age=86400');
    res.type('video/mp2t');
    res.sendFile(file);
});
router.get('/video/devices/:id/cloud/download', requireSession, videoOn, async (req, res) => cloud.download(req, res, req.params.id, req.query));

// En vivo: { channel, stream: 'sub'|'main' }
router.post('/video/devices/:id/live', requireSession, videoOn, noStore, async (req, res) => res.json(await service.startLive(req, req.params.id, req.body)));

// Despertar la cámara dormida por SMS (WAKEUPxx) y activar en ella el
// «despertar manual» (parámetro 0x007C; solo cámaras por la pasarela).
router.post('/video/devices/:id/wake', requireSession, videoOn, noStore, async (req, res) => res.json(await service.wakeDevice(req, req.params.id)));
// Comando de texto (como SMS) por GPRS: va como mensaje JT808 0x8300.
router.post('/video/devices/:id/text', requireSession, noStore, async (req, res) => res.json(await service.sendText(req, req.params.id, req.body)));
// Comandos de configuración del perfil (uno tras otro, como comando de texto).
router.post('/video/devices/:id/setup', requireSession, noStore, async (req, res) => res.json(await service.sendSetup(req, req.params.id)));
router.post('/video/devices/:id/wake-mode', requireSession, requireAdmin, videoOn, noStore, async (req, res) => res.json(await service.enableWakeMode(req, req.params.id)));

// Conversar con la cámara: abrir, estado, micrófono (PCM 16 bits 8 kHz),
// escuchar a la cámara (mismo formato, en partes) y terminar.
router.post('/video/devices/:id/talk', requireSession, videoOn, noStore, async (req, res) => res.json(await talk.start(req, req.params.id)));
router.get('/video/talk/:sid', requireSession, videoOn, noStore, async (req, res) => res.json(await talk.status(req, req.params.sid)));
router.post('/video/talk/:sid/audio', requireSession, videoOn, noStore, express.raw({ type: 'application/octet-stream', limit: '256kb' }), async (req, res) =>
    res.json(await talk.audio(req, req.params.sid, req.body)));
router.get('/video/talk/:sid/listen', requireSession, videoOn, async (req, res) => talk.listen(req, res, req.params.sid));
router.delete('/video/talk/:sid', requireSession, videoOn, noStore, async (req, res) => res.json(await talk.stop(req, req.params.sid)));

// Lista de grabaciones de la memoria: ?from=&to=&channel=
router.get('/video/devices/:id/files', requireSession, videoOn, noStore, async (req, res) => res.json(await service.listFiles(req, req.params.id, req.query)));

// Reproducir lo grabado: { channel, from, to }
router.post('/video/devices/:id/playback', requireSession, videoOn, noStore, async (req, res) => res.json(await service.startPlayback(req, req.params.id, req.body)));

// Latido del reproductor (cada 10 s), control de la grabación y cerrar.
router.get('/video/sessions/:sid', requireSession, videoOn, noStore, async (req, res) => res.json(await service.keepalive(req, req.params.sid)));
router.post('/video/sessions/:sid/keepalive', requireSession, videoOn, noStore, async (req, res) => res.json(await service.keepalive(req, req.params.sid)));
router.post('/video/sessions/:sid/control', requireSession, videoOn, noStore, async (req, res) => res.json(await service.control(req, req.params.sid, req.body)));
router.delete('/video/sessions/:sid', requireSession, videoOn, noStore, async (req, res) => res.json(await service.leave(req, req.params.sid)));

// Archivos HLS: el token de la URL es el permiso (dura 1 minuto sin latido).
// Si el archivo todavía no existe (o ffmpeg ya lo borró): 404, sin revisar el disco antes.
router.get('/video/hls/:sid/:token/:file', (req, res, next) => {
    const file = service.hls(req.params.sid, req.params.token, req.params.file);
    const playlist = file.endsWith('.m3u8');
    res.set('Cache-Control', playlist ? 'no-store' : 'private, max-age=60');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(playlist ? 'application/vnd.apple.mpegurl' : 'video/mp2t');
    res.sendFile(file, (error) => {
        if (!error || res.headersSent) return;
        res.set('Cache-Control', 'no-store');
        next(error.code === 'ENOENT' || error.status === 404 ? new HttpError(404, 'Todavía no hay video') : error);
    });
});

// Perfiles para elegir en Dispositivo → «Perfil de video» (solo nombres y
// patrones). ?deviceId= da los que tocan a ese vehículo (los de su gerente).
router.get('/video/profiles/list', requireSession, noStore, async (req, res) => res.json(await service.profileList(req)));

// Configuración → Video y cámaras: el administrador (todo el servidor) o un
// gerente con el módulo Video (sus perfiles y sus cámaras).
router.get('/video/status', requireSession, videoAdmin, noStore, async (req, res) => res.json(await service.status(req)));
router.get('/video/profiles', requireSession, videoAdmin, noStore, (req, res) => res.json(service.getProfiles(req)));
router.put('/video/profiles', requireSession, videoAdmin, (req, res) => res.json(service.saveProfiles(req, req.body)));

// Administrador: SMS para despertar cámaras (vía y pasarela), con prueba.
router.get('/video/wake-sms', requireSession, requireAdmin, noStore, (req, res) => res.json(service.wakeSmsView()));
router.put('/video/wake-sms', requireSession, requireAdmin, (req, res) => res.json(service.saveWakeSms(req.body, req.user)));
router.post('/video/wake-sms/test', requireSession, requireAdmin, async (req, res) => res.json(await service.wakeSmsTest(req.body)));

module.exports = router;
