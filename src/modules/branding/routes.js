const express = require('express');
const service = require('./service');
const tenants = require('../tenants/service');
const { requireSession, requireAdmin, sessionUser } = require('../../middleware/auth');

const router = express.Router();

// Marca que corresponde a quien pregunta (ver tenants/service.js → resolve):
// la del gerente (por sesión, dominio propio o enlace ?t=slug) o la principal.
const resolveBranding = async (req) => {
    const user = await sessionUser(req).catch(() => null);
    const tenant = await tenants.resolve(req, user).catch(() => null);
    return { ...service.effective(tenant?.managerId), tenant: tenant || null };
};

// Público: la pantalla de login lo necesita antes de iniciar sesión.
router.get('/branding', async (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.set('Vary', 'Cookie, Host');
    res.json(await resolveBranding(req));
});

// Ficha de la app instalable (PWA): nombre, color e íconos de la marca.
// index.html la enlaza como /platform-api/manifest.webmanifest.
router.get('/manifest.webmanifest', async (req, res) => {
    const brand = await resolveBranding(req);
    const asset = (relative) => (relative ? `/platform-api/${relative}` : null);
    const name = brand.appName || 'Velozatech';
    const icons = [
        { src: asset(brand.pwa?.icon192) || '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
        { src: asset(brand.pwa?.icon512) || '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
        {
            src: asset(brand.pwa?.maskable) || asset(brand.pwa?.icon512) || '/maskable-icon-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
        },
    ];
    // Con enlace /e/slug (sin dominio propio) la app instalada abre ese enlace.
    const viaSlug = brand.tenant && !req.headers.cookie && req.query.t;
    res.set('Cache-Control', 'no-cache');
    res.set('Content-Type', 'application/manifest+json; charset=utf-8');
    res.send(
        JSON.stringify({
            id: viaSlug ? `/e/${brand.tenant.slug}` : '/',
            name,
            short_name: name.length > 12 ? name.slice(0, 12) : name,
            start_url: viaSlug ? `/e/${brand.tenant.slug}` : '/',
            scope: '/',
            display: 'standalone',
            background_color: '#06111f',
            theme_color: brand.colors?.primary || '#06111f',
            icons,
        }),
    );
});

// Colores, nombre y contacto. Solo administrador.
router.put('/branding', requireSession, requireAdmin, (req, res) => {
    res.json(service.update(req.body, req.user));
});

// Subir una imagen: { dataUrl: "data:image/png;base64,..." }
router.post('/branding/assets/:slot', requireSession, requireAdmin, (req, res) => {
    res.json(service.uploadAsset(req.params.slot, req.body?.dataUrl, req.user));
});

// Quitar una imagen (vuelve a la de fábrica).
router.delete('/branding/assets/:slot', requireSession, requireAdmin, (req, res) => {
    res.json(service.deleteAsset(req.params.slot, req.user));
});

module.exports = router;
