const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../../database/database');
const config = require('../../config/env');
const { HttpError, toId } = require('../../utils/http');

// Biblioteca de íconos personalizados del mapa.
// El navegador ya los envía recortados y a la medida (PNG sin fondo);
// aquí solo se validan, se guardan y se listan.
//   rotating: vehículo visto desde arriba (frente hacia arriba). En el mapa
//             gira con el rumbo y lleva el halo de estado y las ondas.
//   normal:   se muestra tal cual, sin girar ni efectos.

const ICON_DIR = path.join(config.uploadsDir, 'icons');
const PUBLIC_PREFIX = 'uploads/icons/';
const TYPES = ['rotating', 'normal'];
const MAX_BYTES = 1024 * 1024; // 1 MB (ya llega reducido)
const MAX_SIDE = 400;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const toPublic = (row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    url: `${PUBLIC_PREFIX}${row.file}`,
    width: row.width,
    height: row.height,
    createdAt: row.created_at,
});

function list() {
    return db.prepare('SELECT * FROM marker_icons ORDER BY id').all().map(toPublic);
}

// Medidas del PNG (cabecera IHDR).
function pngSize(buffer) {
    if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function create({ name, type, dataUrl } = {}, user) {
    const cleanName = String(name || '').trim().slice(0, 60);
    if (!cleanName) throw new HttpError(400, 'Escribe un nombre para el ícono');
    if (!TYPES.includes(type)) throw new HttpError(400, 'Tipo de ícono no válido');

    const match = /^data:image\/png;base64,([a-z0-9+/=\s]+)$/i.exec(String(dataUrl || ''));
    if (!match) throw new HttpError(400, 'El ícono debe ser una imagen PNG');
    const buffer = Buffer.from(match[1], 'base64');
    if (!buffer.length) throw new HttpError(400, 'La imagen está vacía');
    if (buffer.length > MAX_BYTES) throw new HttpError(413, 'El ícono pesa más de 1 MB');
    const size = pngSize(buffer);
    if (!size) throw new HttpError(400, 'El archivo no es un PNG válido');
    if (!size.width || !size.height || size.width > MAX_SIDE || size.height > MAX_SIDE) {
        throw new HttpError(400, `El ícono debe medir como máximo ${MAX_SIDE} px por lado`);
    }

    fs.mkdirSync(ICON_DIR, { recursive: true });
    const file = `icon-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`;
    fs.writeFileSync(path.join(ICON_DIR, file), buffer);

    const info = db
        .prepare('INSERT INTO marker_icons (name, type, file, width, height, created_by) VALUES (?, ?, ?, ?, ?, ?)')
        .run(cleanName, type, file, size.width, size.height, user?.id || null);
    return toPublic(db.prepare('SELECT * FROM marker_icons WHERE id = ?').get(info.lastInsertRowid));
}

function remove(id) {
    const iconId = toId(id, 'Ícono');
    const row = db.prepare('SELECT * FROM marker_icons WHERE id = ?').get(iconId);
    if (!row) throw new HttpError(404, 'Ícono no encontrado');
    db.prepare('DELETE FROM marker_icons WHERE id = ?').run(iconId);
    const file = path.join(ICON_DIR, path.basename(row.file));
    fs.rmSync(file, { force: true });
    return { ok: true };
}

module.exports = { list, create, remove, ICON_DIR };
