const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../../config/env');
const roles = require('../../utils/roles');
const membership = require('../tenants/membership');
const generator = require('../scheduledReports/generator');

// ===================================================================
// REPORTES DEL ASISTENTE: el bot arma el PDF o Excel en el servidor (con
// el mismo generador y diseño de los reportes programados) y da un botón
// para descargarlo directo, sin pasar por la página de Reportes.
// Los archivos van a una carpeta privada (no la de «uploads», que es
// pública) y se bajan con un enlace secreto que vence a los 7 días.
// ===================================================================

const DIR = path.join(path.dirname(config.databaseFile), 'asistente-reportes');
const KEEP_DAYS = 7;
const MAX_DEVICES = 50; // «todos mis vehículos»: tope para no tumbar el servidor
const MAX_DAYS = 31; // período más largo que se puede pedir
const TOKEN_RE = /^[a-f0-9]{32}$/;

const safeName = (text) =>
    String(text || 'reporte').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 60) || 'reporte';

// De a uno: varios reportes grandes a la vez pueden tumbar un servidor chico.
let busy = Promise.resolve();
const serialize = (fn) => {
    const run = busy.then(fn, fn);
    busy = run.catch(() => {});
    return run;
};

function cleanup(now = Date.now()) {
    let names = [];
    try {
        names = fs.readdirSync(DIR);
    } catch {
        return;
    }
    names.forEach((name) => {
        const file = path.join(DIR, name);
        try {
            if (now - fs.statSync(file).mtimeMs > KEEP_DAYS * 86_400_000) fs.unlinkSync(file);
        } catch {
            // ya no existe
        }
    });
}

// Marca del PDF: la del gerente del usuario (o la suya si es gerente); la principal para el administrador.
const managerFor = (user) => (roles.isAdmin(user) ? null : membership.managerOf(user.id) || user.id);

// Consulta los datos (para saber antes si hay algo que mostrar).
const fetchRows = (type, devices, from, to) => generator.fetchRows(type, devices, from, to);

// Arma el archivo. Nombre en disco: <usuario>-<token>-<nombre>.<ext>
function create({ user, type, format, title, from, to, devices, rows }) {
    return serialize(async () => {
        cleanup();
        const token = crypto.randomBytes(16).toString('hex');
        const nice = safeName(title);
        const result = await generator.generate({
            type, format, title, subtitle: 'Reporte', from, to, devices, rows,
            managerId: managerFor(user), dir: DIR, baseName: `${user.id}-${token}-${nice}`,
        });
        return { token, fileName: `${nice}.${result.ext}`, size: result.size, rows: result.rows, format: result.ext === 'xlsx' ? 'excel' : 'pdf' };
    });
}

// Archivo por enlace secreto (null si no existe o venció).
function fileByToken(token) {
    if (!TOKEN_RE.test(String(token || ''))) return null;
    let names = [];
    try {
        names = fs.readdirSync(DIR);
    } catch {
        return null;
    }
    const name = names.find((n) => n.split('-')[1] === token);
    if (!name) return null;
    const file = path.join(DIR, name);
    try {
        if (Date.now() - fs.statSync(file).mtimeMs > KEEP_DAYS * 86_400_000) return null;
    } catch {
        return null;
    }
    return { path: file, name: name.split('-').slice(2).join('-') };
}

const downloadPath = (token) => `assistant/files/${token}`;

module.exports = { create, fetchRows, fileByToken, downloadPath, cleanup, DIR, KEEP_DAYS, MAX_DEVICES, MAX_DAYS, TYPES: generator.TYPES };
