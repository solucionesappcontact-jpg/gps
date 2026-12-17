const fs = require('fs');
const path = require('path');
const config = require('../config/env');
const { HttpError } = require('../utils/http');

// ===================================================================
// LECTURA / ESCRITURA SEGURA DE traccar.xml
// ===================================================================
// traccar.xml es una lista de <entry key='...'>valor</entry>. Aquí solo se
// cambian las claves que se piden (canales y ajustes de alertas); el resto
// del archivo queda EXACTAMENTE igual (comentarios, puertos, base de datos).
// Antes de cada cambio se guarda una copia con fecha en conf/backups/.
// ===================================================================

const ENTRY = /<entry\s+key\s*=\s*(['"])(.*?)\1\s*>([\s\S]*?)<\/entry>/g;

const decode = (value) =>
    value
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');

const encode = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const file = () => config.traccarConfig.file;

function status() {
    const target = file();
    const result = { file: target, exists: false, readable: false, writable: false };
    try {
        fs.accessSync(target, fs.constants.R_OK);
        result.exists = true;
        result.readable = true;
        fs.accessSync(target, fs.constants.W_OK);
        result.writable = true;
    } catch {
        result.exists = result.exists || fs.existsSync(target);
    }
    return result;
}

function readText() {
    try {
        return fs.readFileSync(file(), 'utf8');
    } catch (error) {
        throw new HttpError(503, `No se puede leer ${file()}: ${error.code || error.message}`);
    }
}

// { clave: valor } de todo el archivo.
function readEntries(text = readText()) {
    const entries = {};
    for (const match of text.matchAll(ENTRY)) {
        entries[match[2]] = decode(match[3]);
    }
    return entries;
}

// changes: { clave: valor | null }  (null = quitar la clave)
function applyChanges(text, changes) {
    let output = text;
    const pending = { ...changes };
    output = output.replace(ENTRY, (whole, quote, key) => {
        if (!(key in pending)) return whole;
        const value = pending[key];
        delete pending[key];
        return value === null || value === undefined ? '\u0000REMOVE\u0000' : `<entry key='${key}'>${encode(value)}</entry>`;
    });
    // Quita las líneas marcadas para borrar (con su sangría y salto de línea).
    output = output.replace(/[ \t]*\u0000REMOVE\u0000[ \t]*\r?\n?/g, '');
    const additions = Object.entries(pending).filter(([, value]) => value !== null && value !== undefined);
    if (additions.length) {
        const lines = additions.map(([key, value]) => `    <entry key='${key}'>${encode(value)}</entry>`).join('\n');
        if (!/<\/properties>/.test(output)) throw new HttpError(500, 'traccar.xml no tiene </properties>');
        const marker = '    <!-- platform-api: canales y alertas -->';
        const block = output.includes(marker) ? lines : `${marker}\n${lines}`;
        output = output.replace(/\n?([ \t]*)<\/properties>/, `\n${block}\n</properties>`);
    }
    return output;
}

const backupDir = () => path.join(path.dirname(file()), 'backups');

function backup() {
    const dir = backupDir();
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(dir, `traccar-${stamp}.xml`);
    fs.copyFileSync(file(), target);
    // Se guardan las últimas 20 copias.
    const copies = fs.readdirSync(dir).filter((name) => /^traccar-.*\.xml$/.test(name)).sort();
    copies.slice(0, Math.max(0, copies.length - 20)).forEach((name) => fs.rmSync(path.join(dir, name), { force: true }));
    return target;
}

// Escribe los cambios (con copia previa). Devuelve la ruta de la copia.
function write(changes) {
    const state = status();
    if (!state.writable) {
        throw new HttpError(503, `La API no tiene permiso para escribir ${state.file}. Mira docs/INSTALACION.md → Canales.`);
    }
    const before = readText();
    const after = applyChanges(before, changes);
    if (after === before) return null;
    if (!/<properties>[\s\S]*<\/properties>/.test(after)) throw new HttpError(500, 'El resultado no es un traccar.xml válido');
    const copy = backup();
    replaceFile(file(), after);
    return copy;
}

// Guarda con un archivo temporal + rename (si se corta a la mitad, el original
// queda entero). Docker no deja hacer rename sobre un archivo montado suelto
// (-v .../traccar.xml:/opt/traccar/conf/traccar.xml → EBUSY); en ese caso se
// escribe dentro del mismo archivo (antes ya se sacó la copia de seguridad).
const IN_PLACE = new Set(['EBUSY', 'EXDEV', 'EPERM', 'EACCES']);
function replaceFile(target, text) {
    const temp = `${target}.tmp`;
    try {
        fs.writeFileSync(temp, text, 'utf8');
        fs.renameSync(temp, target);
    } catch (error) {
        try {
            fs.rmSync(temp, { force: true });
        } catch {
            // no se pudo crear o ya no existe
        }
        if (!IN_PLACE.has(error.code)) throw error;
        fs.writeFileSync(target, text, 'utf8');
    }
}

function restore(copy) {
    if (copy && fs.existsSync(copy)) fs.copyFileSync(copy, file());
}

module.exports = { status, readEntries, applyChanges, write, restore, backup, replaceFile };
