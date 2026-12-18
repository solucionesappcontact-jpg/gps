const crypto = require('crypto');
const config = require('../../config/env');
const { HttpError } = require('../../utils/http');

// ===================================================================
// CIFRADO DE LAS CREDENCIALES DEL RNDC
// ===================================================================
// Usuario y contraseña del web service se guardan cifrados (AES-256-GCM)
// con la clave RNDC_SECRET_KEY del .env. Si alguien copia la base de datos
// sin esa clave, no puede leerlos. Formato guardado: v1:iv:etiqueta:datos.
// ===================================================================

const key = () => {
    if (!config.rndc.secretKey || config.rndc.secretKey.length < 16) {
        throw new HttpError(503, 'Configura RNDC_SECRET_KEY (mínimo 16 caracteres) en las variables de entorno para guardar las credenciales del RNDC.');
    }
    return crypto.createHash('sha256').update(config.rndc.secretKey).digest();
};

function encrypt(text) {
    const value = String(text ?? '');
    if (!value) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

function decrypt(stored) {
    if (!stored) return '';
    const [version, iv, tag, data] = String(stored).split(':');
    if (version !== 'v1' || !iv || !tag || !data) throw new Error('Credencial guardada con un formato desconocido');
    try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
        decipher.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
    } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new Error('No se pudo descifrar: RNDC_SECRET_KEY cambió o la credencial está dañada');
    }
}

module.exports = { encrypt, decrypt };
