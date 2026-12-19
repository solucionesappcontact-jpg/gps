const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..', '..');

// Carga el archivo .env de la carpeta de la API, sin importar desde qué
// carpeta se arranque (pm2, systemd, terminal...).
const envFile = path.join(ROOT_DIR, '.env');
try {
    require('dotenv').config({ path: envFile, quiet: true });
} catch {
    try {
        process.loadEnvFile(envFile);
    } catch {
        // Sin archivo .env: se usan las variables del sistema.
    }
}

const list = (value) =>
    String(value || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);

// Días de retención: vacío = valor por defecto; 0 = no borrar nunca.
const days = (value, fallback) => {
    if (value === undefined || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const traccarUrl = (process.env.TRACCAR_URL || 'http://127.0.0.1:8082').replace(/\/+$/, '');

module.exports = {
    rootDir: ROOT_DIR,

    port: Number(process.env.PORT) || 3001,

    companyName: process.env.COMPANY_NAME || 'Velozatech',

    locale: process.env.LOCALE || 'es-EC',
    timeZone: process.env.TIMEZONE || 'America/Guayaquil',

    databaseFile: path.resolve(
        ROOT_DIR,
        process.env.DATABASE_FILE || 'database/app.db',
    ),

    // Carpeta donde se guardan los archivos subidos (logos, fondo, favicon).
    uploadsDir: path.resolve(ROOT_DIR, process.env.UPLOADS_DIR || 'uploads'),

    // Orígenes que pueden llamar a la API desde otro dominio.
    // Si el frontend y la API están en el mismo dominio (lo normal con nginx)
    // déjalo vacío.
    corsOrigins: list(process.env.CORS_ORIGINS),

    traccar: {
        url: traccarUrl,
        // Usuario de servicio (administrador) que usa la API para enviar
        // comandos y leer dispositivos. Mejor un token que email/clave.
        serviceToken: process.env.TRACCAR_SERVICE_TOKEN || '',
        serviceEmail: process.env.TRACCAR_SERVICE_EMAIL || '',
        servicePassword: process.env.TRACCAR_SERVICE_PASSWORD || '',
        timeoutMs: Number(process.env.TRACCAR_TIMEOUT_MS) || 10000,
    },

    // Clave secreta que Traccar debe enviar al reenviar posiciones y eventos.
    forwardSecret: process.env.FORWARD_SECRET || '',

    // Cola de lo que reenvía Traccar: posiciones procesadas a la vez y cuántas
    // pueden esperar antes de quedarse solo con la más nueva de cada vehículo.
    ingest: {
        concurrency: Number(process.env.INGEST_CONCURRENCY) || 8,
        maxQueue: Number(process.env.INGEST_MAX_QUEUE) || 5000,
    },

    // Limpieza diaria de la base (días que se guarda cada cosa; 0 = no borrar).
    retention: {
        outboxDays: days(process.env.RETENTION_OUTBOX_DAYS, 30),
        notificationsDays: days(process.env.RETENTION_NOTIFICATIONS_DAYS, 90),
        commandLogDays: days(process.env.RETENTION_COMMAND_LOG_DAYS, 365),
        logsDays: days(process.env.RETENTION_LOGS_DAYS, 365),
    },

    telegram: {
        enabled: process.env.TELEGRAM_ENABLED === 'true',
        botToken: process.env.TELEGRAM_BOT_TOKEN || '',
        apiUrl: (process.env.TELEGRAM_API_URL || 'https://api.telegram.org').replace(/\/+$/, ''),
    },

    // Reporte de tiempos logísticos al RNDC (Ministerio de Transporte), como
    // Empresa de Monitoreo de Flota. Ver docs/RNDC.md.
    rndc: {
        // Clave para cifrar usuario y contraseña del RNDC en la base de datos.
        secretKey: process.env.RNDC_SECRET_KEY || '',
        // Direcciones del web service SOAP (Guía de monitoreo de flota v8).
        urls: {
            produccion: process.env.RNDC_URL_PRODUCCION || 'http://rndcws.mintransporte.gov.co:8080/soap/IBPMServices',
            contingencia: process.env.RNDC_URL_CONTINGENCIA || 'http://rndcws2.mintransporte.gov.co:8080/soap/IBPMServices',
            pruebas: process.env.RNDC_URL_PRUEBAS || 'http://plc.mintransporte.gov.co:8080/soap/IBPMServices',
        },
        timeoutMs: Number(process.env.RNDC_TIMEOUT_MS) || 30000,
        // Minutos entre consultas de manifiestos (el RNDC responde GPS200 si es menos de 15).
        pollMinutes: Math.max(15, Number(process.env.RNDC_POLL_MINUTES) || 15),
        enabled: process.env.RNDC_ENABLED !== 'false',
        // Llave para que otra plataforma (p. ej. Ruta) consulte los manifiestos en solo lectura.
        integrationKey: process.env.RNDC_INTEGRATION_KEY || '',
    },

    sessionCacheSeconds: Number(process.env.SESSION_CACHE_SECONDS) || 30,

    // Archivo de configuración de Traccar que la API edita (solo canales y
    // ajustes de alertas) y cómo reiniciar Traccar para que los lea.
    traccarConfig: {
        file: process.env.TRACCAR_CONFIG_FILE || '/opt/traccar/conf/traccar.xml',
        restartCommand: process.env.TRACCAR_RESTART_COMMAND || 'systemctl restart traccar',
        // Segundos que se espera a que Traccar vuelva a responder.
        restartTimeout: Number(process.env.TRACCAR_RESTART_TIMEOUT) || 120,
    },

    // Respaldos (Servidor › Respaldos): carpeta, programas de volcado y
    // Google Drive. Todo es opcional; los valores por defecto sirven.
    backups: {
        dir: path.resolve(ROOT_DIR, process.env.BACKUP_DIR || 'backups'),
        // Programas del sistema (se pueden cambiar por una ruta completa).
        mysqldumpBin: process.env.BACKUP_MYSQLDUMP_BIN || 'mysqldump',
        mysqlBin: process.env.BACKUP_MYSQL_BIN || 'mysql',
        pgDumpBin: process.env.BACKUP_PGDUMP_BIN || 'pg_dump',
        psqlBin: process.env.BACKUP_PSQL_BIN || 'psql',
        // Carpeta de instalación de Traccar (para la base H2). Por defecto:
        // la carpeta que contiene conf/traccar.xml.
        traccarDir: process.env.TRACCAR_INSTALL_DIR || '',
        // Borrado del historial por lotes (no bloquea a Traccar).
        cleanupBatch: Number(process.env.BACKUP_CLEANUP_BATCH) || 10000,
        cleanupPauseMs: Number(process.env.BACKUP_CLEANUP_PAUSE_MS) || 300,
        // Restaurar la base de la plataforma: la API se reinicia sola al
        // terminar (systemd, Docker o pm2 la vuelven a encender). Solo las
        // pruebas lo apagan (BACKUP_RESTORE_EXIT=false).
        restoreExit: process.env.BACKUP_RESTORE_EXIT !== 'false',
        // Tamaño máximo de un respaldo subido desde el navegador (GB).
        uploadMaxBytes: (Number(process.env.BACKUP_UPLOAD_MAX_GB) || 20) * 1024 ** 3,
    },

    // Dirección pública de la API (para el enlace de vuelta de Google).
    // Ej.: https://rastreo.tudominio.com/platform-api   (opcional)
    // Webhooks de alertas: por seguridad no se permiten direcciones internas
    // (localhost, 192.168.x.x, 10.x.x.x…) salvo que esto sea true.
    webhookAllowPrivate: process.env.WEBHOOK_ALLOW_PRIVATE === 'true',

    publicApiUrl: (process.env.PUBLIC_API_URL || '').replace(/\/+$/, ''),

    // Video de cámaras JT1078 (ver docs/VIDEO.md).
    video: {
        enabled: process.env.VIDEO_ENABLED !== 'false',
        // IP o dominio PÚBLICO al que la cámara envía el video y los comandos.
        publicHost: process.env.VIDEO_PUBLIC_HOST || '',
        // Puerto del receptor de video (JT1078) y de la pasarela JT808
        // (segundo servidor de las cámaras que lo permiten).
        mediaPort: Number(process.env.VIDEO_MEDIA_PORT) || 6025,
        gatewayPort: Number(process.env.VIDEO_GATEWAY_PORT) || 6026,
        gatewayEnabled: process.env.VIDEO_GATEWAY_ENABLED !== 'false',
        ffmpeg: process.env.VIDEO_FFMPEG || 'ffmpeg',
        hlsDir: path.resolve(ROOT_DIR, process.env.VIDEO_HLS_DIR || 'data/video'),
        maxSessions: Number(process.env.VIDEO_MAX_SESSIONS) || 16,
        // Sin latido del navegador por este tiempo, el video se corta.
        idleMs: (Number(process.env.VIDEO_IDLE_SECONDS) || 40) * 1000,
        connectTimeoutMs: (Number(process.env.VIDEO_CONNECT_TIMEOUT_SECONDS) || 30) * 1000,
        stallMs: 20000,
        viewerTtlMs: 60000,
        // Tope de líneas por minuto de cada tipo de aviso de diagnóstico de
        // las cámaras en el registro ([EVENTOS] …), para que no se llene.
        logLinesPerMinute: Number(process.env.VIDEO_LOG_LINES_PER_MINUTE) || 120,
        // Eventos ADAS/DSM: servidor de ADJUNTOS (fotos y videos de cada
        // evento, norma T/JSATL12). La cámara se conecta aquí cuando se le
        // pide (comando 0x9208). Abre este puerto TCP en el firewall.
        attachmentPort: Number(process.env.VIDEO_ATTACHMENT_PORT) || 6027,
        attachmentEnabled: process.env.VIDEO_ATTACHMENT_ENABLED !== 'false',
        eventsDir: path.resolve(ROOT_DIR, process.env.VIDEO_EVENTS_DIR || 'data/video-events'),
        // Días que se guardan los eventos y sus fotos/videos.
        eventsDays: Number(process.env.VIDEO_EVENTS_DAYS) || 90,
        // Tamaño máximo de cada adjunto (MB).
        attachmentMaxMb: Number(process.env.VIDEO_ATTACHMENT_MAX_MB) || 60,
        // Grabación en la nube (en este servidor): carpeta, largo de cada
        // bloque, minutos que sigue grabando tras apagar el motor, cada
        // cuánto se revisa y hasta qué % de disco se usa (luego borra lo
        // más viejo).
        recordDir: path.resolve(ROOT_DIR, process.env.VIDEO_RECORD_DIR || 'data/video-recordings'),
        recordSegmentSeconds: Number(process.env.VIDEO_RECORD_SEGMENT_SECONDS) || 60,
        recordGraceSeconds: Number(process.env.VIDEO_RECORD_GRACE_SECONDS) || 120,
        recordTickSeconds: Number(process.env.VIDEO_RECORD_TICK_SECONDS) || 15,
        recordMaxDiskPercent: Number(process.env.VIDEO_RECORD_MAX_DISK_PERCENT) || 85,
    },

    google: {
        authUrl: process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
        oauthBase: (process.env.GOOGLE_OAUTH_BASE || 'https://oauth2.googleapis.com').replace(/\/+$/, ''),
        driveBase: (process.env.GOOGLE_DRIVE_BASE || 'https://www.googleapis.com').replace(/\/+$/, ''),
    },

};
