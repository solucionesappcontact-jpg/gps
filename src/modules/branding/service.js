const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../../database/database');
const config = require('../../config/env');
const { HttpError } = require('../../utils/http');

// ===================================================================
// MARCA (branding)
// ===================================================================
// Hay dos niveles:
//  - Marca principal: la edita el administrador (clave "branding").
//  - Marca de un gerente: solo lo que el gerente cambió
//    (clave "branding:tenant:<id del gerente>"). Lo que deja vacío se toma
//    de la marca principal. Así el gerente arranca con la marca principal
//    hasta que suba su logo y elija sus colores.
// Se guarda como JSON en la tabla settings.
// Las imágenes se guardan en uploads/branding/ con un nombre único, y en el
// JSON solo va la ruta relativa: "uploads/branding/loginLight-....png".
// El frontend le antepone la dirección de la API (/platform-api).
// ===================================================================

const KEY = 'branding';
const ASSET_DIR = path.join(config.uploadsDir, 'branding');
const PUBLIC_PREFIX = 'uploads/branding/';

// Espacio de cada imagen: dónde se guarda dentro del JSON y qué formatos acepta.
const IMAGE = ['png', 'jpg', 'webp', 'svg'];
const SLOTS = {
    loginLight: { path: ['logos', 'login', 'light'], types: IMAGE, maxMb: 2 },
    loginDark: { path: ['logos', 'login', 'dark'], types: IMAGE, maxMb: 2 },
    sidebarCollapsedLight: { path: ['logos', 'sidebarCollapsed', 'light'], types: IMAGE, maxMb: 2 },
    sidebarCollapsedDark: { path: ['logos', 'sidebarCollapsed', 'dark'], types: IMAGE, maxMb: 2 },
    sidebarExpandedLight: { path: ['logos', 'sidebarExpanded', 'light'], types: IMAGE, maxMb: 2 },
    sidebarExpandedDark: { path: ['logos', 'sidebarExpanded', 'dark'], types: IMAGE, maxMb: 2 },
    // Logo de la app en el celular (login del celular); si falta se usa el del login.
    mobileLight: { path: ['logos', 'mobile', 'light'], types: IMAGE, maxMb: 2 },
    mobileDark: { path: ['logos', 'mobile', 'dark'], types: IMAGE, maxMb: 2 },
    background: { path: ['loginBackground'], types: ['jpg', 'png', 'webp'], maxMb: 6 },
    // Fondo vertical del inicio de sesión en el celular.
    backgroundMobile: { path: ['loginBackgroundMobile'], types: ['jpg', 'png', 'webp'], maxMb: 6 },
    favicon: { path: ['favicon'], types: ['png', 'ico', 'svg'], maxMb: 0.5 },
    // Íconos de la app instalable (PWA). El navegador del admin genera los
    // tres tamaños a partir de una sola imagen.
    pwa192: { path: ['pwa', 'icon192'], types: ['png'], maxMb: 1 },
    pwa512: { path: ['pwa', 'icon512'], types: ['png'], maxMb: 1 },
    pwaMaskable: { path: ['pwa', 'maskable'], types: ['png'], maxMb: 1 },
};

const MIME = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
    'image/x-icon': 'ico',
    'image/vnd.microsoft.icon': 'ico',
};

const empty = () => ({
    appName: null,
    colors: { primary: null, secondary: null },
    logos: {
        login: { light: null, dark: null },
        sidebarCollapsed: { light: null, dark: null },
        sidebarExpanded: { light: null, dark: null },
        mobile: { light: null, dark: null },
    },
    loginBackground: null,
    loginBackgroundMobile: null,
    favicon: null,
    pwa: { icon192: null, icon512: null, maskable: null },
    contact: { whatsapp: null, website: null, facebook: null, instagram: null, youtube: null, tiktok: null },
    updatedAt: null,
});

// Encima de la marca principal pone solo lo que el gerente sí definió.
const overlay = (base, extra) => {
    const out = { ...base };
    Object.entries(extra || {}).forEach(([key, value]) => {
        if (value === null || value === undefined || value === '') return;
        out[key] =
            value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object'
                ? overlay(base[key], value)
                : value;
    });
    return out;
};

// Mezcla lo guardado sobre la estructura vacía (así siempre tiene todos los campos).
const merge = (base, extra) => {
    const out = { ...base };
    Object.entries(extra || {}).forEach(([key, value]) => {
        out[key] =
            value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object'
                ? merge(base[key], value)
                : value;
    });
    return out;
};

const selectStatement = db.prepare('SELECT value, updated_at FROM settings WHERE key = ?');
const upsertStatement = db.prepare(`
    INSERT INTO settings (key, value, updated_at, updated_by)
    VALUES (?, ?, CURRENT_TIMESTAMP, ?)
    ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by
`);

const MAIN_KEY = KEY;
const tenantKey = (managerId) => `${KEY}:tenant:${Number(managerId)}`;

// Lectura y escritura cruda de una marca (principal o de un gerente).
function read(key) {
    const row = selectStatement.get(key);
    let stored = {};
    if (row) {
        try {
            stored = JSON.parse(row.value);
        } catch {
            stored = {};
        }
    }
    const branding = merge(empty(), stored);
    branding.updatedAt = row?.updated_at || null;
    return branding;
}

function write(key, branding, userId) {
    const { updatedAt, tenant, ...data } = branding;
    upsertStatement.run(key, JSON.stringify(data), userId ?? null);
}

// Marca principal.
const get = () => read(MAIN_KEY);

// Marca que ve un gerente y sus usuarios: la principal + lo propio del gerente.
function effective(managerId) {
    const main = get();
    if (!managerId) return { ...main, tenant: null };
    const own = read(tenantKey(managerId));
    const result = overlay(main, own);
    result.updatedAt = own.updatedAt || main.updatedAt;
    return result;
}

// Destinos de edición: dónde se guarda y qué se devuelve después.
const mainTarget = () => ({ key: MAIN_KEY, result: () => get() });
const tenantTarget = (managerId) => ({ key: tenantKey(managerId), result: () => effective(managerId) });

const getAt = (obj, keys) => keys.reduce((acc, key) => (acc ? acc[key] : undefined), obj);
const setAt = (obj, keys, value) => {
    let target = obj;
    keys.slice(0, -1).forEach((key) => {
        target[key] = target[key] || {};
        target = target[key];
    });
    target[keys[keys.length - 1]] = value;
};

// ---------------------------------------------------------------
// Validaciones de texto
// ---------------------------------------------------------------
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

const cleanColor = (value, label) => {
    if (value === null || value === '' || value === undefined) return null;
    const color = String(value).trim();
    if (!HEX.test(color)) {
        throw new HttpError(400, `${label}: usa un color hexadecimal como #E53935`);
    }
    return color.toUpperCase();
};

const cleanWhatsapp = (value) => {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const digits = String(value).replace(/[\s()+-]/g, '');
    if (!/^\d{7,15}$/.test(digits)) {
        throw new HttpError(400, 'WhatsApp: escribe el número con código de país, solo dígitos (ej. 593991234567)');
    }
    return digits;
};

const cleanWebsite = (value) => {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    let url = String(value).trim();
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    try {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname.includes('.')) throw new Error();
        return parsed.toString();
    } catch {
        throw new HttpError(400, 'Sitio web: la dirección no es válida');
    }
};

// Redes sociales: acepta el enlace completo o solo el usuario (@empresa).
const SOCIAL = {
    facebook: { label: 'Facebook', hosts: ['facebook.com', 'fb.com', 'fb.me'], build: (u) => `https://www.facebook.com/${u}` },
    instagram: { label: 'Instagram', hosts: ['instagram.com', 'instagr.am'], build: (u) => `https://www.instagram.com/${u}` },
    youtube: { label: 'YouTube', hosts: ['youtube.com', 'youtu.be'], build: (u) => `https://www.youtube.com/@${u}` },
    tiktok: { label: 'TikTok', hosts: ['tiktok.com'], build: (u) => `https://www.tiktok.com/@${u}` },
};

const cleanSocial = (network, value) => {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const spec = SOCIAL[network];
    const text = String(value).trim();
    const handle = text.replace(/^@/, '');
    if (/^[A-Za-z0-9._-]{2,60}$/.test(handle) && !handle.includes('..') && !/\.(com|me|be)$/i.test(handle)) {
        return spec.build(handle);
    }
    let url = text;
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase().replace(/^(www|m|web)\./, '');
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error();
        if (!spec.hosts.some((h) => host === h || host.endsWith(`.${h}`))) throw new Error();
        parsed.protocol = 'https:';
        return parsed.toString();
    } catch {
        throw new HttpError(400, `${spec.label}: pega el enlace de tu perfil o escribe tu usuario (@empresa)`);
    }
};

const cleanName = (value) => {
    if (value === null || value === undefined || String(value).trim() === '') return null;
    const name = String(value).trim();
    if (name.length > 40) throw new HttpError(400, 'El nombre puede tener hasta 40 caracteres');
    return name;
};

// PUT: solo cambia los campos que vienen en el cuerpo.
function update(body, user, target = mainTarget()) {
    const branding = read(target.key);
    if (body && 'appName' in body) branding.appName = cleanName(body.appName);
    if (body?.colors) {
        if ('primary' in body.colors) branding.colors.primary = cleanColor(body.colors.primary, 'Color principal');
        if ('secondary' in body.colors) {
            branding.colors.secondary = cleanColor(body.colors.secondary, 'Color secundario');
        }
    }
    if (body?.contact) {
        if ('whatsapp' in body.contact) branding.contact.whatsapp = cleanWhatsapp(body.contact.whatsapp);
        if ('website' in body.contact) branding.contact.website = cleanWebsite(body.contact.website);
        Object.keys(SOCIAL).forEach((network) => {
            if (network in body.contact) branding.contact[network] = cleanSocial(network, body.contact[network]);
        });
    }
    write(target.key, branding, user.id);
    return target.result();
}

// ---------------------------------------------------------------
// Imágenes
// ---------------------------------------------------------------

// Revisa los primeros bytes: que el archivo sea de verdad lo que dice ser.
const looksLike = (ext, buffer) => {
    const hex = buffer.subarray(0, 12).toString('hex');
    switch (ext) {
        case 'png':
            return hex.startsWith('89504e470d0a1a0a');
        case 'jpg':
            return hex.startsWith('ffd8ff');
        case 'webp':
            return buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP';
        case 'ico':
            return hex.startsWith('00000100');
        case 'svg': {
            const text = buffer.toString('utf8');
            // Un SVG puede llevar código: se rechaza cualquier script o evento.
            return (
                /<svg[\s>]/i.test(text) &&
                !/<script|javascript:|\son[a-z]+\s*=|<foreignObject|<iframe|<embed|<object/i.test(text)
            );
        }
        default:
            return false;
    }
};

const removeFile = (relative) => {
    if (!relative || !relative.startsWith(PUBLIC_PREFIX)) return;
    const file = path.join(ASSET_DIR, path.basename(relative));
    fs.rm(file, { force: true }, () => {});
};

function uploadAsset(slot, dataUrl, user, target = mainTarget()) {
    const spec = SLOTS[slot];
    if (!spec) throw new HttpError(404, 'Tipo de imagen desconocido');

    const match = /^data:([a-z0-9.+/-]+);base64,([a-z0-9+/=\s]+)$/i.exec(String(dataUrl || ''));
    if (!match) throw new HttpError(400, 'No se recibió una imagen válida');

    const ext = MIME[match[1].toLowerCase()];
    if (!ext || !spec.types.includes(ext)) {
        throw new HttpError(400, `Formato no permitido. Usa: ${spec.types.join(', ').toUpperCase()}`);
    }

    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length) throw new HttpError(400, 'La imagen está vacía');
    if (buffer.length > spec.maxMb * 1024 * 1024) {
        throw new HttpError(413, `La imagen pesa más de ${spec.maxMb} MB`);
    }
    if (!looksLike(ext, buffer)) {
        throw new HttpError(400, 'El archivo no es una imagen válida');
    }

    fs.mkdirSync(ASSET_DIR, { recursive: true });
    const name = `${slot}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(ASSET_DIR, name), buffer);

    const branding = read(target.key);
    const previous = getAt(branding, spec.path);
    setAt(branding, spec.path, `${PUBLIC_PREFIX}${name}`);
    write(target.key, branding, user.id);
    removeFile(previous);
    return target.result();
}

function deleteAsset(slot, user, target = mainTarget()) {
    const spec = SLOTS[slot];
    if (!spec) throw new HttpError(404, 'Tipo de imagen desconocido');
    const branding = read(target.key);
    const previous = getAt(branding, spec.path);
    setAt(branding, spec.path, null);
    write(target.key, branding, user.id);
    removeFile(previous);
    return target.result();
}

// Borra la marca propia de un gerente (cuando deja de serlo).
function removeTenant(managerId) {
    const own = read(tenantKey(managerId));
    Object.values(SLOTS).forEach((spec) => removeFile(getAt(own, spec.path)));
    db.prepare('DELETE FROM settings WHERE key = ?').run(tenantKey(managerId));
}

module.exports = {
    get,
    effective,
    update,
    uploadAsset,
    deleteAsset,
    removeTenant,
    tenantTarget,
    SLOTS,
    ASSET_DIR,
};
