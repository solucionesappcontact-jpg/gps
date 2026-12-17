const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('../../database/database');
const config = require('../../config/env');
const traccar = require('../../integrations/traccar');
const { HttpError, toId } = require('../../utils/http');

// ===================================================================
// FOTO DEL VEHÍCULO
// ===================================================================
// La web ya envía la foto reducida (cualquier formato que el navegador
// pueda abrir: JPG, PNG, WEBP, HEIC en iPhone/Mac…, convertida a JPG).
// Aquí se valida y, si está instalado "sharp" (npm install sharp, opcional),
// se vuelve a optimizar: se endereza, se reduce a 1280 px y se guarda como
// WEBP liviano. Sin sharp se guarda tal cual (JPG / PNG / WEBP).
// Se sirve en /platform-api/uploads/devices/<archivo> (nombre imposible de
// adivinar) y solo la ve quien tiene acceso al vehículo.
// ===================================================================

const PHOTO_DIR = path.join(config.uploadsDir, 'devices');
const PUBLIC_PREFIX = 'uploads/devices/';
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_SIDE = 1280;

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

const select = db.prepare('SELECT * FROM device_photos WHERE device_id = ?');
const upsert = db.prepare(`
    INSERT INTO device_photos (device_id, file, width, height, bytes, updated_by, updated_at)
    VALUES (@deviceId, @file, @width, @height, @bytes, @userId, CURRENT_TIMESTAMP)
    ON CONFLICT(device_id) DO UPDATE SET file = excluded.file, width = excluded.width, height = excluded.height,
        bytes = excluded.bytes, updated_by = excluded.updated_by, updated_at = excluded.updated_at
`);
const remove = db.prepare('DELETE FROM device_photos WHERE device_id = ?');

const toPublic = (row) => (row
    ? { url: `${PUBLIC_PREFIX}${row.file}`, width: row.width, height: row.height, bytes: row.bytes, updatedAt: row.updated_at }
    : { url: null });

const deleteFile = (file) => {
    if (file) fs.rmSync(path.join(PHOTO_DIR, path.basename(file)), { force: true });
};

async function ensureAccess(auth, deviceId) {
    const device = await traccar.getDeviceForUser(auth, deviceId);
    if (!device) throw new HttpError(404, 'No tienes acceso a ese vehículo');
    return device;
}

async function get(auth, id) {
    const deviceId = toId(id, 'Vehículo');
    await ensureAccess(auth, deviceId);
    return toPublic(select.get(deviceId));
}

async function upload(auth, user, id, dataUrl) {
    const deviceId = toId(id, 'Vehículo');
    if (user.readonly || user.deviceReadonly) throw new HttpError(403, 'Tu usuario no puede cambiar la foto');
    await ensureAccess(auth, deviceId);

    const match = /^data:([a-z0-9.+/-]+);base64,([a-z0-9+/=\s]+)$/i.exec(String(dataUrl || ''));
    if (!match) throw new HttpError(400, 'No se recibió una imagen');
    let buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length) throw new HttpError(400, 'La imagen está vacía');
    if (buffer.length > MAX_BYTES) throw new HttpError(413, 'La imagen pesa más de 8 MB');

    let ext;
    let width = null;
    let height = null;
    if (sharp) {
        try {
            const image = sharp(buffer, { failOn: 'none' }).rotate().resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true });
            const { data, info } = await image.webp({ quality: 80, effort: 4 }).toBuffer({ resolveWithObject: true });
            buffer = data;
            ext = 'webp';
            width = info.width;
            height = info.height;
        } catch {
            throw new HttpError(400, 'No se pudo leer la imagen. Usa JPG, PNG, WEBP o HEIC');
        }
    } else {
        ext = detect(buffer);
        if (!ext) throw new HttpError(400, 'Formato no soportado. Usa JPG, PNG o WEBP');
    }

    fs.mkdirSync(PHOTO_DIR, { recursive: true });
    const file = `device-${deviceId}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    fs.writeFileSync(path.join(PHOTO_DIR, file), buffer);
    const previous = select.get(deviceId);
    upsert.run({ deviceId, file, width, height, bytes: buffer.length, userId: user.id });
    if (previous) deleteFile(previous.file);
    return toPublic(select.get(deviceId));
}

async function destroy(auth, user, id) {
    const deviceId = toId(id, 'Vehículo');
    if (user.readonly || user.deviceReadonly) throw new HttpError(403, 'Tu usuario no puede cambiar la foto');
    await ensureAccess(auth, deviceId);
    const previous = select.get(deviceId);
    remove.run(deviceId);
    if (previous) deleteFile(previous.file);
    return { url: null };
}

module.exports = { get, upload, destroy, optimizer: () => (sharp ? 'sharp' : 'none') };
