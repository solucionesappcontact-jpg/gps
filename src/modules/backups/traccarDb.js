const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const config = require('../../config/env');
const xml = require('../../integrations/traccarXml');
const { HttpError } = require('../../utils/http');

// ===================================================================
// BASE DE DATOS DE TRACCAR (solo lectura de la conexión + herramientas)
// ===================================================================
// La conexión se lee de traccar.xml (database.driver / url / user /
// password). La API no usa librerías de MySQL ni PostgreSQL: llama a los
// programas oficiales del sistema (mysqldump/mysql, pg_dump/psql).
// La contraseña viaja SIEMPRE por variable de entorno (MYSQL_PWD /
// PGPASSWORD), nunca en la línea de comandos (se vería en "ps").
// ===================================================================

const INSTALL_HINT = {
    mysql: 'sudo apt install mysql-client   (o mariadb-client)',
    postgresql: 'sudo apt install postgresql-client',
};

// Interpreta la URL JDBC de Traccar.
function parseJdbc(url, driver = '') {
    const text = String(url || '').trim();
    let match = /^jdbc:(mysql|mariadb):\/\/([^/?;]+)\/([^?;]+)/i.exec(text);
    if (match) {
        const [host, port] = splitHost(match[2], 3306);
        return { type: 'mysql', host, port, name: decodeURIComponent(match[3]) };
    }
    match = /^jdbc:postgresql:\/\/([^/?;]+)\/([^?;]+)/i.exec(text);
    if (match) {
        const [host, port] = splitHost(match[1], 5432);
        return { type: 'postgresql', host, port, name: decodeURIComponent(match[2]) };
    }
    match = /^jdbc:h2:(.+)$/i.exec(text);
    if (match) {
        let target = match[1].split(';')[0];
        if (/^(tcp|ssl|mem):/i.test(target)) return { type: 'h2', remote: true, file: null };
        target = target.replace(/^file:/i, '');
        return { type: 'h2', file: target };
    }
    if (/sqlserver/i.test(text) || /sqlserver/i.test(driver)) return { type: 'sqlserver' };
    return { type: text ? 'unknown' : null };
}

function splitHost(value, defaultPort) {
    // Varios hosts (réplicas): se usa el primero.
    const first = value.split(',')[0];
    const ipv6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(first);
    if (ipv6) return [ipv6[1], Number(ipv6[2]) || defaultPort];
    const [host, port] = first.split(':');
    return [host || '127.0.0.1', Number(port) || defaultPort];
}

const traccarDir = () => config.backups.traccarDir || path.dirname(path.dirname(path.resolve(config.traccarConfig.file)));

// Archivo real de una base H2 (relativo a la carpeta de Traccar).
function h2File(target) {
    if (!target) return null;
    let base = target;
    if (base.startsWith('~')) base = path.join(require('os').homedir(), base.slice(1));
    base = path.resolve(traccarDir(), base);
    for (const ext of ['.mv.db', '.h2.db']) {
        if (fs.existsSync(base + ext)) return { path: base + ext, ext };
    }
    return { path: `${base}.mv.db`, ext: '.mv.db', missing: true };
}

// Conexión completa (con contraseña: NUNCA se envía al navegador).
function connection() {
    const fileState = xml.status();
    if (!fileState.readable) {
        return { type: null, error: `La API no puede leer ${fileState.file} (TRACCAR_CONFIG_FILE).` };
    }
    const entries = xml.readEntries();
    const info = parseJdbc(entries['database.url'], entries['database.driver']);
    return { ...info, user: entries['database.user'] || '', password: entries['database.password'] || '' };
}

// Lo que sí se puede mostrar.
const publicInfo = (conn) => {
    const out = { type: conn.type };
    if (conn.type === 'mysql' || conn.type === 'postgresql') Object.assign(out, { host: conn.host, port: conn.port, name: conn.name, user: conn.user });
    if (conn.type === 'h2') {
        const file = h2File(conn.file);
        Object.assign(out, { file: file?.path || null, remote: Boolean(conn.remote) });
    }
    return out;
};

// Ejecuta un programa. Devuelve { code, stdout, stderr } o lanza un error
// claro si el programa no existe.
function runTool(bin, args, { env = {}, stdout: sink, timeoutMs = 60_000, tool, type } = {}) {
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(bin, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (error) {
            reject(error);
            return;
        }
        let out = '';
        let err = '';
        let done = false;
        const timer = timeoutMs
            ? setTimeout(() => {
                  child.kill('SIGKILL');
              }, timeoutMs)
            : null;
        if (!sink) child.stdout.on('data', (c) => { out += c; if (out.length > 1_000_000) out = out.slice(-1_000_000); });
        child.stderr.on('data', (c) => { err = (err + c).slice(-4000); });
        child.on('error', (error) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (error.code === 'ENOENT') {
                const name = tool || path.basename(bin);
                reject(new HttpError(503, `No se encontró ${name} en el servidor. Instálalo con: ${INSTALL_HINT[type] || name}`));
            } else {
                reject(error);
            }
        });
        child.on('close', (code, signal) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve({ code: signal ? -1 : code, stdout: out, stderr: err.trim(), signal });
        });
        // La salida se conecta recién cuando el programa arrancó (si no existe,
        // no se crea ningún archivo).
        if (sink) child.once('spawn', () => sink(child.stdout));
    });
}

// ---------- Consultas (mysql / psql) ----------
const clientArgs = (conn, sql) => {
    if (conn.type === 'mysql') {
        return {
            bin: config.backups.mysqlBin,
            tool: 'mysql',
            args: ['--protocol=TCP', '-h', conn.host, '-P', String(conn.port), '-u', conn.user, '--batch', '--skip-column-names', '--default-character-set=utf8mb4', conn.name, '-e', sql],
            env: { MYSQL_PWD: conn.password },
        };
    }
    return {
        bin: config.backups.psqlBin,
        tool: 'psql',
        args: ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '-d', conn.name, '--no-password', '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql],
        env: { PGPASSWORD: conn.password, PGCONNECT_TIMEOUT: '10' },
    };
};

async function query(conn, sql, timeoutMs = 60_000) {
    if (conn.type !== 'mysql' && conn.type !== 'postgresql') throw new HttpError(400, 'Esta base no admite consultas directas');
    const { bin, tool, args, env } = clientArgs(conn, sql);
    const result = await runTool(bin, args, { env, tool, type: conn.type, timeoutMs });
    if (result.code !== 0) {
        throw new HttpError(502, `La base de datos respondió con un error: ${result.stderr || `código ${result.code}`}`.slice(0, 600));
    }
    return result.stdout.trim();
}

// Tamaño actual y fecha del dato más antiguo.
async function inspect(conn) {
    const info = { ...publicInfo(conn), reachable: false, canQuery: false, sizeBytes: null, oldest: null, error: null };
    if (!conn.type) {
        info.error = conn.error || 'traccar.xml no tiene database.url';
        return info;
    }
    try {
        if (conn.type === 'h2') {
            const file = h2File(conn.file);
            if (conn.remote || !file || file.missing) {
                info.error = conn.remote ? 'Base H2 en modo servidor: no se puede respaldar desde la API.' : `No se encontró el archivo de la base H2 (${file?.path}).`;
                return info;
            }
            info.sizeBytes = fs.statSync(file.path).size;
            info.reachable = true;
            return info;
        }
        if (conn.type !== 'mysql' && conn.type !== 'postgresql') {
            info.error = 'Tipo de base de datos no compatible con los respaldos de la API (usa MySQL, MariaDB, PostgreSQL o H2).';
            return info;
        }
        const sizeSql =
            conn.type === 'mysql'
                ? 'SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables WHERE table_schema = DATABASE();'
                : 'SELECT pg_database_size(current_database());';
        const size = await query(conn, sizeSql, 20_000);
        info.sizeBytes = Number(size.split('\n')[0]) || 0;
        info.reachable = true;
        info.canQuery = true;
        // El primer registro por id es el más antiguo (rápido: usa la clave primaria).
        const oldest = await query(conn, 'SELECT fixtime FROM tc_positions ORDER BY id LIMIT 1;', 20_000).catch(() => '');
        if (oldest) {
            const value = oldest.split('\n')[0].trim();
            const date = new Date(/[zZ]|[+-]\d\d(:?\d\d)?$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
            info.oldest = Number.isNaN(date.getTime()) ? value : date.toISOString();
        }
    } catch (error) {
        info.error = error.message;
    }
    return info;
}

// ---------- Volcado (respaldo) ----------
// Escribe el respaldo comprimido en "target" (archivo .part) y devuelve la
// extensión final (.sql.gz o .mv.db.gz).
async function dump(conn, target) {
    if (conn.type === 'h2') {
        const file = h2File(conn.file);
        if (conn.remote || !file || file.missing) throw new HttpError(503, `No se encontró el archivo de la base H2 (${file?.path || conn.file}).`);
        // Copia "en caliente": Traccar sigue escribiendo; para una copia
        // 100 % consistente detén Traccar o usa MySQL/PostgreSQL.
        await pipeline(fs.createReadStream(file.path), zlib.createGzip({ level: 6 }), fs.createWriteStream(target));
        return `${file.ext}.gz`;
    }
    let bin;
    let args;
    let env;
    let tool;
    if (conn.type === 'mysql') {
        tool = 'mysqldump';
        bin = config.backups.mysqldumpBin;
        args = ['--protocol=TCP', '-h', conn.host, '-P', String(conn.port), '-u', conn.user, '--single-transaction', '--quick', '--routines', '--no-tablespaces', '--default-character-set=utf8mb4', conn.name];
        env = { MYSQL_PWD: conn.password };
    } else if (conn.type === 'postgresql') {
        tool = 'pg_dump';
        bin = config.backups.pgDumpBin;
        args = ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '--no-password', '--no-owner', '-d', conn.name];
        env = { PGPASSWORD: conn.password };
    } else {
        throw new HttpError(400, 'Tipo de base de datos no compatible con los respaldos (usa MySQL, MariaDB, PostgreSQL o H2).');
    }
    let piping;
    const result = await runTool(bin, args, {
        env,
        tool,
        type: conn.type,
        timeoutMs: 0,
        stdout: (stream) => {
            piping = pipeline(stream, zlib.createGzip({ level: 6 }), fs.createWriteStream(target));
            // Si el programa no existe, el error que importa es el de runTool.
            piping.catch(() => {});
        },
    });
    if (piping) await piping;
    if (result.code !== 0) {
        throw new HttpError(502, `${tool} falló: ${result.stderr || `código ${result.code}`}`.slice(0, 600));
    }
    return '.sql.gz';
}

// ---------- Restaurar (cargar un respaldo .sql.gz) ----------
// Qué hay dentro de un respaldo comprimido (mira solo el comienzo).
function headOf(gzFile, bytes = 4096) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let done = false;
        const finish = (error) => {
            if (done) return;
            done = true;
            source.destroy();
            gunzip.destroy();
            if (error) reject(new HttpError(400, 'El archivo no es un respaldo válido (no se puede descomprimir).'));
            else resolve(Buffer.concat(chunks).subarray(0, bytes));
        };
        const source = fs.createReadStream(gzFile);
        const gunzip = zlib.createGunzip();
        gunzip.on('data', (chunk) => {
            chunks.push(chunk);
            size += chunk.length;
            if (size >= bytes) finish();
        });
        gunzip.on('end', () => finish());
        gunzip.on('error', (error) => finish(error));
        source.on('error', (error) => finish(error));
        source.pipe(gunzip);
    });
}

// sqlite | mysql | postgresql | null
function detectContent(head) {
    const text = head.toString('latin1');
    if (text.startsWith('SQLite format 3\0')) return 'sqlite';
    if (/MySQL dump|MariaDB dump/i.test(text)) return 'mysql';
    if (/PostgreSQL database dump/i.test(text)) return 'postgresql';
    return null;
}

// Carga el respaldo en la base de Traccar con el programa oficial (mysql o
// psql). El respaldo de mysqldump borra y vuelve a crear cada tabla; en
// PostgreSQL primero se vacía el esquema. onProgress(porcentaje leído).
async function load(conn, gzFile, { onProgress } = {}) {
    if (conn.type !== 'mysql' && conn.type !== 'postgresql') {
        throw new HttpError(400, 'Solo se puede restaurar desde la pantalla con MySQL, MariaDB o PostgreSQL.');
    }
    let bin;
    let args;
    let env;
    let tool;
    if (conn.type === 'mysql') {
        tool = 'mysql';
        bin = config.backups.mysqlBin;
        args = ['--protocol=TCP', '-h', conn.host, '-P', String(conn.port), '-u', conn.user, '--default-character-set=utf8mb4', conn.name];
        env = { MYSQL_PWD: conn.password };
    } else {
        tool = 'psql';
        bin = config.backups.psqlBin;
        args = ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '-d', conn.name, '--no-password', '-q', '-v', 'ON_ERROR_STOP=1'];
        env = { PGPASSWORD: conn.password };
        await query(conn, 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;', 300_000);
    }
    const total = fs.statSync(gzFile).size || 1;
    await new Promise((resolve, reject) => {
        let child;
        try {
            child = spawn(bin, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'ignore', 'pipe'] });
        } catch (error) {
            reject(error);
            return;
        }
        let err = '';
        let done = false;
        let pipeError = null;
        const finish = (error) => {
            if (done) return;
            done = true;
            if (error) reject(error);
            else resolve();
        };
        child.stderr.on('data', (c) => {
            err = (err + c).slice(-4000);
        });
        child.on('error', (error) => {
            finish(error.code === 'ENOENT' ? new HttpError(503, `No se encontró ${tool} en el servidor. Instálalo con: ${INSTALL_HINT[conn.type]}`) : error);
        });
        child.on('close', (code, signal) => {
            if (code === 0 && !pipeError) finish();
            else if (code !== 0 && !signal && err.trim()) finish(new HttpError(502, `${tool} no pudo cargar el respaldo: ${err.trim()}`.slice(0, 600)));
            else finish(new HttpError(400, `No se pudo leer el respaldo: ${pipeError?.message || err.trim() || `código ${code}`}`.slice(0, 600)));
        });
        child.once('spawn', () => {
            let read = 0;
            let last = -1;
            const source = fs.createReadStream(gzFile);
            source.on('data', (chunk) => {
                read += chunk.length;
                const percent = Math.min(100, Math.floor((read * 100) / total));
                if (percent !== last) {
                    last = percent;
                    if (onProgress) onProgress(percent);
                }
            });
            pipeline(source, zlib.createGunzip(), child.stdin).catch((error) => {
                pipeError = error;
                try {
                    child.kill('SIGKILL');
                } catch {
                    // ya terminó
                }
            });
        });
    });
}

// ---------- Limpieza del historial ----------
const sqlDate = (date) => date.toISOString().slice(0, 19).replace('T', ' ');

// Borra por lotes eventos y posiciones más antiguos que "days" días.
// Nunca borra la última posición de cada equipo (tc_devices.positionid).
async function cleanup(conn, days, { onProgress } = {}) {
    if (conn.type !== 'mysql' && conn.type !== 'postgresql') {
        throw new HttpError(400, 'La limpieza directa solo funciona con MySQL, MariaDB o PostgreSQL.');
    }
    const { cleanupBatch: batch, cleanupPauseMs: pause } = config.backups;
    const cutoff = sqlDate(new Date(Date.now() - days * 86_400_000));
    const keep = 'SELECT positionid FROM tc_devices WHERE positionid IS NOT NULL';
    const statements =
        conn.type === 'mysql'
            ? {
                  events: `DELETE FROM tc_events WHERE eventtime < '${cutoff}' ORDER BY id LIMIT ${batch}; SELECT ROW_COUNT();`,
                  positions: `DELETE FROM tc_positions WHERE fixtime < '${cutoff}' AND id NOT IN (${keep}) ORDER BY id LIMIT ${batch}; SELECT ROW_COUNT();`,
              }
            : {
                  events: `WITH d AS (DELETE FROM tc_events WHERE id IN (SELECT id FROM tc_events WHERE eventtime < '${cutoff}' ORDER BY id LIMIT ${batch}) RETURNING 1) SELECT count(*) FROM d;`,
                  positions: `WITH d AS (DELETE FROM tc_positions WHERE id IN (SELECT id FROM tc_positions WHERE fixtime < '${cutoff}' AND id NOT IN (${keep}) ORDER BY id LIMIT ${batch}) RETURNING 1) SELECT count(*) FROM d;`,
              };
    const deleted = { events: 0, positions: 0 };
    // Tope de seguridad por ejecución (lo que falte sigue mañana).
    const maxBatches = 5000;
    for (const table of ['events', 'positions']) {
        for (let i = 0; i < maxBatches; i += 1) {
            const output = await query(conn, statements[table], 300_000);
            const count = Number(output.split('\n').pop()) || 0;
            deleted[table] += count;
            if (onProgress) onProgress({ ...deleted, table });
            if (count < batch) break;
            await new Promise((r) => setTimeout(r, pause));
        }
    }
    return { ...deleted, cutoff: `${cutoff} UTC` };
}

module.exports = { parseJdbc, connection, publicInfo, inspect, dump, load, headOf, detectContent, cleanup, query, h2File, INSTALL_HINT };
