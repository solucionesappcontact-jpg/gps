const express = require('express');
const service = require('./service');
const branding = require('../branding/service');
const { requireSession, requireAdmin } = require('../../middleware/auth');
const { HttpError } = require('../../utils/http');
const channels = require('./channels');
const membership = require('./membership');
const mailer = require('../templates/mailer');
const outboxChannels = require('../../outbox/channels');
const { parseChatIds } = require('../../utils/format');

const router = express.Router();

// ---------- Administrador: enlace y dominio de cada gerente ----------

router.get('/tenants', requireSession, requireAdmin, (req, res) => {
    res.json(service.list());
});

// body: { slug?: "mi-empresa", domain?: "rastreo.empresa.com" | "" }
router.put('/tenants/:managerId', requireSession, requireAdmin, async (req, res) => {
    res.json(await service.adminSave(req.params.managerId, req.body));
});

// Quita el enlace/dominio y la marca propia del gerente (no borra el usuario).
router.delete('/tenants/:managerId', requireSession, requireAdmin, (req, res) => {
    service.remove(req.params.managerId);
    branding.removeTenant(req.params.managerId);
    res.status(204).end();
});

// ---------- Gerente: su empresa y su marca ----------

const requireManager = (req, res, next) => {
    if (!service.isManager(req.user)) {
        throw new HttpError(403, 'Solo los gerentes tienen «Mi empresa»');
    }
    req.tenant = service.ensureFor(req.user);
    next();
};

router.get('/tenant/me', requireSession, requireManager, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ tenant: req.tenant, branding: { ...branding.effective(req.user.id), tenant: req.tenant } });
});

const target = (req) => branding.tenantTarget(req.user.id);
const withTenant = (req, data) => ({ ...data, tenant: req.tenant });

router.put('/tenant/me/branding', requireSession, requireManager, (req, res) => {
    res.json(withTenant(req, branding.update(req.body, req.user, target(req))));
});

router.post('/tenant/me/branding/assets/:slot', requireSession, requireManager, (req, res) => {
    res.json(withTenant(req, branding.uploadAsset(req.params.slot, req.body?.dataUrl, req.user, target(req))));
});

router.delete('/tenant/me/branding/assets/:slot', requireSession, requireManager, (req, res) => {
    res.json(withTenant(req, branding.deleteAsset(req.params.slot, req.user, target(req))));
});

// ---------- Gerente: sus propios canales (Telegram, WhatsApp, correo) ----------
// Se usan para las alertas que envía platform-api a él y a sus usuarios.
// Las alertas nativas de Traccar de su cuenta solo salen por Web y Push.

router.get('/tenant/me/channels', requireSession, requireManager, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(channels.view(req.user.id));
});

router.put('/tenant/me/channels/:channel', requireSession, requireManager, (req, res) => {
    res.json(channels.save(req.user.id, req.params.channel, req.body || {}));
});

router.delete('/tenant/me/channels/:channel', requireSession, requireManager, (req, res) => {
    res.json(channels.remove(req.user.id, req.params.channel));
});

// Prueba: envía un mensaje al propio gerente con su canal.
router.post('/tenant/me/channels/:channel/test', requireSession, requireManager, async (req, res) => {
    const { channel } = req.params;
    const tenant = req.user.id;
    if (!channels.active(tenant, channel)) throw new HttpError(409, 'Activa y guarda el canal antes de probarlo');
    const text = `✅ Prueba de ${req.tenant?.slug || req.user.name || 'tu empresa'}: este canal ya envía tus alertas.`;
    try {
        if (channel === 'telegram') {
            const [chatId] = parseChatIds(req.user.attributes?.telegramChatId);
            if (!chatId) throw new HttpError(400, 'Tu usuario no tiene «ID de chat de Telegram» (Cuenta → Notificaciones)');
            await outboxChannels.telegram.send(chatId, { text, tenant });
            return res.json({ ok: true, to: chatId });
        }
        if (channel === 'whatsapp') {
            // Al número que escriba (o al teléfono de su cuenta).
            const phone = String(req.body?.phone || req.user.phone || '').replace(/[^\d+]/g, '');
            if (phone.replace(/\D/g, '').length < 7) throw new HttpError(400, 'Escribe un número válido (ej. 593991234567)');
            await outboxChannels.whatsapp.send(phone, { text, tenant });
            return res.json({ ok: true, to: phone });
        }
        if (channel === 'email') {
            if (!mailer.validEmail(req.user.email)) throw new HttpError(400, 'Tu usuario no tiene un correo válido');
            await mailer.send({ to: req.user.email, subject: 'Prueba de correo', text, html: `<p>${text}</p>`, tenant });
            return res.json({ ok: true, to: req.user.email });
        }
    } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(502, `No se pudo enviar: ${String(error.message).slice(0, 200)}`);
    }
    throw new HttpError(404, 'Canal desconocido');
});

// Canales que se ofrecen en las alertas nativas de Traccar de este usuario:
// gerentes y sus usuarios solo Web y Push (el resto usa los del servidor).
router.get('/delivery/native-channels', requireSession, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.user.administrator) return res.json({ restricted: false, allowed: null });
    const managerId = membership.isManager(req.user) ? req.user.id : await membership.managerOfAsync(req.user.id).catch(() => null);
    if (!managerId) return res.json({ restricted: false, allowed: null });
    return res.json({ restricted: true, allowed: ['web', 'firebase'] });
});

module.exports = router;
