const fs = require('fs');
const { Readable } = require('stream');
const config = require('../../config/env');
const { HttpError } = require('../../utils/http');

// ===================================================================
// GOOGLE DRIVE (sin la librería googleapis: solo fetch)
// ===================================================================
// OAuth 2.0 con el cliente propio del administrador (Google Cloud →
// Credenciales → ID de cliente OAuth → "Aplicación web").
// Permiso pedido: drive.file = la app solo ve los archivos y la carpeta
// que ella misma creó; no puede leer el resto del Drive del usuario.
// Las direcciones de Google se pueden cambiar por variables de entorno
// (GOOGLE_OAUTH_BASE / GOOGLE_DRIVE_BASE) para las pruebas.
// ===================================================================

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

const g = () => config.google;

const readBody = async (response) => {
    const text = await response.text();
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
};

const googleError = (body, status) => {
    const detail = typeof body === 'string' ? body : body?.error_description || body?.error?.message || body?.error || JSON.stringify(body);
    return new HttpError(502, `Google respondió ${status}: ${String(detail).slice(0, 300)}`);
};

function authUrl({ clientId, redirectUri, state }) {
    const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: SCOPE,
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
        state,
    });
    return `${g().authUrl}?${params}`;
}

async function tokenRequest(form) {
    const response = await fetch(`${g().oauthBase}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form),
        signal: AbortSignal.timeout(20_000),
    });
    const body = await readBody(response);
    if (!response.ok) throw googleError(body, response.status);
    return body;
}

const exchangeCode = ({ clientId, clientSecret, redirectUri, code }) =>
    tokenRequest({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' });

const refresh = ({ clientId, clientSecret, refreshToken }) =>
    tokenRequest({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' });

async function revoke(token) {
    if (!token) return;
    await fetch(`${g().oauthBase}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }),
        signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
}

async function api(accessToken, path, { method = 'GET', json, headers = {}, raw = false } = {}) {
    const response = await fetch(`${g().driveBase}${path}`, {
        method,
        headers: { Authorization: `Bearer ${accessToken}`, ...(json ? { 'Content-Type': 'application/json; charset=UTF-8' } : {}), ...headers },
        body: json ? JSON.stringify(json) : undefined,
        signal: AbortSignal.timeout(30_000),
    });
    if (raw) return response;
    if (response.status === 204) return null;
    const body = await readBody(response);
    if (!response.ok) throw googleError(body, response.status);
    return body;
}

async function accountEmail(accessToken) {
    const about = await api(accessToken, '/drive/v3/about?fields=user(emailAddress,displayName)');
    return about?.user?.emailAddress || about?.user?.displayName || '';
}

// Carpeta de respaldos: la guardada si sigue existiendo; si no, una nueva.
async function ensureFolder(accessToken, folderId, name) {
    if (folderId) {
        const response = await api(accessToken, `/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,trashed`, { raw: true });
        if (response.ok) {
            const body = await readBody(response);
            if (body && !body.trashed) return folderId;
        }
    }
    const created = await api(accessToken, '/drive/v3/files?fields=id', { method: 'POST', json: { name, mimeType: FOLDER_MIME } });
    return created.id;
}

// Subida reanudable: primero se pide una sesión, luego se envía el archivo
// en streaming (sirve para respaldos grandes sin cargarlos en memoria).
async function upload(accessToken, folderId, filePath, name, mimeType = 'application/gzip') {
    const size = fs.statSync(filePath).size;
    const start = await fetch(`${g().driveBase}/upload/drive/v3/files?uploadType=resumable&fields=id`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': mimeType,
            'X-Upload-Content-Length': String(size),
        },
        body: JSON.stringify({ name, parents: [folderId] }),
        signal: AbortSignal.timeout(30_000),
    });
    if (!start.ok) throw googleError(await readBody(start), start.status);
    const location = start.headers.get('location');
    if (!location) throw new HttpError(502, 'Google no devolvió la dirección de subida');
    const response = await fetch(location, {
        method: 'PUT',
        headers: { 'Content-Type': mimeType, 'Content-Length': String(size) },
        body: Readable.toWeb(fs.createReadStream(filePath)),
        duplex: 'half',
    });
    const body = await readBody(response);
    if (!response.ok) throw googleError(body, response.status);
    return { id: body?.id, size };
}

// Archivos que la app creó en la carpeta (los más nuevos primero).
async function listFolder(accessToken, folderId) {
    const files = [];
    let pageToken = '';
    do {
        const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
        const page = await api(
            accessToken,
            `/drive/v3/files?q=${q}&fields=nextPageToken,files(id,name,size,createdTime)&orderBy=createdTime desc&pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
        );
        files.push(...(page?.files || []));
        pageToken = page?.nextPageToken || '';
    } while (pageToken && files.length < 10_000);
    return files;
}

const remove = (accessToken, fileId) => api(accessToken, `/drive/v3/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });

module.exports = { SCOPE, authUrl, exchangeCode, refresh, revoke, accountEmail, ensureFolder, upload, listFolder, remove };
