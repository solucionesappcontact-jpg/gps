const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../../database/database');
const config = require('../../config/env');
const { HttpError } = require('../../utils/http');

// ===================================================================
// FOTO DE PERFIL DEL USUARIO
// Cada usuario sube la suya en "Mi cuenta". La web la envía ya reducida
// (JPG); si "sharp" está instalado se recorta cuadrada a 512 px y se guarda
// como WEBP liviano. Se sirve en /platform-api/uploads/users/<archivo>.
// La ven los demás en el menú, en Mensajes y en Comunicaciones.
// ===================================================================

const PHOTO_DIR = path.join(config.uploadsDir, 'users');
const PUBLIC_PREFIX = 'uploads/users/';
const MAX_BYTES = 6 * 1024 * 1024;
const SIDE = 512;

let sharp = null;
try {
    // eslint-disable-next-line global-require, import/no-unresolved
    sharp = require('sharp');
} catch {
    sharp = null;
}

const MAGIC = [
    { ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
    { ext: 'png', test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
    { ext: 'webp', test: (b) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
];
const detect = (buffer) => MAGIC.find((m) => m.test(buffer))?.ext || null;

const select = db.prepare('SELECT * FROM user_photos WHERE user_id = ?');
const selectAll = db.prepare('SELECT user_id, file FROM user_photos');
const upsert = db.prepare(`
    INSERT INTO user_photos (user_id, file, updated_at) VALUES (@userId, @file, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET file = excluded.file, updated_at = excluded.updated_at
`);
const remove = db.prepare('DELETE FROM user_photos WHERE user_id = ?');

const urlOf = (row) => (row ? `${PUBLIC_PREFIX}${row.file}` : null);

// Mapa userId -> url (para Mensajes y Comunicaciones)
const photoMap = () => new Map(selectAll.all().map((row) => [row.user_id, urlOf(row)]));
const photoOf = (userId) => urlOf(select.get(Number(userId)));

const deleteFile = (file) => {
    if (file) fs.rmSync(path.join(PHOTO_DIR, path.basename(file)), { force: true });
};

const get = (user) => ({ url: photoOf(user.id) });

async function upload(user, dataUrl) {
    if (user.readonly) throw new HttpError(403, 'Tu usuario no puede cambiar la foto');
    const match = /^data:([a-z0-9.+/-]+);base64,([a-z0-9+/=\s]+)$/i.exec(String(dataUrl || ''));
    if (!match) throw new HttpError(400, 'No se recibió una imagen');
    let buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length) throw new HttpError(400, 'La imagen está vacía');
    if (buffer.length > MAX_BYTES) throw new HttpError(413, 'La imagen pesa más de 6 MB');
    let ext;
    if (sharp) {
        try {
            buffer = await sharp(buffer, { failOn: 'none' }).rotate().resize(SIDE, SIDE, { fit: 'cover', position: 'attention' }).webp({ quality: 82 }).toBuffer();
            ext = 'webp';
        } catch {
            throw new HttpError(400, 'No se pudo leer la imagen. Usa JPG, PNG, WEBP o HEIC');
        }
    } else {
        ext = detect(buffer);
        if (!ext) throw new HttpError(400, 'Formato no soportado. Usa JPG, PNG o WEBP');
    }
    fs.mkdirSync(PHOTO_DIR, { recursive: true });
    const file = `user-${user.id}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(PHOTO_DIR, file), buffer);
    const previous = select.get(user.id);
    upsert.run({ userId: user.id, file });
    if (previous) deleteFile(previous.file);
    return get(user);
}

function destroy(user) {
    if (user.readonly) throw new HttpError(403, 'Tu usuario no puede cambiar la foto');
    const previous = select.get(user.id);
    remove.run(user.id);
    if (previous) deleteFile(previous.file);
    return { url: null };
}

module.exports = { get, upload, destroy, photoOf, photoMap };
