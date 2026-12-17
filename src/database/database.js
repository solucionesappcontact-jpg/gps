const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('../config/env');

// Ruta absoluta: antes era 'database/app.db' relativa a la carpeta desde donde
// se arrancaba Node, y con pm2/systemd podía crear una base vacía en otro lado.
fs.mkdirSync(path.dirname(config.databaseFile), { recursive: true });

// Restaurar un respaldo (Respaldos → Restaurar): la API deja la base del
// respaldo en «app.db.restaurar» y se reinicia; aquí, ANTES de abrirla, se
// cambia por la actual. La anterior queda como «app.db.antes-de-restaurar».
function applyPendingRestore(file) {
    const pending = `${file}.restaurar`;
    if (!fs.existsSync(pending)) return null;
    try {
        const before = `${file}.antes-de-restaurar`;
        ['', '-wal', '-shm'].forEach((ext) => fs.rmSync(before + ext, { force: true }));
        ['', '-wal', '-shm'].forEach((ext) => {
            if (fs.existsSync(file + ext)) fs.renameSync(file + ext, before + ext);
        });
        fs.renameSync(pending, file);
        console.log('[Respaldos] Base de la plataforma restaurada desde el respaldo.');
        return 'ok';
    } catch (error) {
        console.error('[Respaldos] No se pudo cambiar la base restaurada:', error.message);
        return `error: ${error.message}`;
    }
}

const restored = applyPendingRestore(config.databaseFile);

const db = new Database(config.databaseFile);

// WAL: lecturas y escrituras simultáneas sin bloquearse.
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

// Resultado del cambio al arrancar (lo informa Respaldos).
db.vzRestored = restored;
db.vzApplyPendingRestore = applyPendingRestore;

module.exports = db;
