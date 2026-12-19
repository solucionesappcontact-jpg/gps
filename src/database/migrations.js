const db = require('./database');

// Migraciones versionadas.
// Cada vez que necesites cambiar la base, agrega un elemento NUEVO al final de
// esta lista. Nunca edites uno que ya se ejecutó: SQLite guarda en
// PRAGMA user_version cuál fue el último aplicado.
const migrations = [
    {
        version: 1,
        name: 'Tablas originales de notificaciones',
        up: `
            CREATE TABLE IF NOT EXISTS notifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                message TEXT NOT NULL,
                urgent INTEGER NOT NULL DEFAULT 0,
                created_by INTEGER NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS notification_recipients (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                notification_id INTEGER NOT NULL,
                user_id INTEGER NOT NULL,
                read_at DATETIME,
                FOREIGN KEY (notification_id) REFERENCES notifications(id) ON DELETE CASCADE,
                UNIQUE (notification_id, user_id)
            );
        `,
    },
    {
        version: 2,
        name: 'Tipo de notificación, índices, cola de envíos y Parqueo Seguro',
        up: `
            ALTER TABLE notifications ADD COLUMN type TEXT NOT NULL DEFAULT 'announcement';

            CREATE INDEX IF NOT EXISTS idx_recipients_user
                ON notification_recipients(user_id, notification_id);

            CREATE INDEX IF NOT EXISTS idx_notifications_created
                ON notifications(created_at);

            -- Cola de envíos: cada mensaje externo (Telegram, Firebase,
            -- WhatsApp...) se guarda aquí y un proceso aparte lo envía con
            -- reintentos. Así una falla externa nunca bloquea la API.
            CREATE TABLE IF NOT EXISTS outbox (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel TEXT NOT NULL,
                recipient TEXT NOT NULL,
                payload TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                attempts INTEGER NOT NULL DEFAULT 0,
                next_attempt_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                last_error TEXT,
                reference TEXT,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                sent_at DATETIME
            );

            CREATE INDEX IF NOT EXISTS idx_outbox_pending
                ON outbox(status, next_attempt_at);

            -- Evita que Parqueo Seguro envíe el bloqueo varias veces
            -- para el mismo vehículo.
            CREATE TABLE IF NOT EXISTS park_safe_triggers (
                device_id INTEGER PRIMARY KEY,
                triggered_at DATETIME NOT NULL,
                status TEXT NOT NULL,
                detail TEXT
            );
        `,
    },
    {
        version: 3,
        name: 'Configuración general (marca: logos, colores, contacto)',
        up: `
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_by INTEGER
            );
        `,
    },
    {
        version: 4,
        name: 'Último acceso de cada usuario (web, web móvil o app)',
        up: `
            CREATE TABLE IF NOT EXISTS user_activity (
                user_id INTEGER PRIMARY KEY,
                last_seen_at DATETIME NOT NULL,
                client TEXT NOT NULL DEFAULT 'web',
                user_agent TEXT,
                ip TEXT
            );
        `,
    },
    {
        version: 5,
        name: 'Gerentes: enlace propio (/e/slug) y dominio propio',
        up: `
            CREATE TABLE IF NOT EXISTS tenants (
                manager_id INTEGER PRIMARY KEY,
                slug TEXT NOT NULL UNIQUE,
                domain TEXT UNIQUE,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `,
    },
    {
        version: 6,
        name: 'Perfiles de GPS: protocolo de cada equipo y datos observados',
        up: `
            CREATE TABLE IF NOT EXISTS device_profiles (
                device_id INTEGER PRIMARY KEY,
                protocol TEXT NOT NULL,
                linked TEXT,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS protocol_samples (
                protocol TEXT PRIMARY KEY,
                attributes TEXT NOT NULL DEFAULT '{}',
                alarms TEXT NOT NULL DEFAULT '[]',
                ignition_seen INTEGER NOT NULL DEFAULT 0,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `,
    },
    {
        version: 7,
        name: 'Biblioteca de íconos personalizados del mapa',
        up: `
            CREATE TABLE IF NOT EXISTS marker_icons (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                type TEXT NOT NULL CHECK (type IN ('rotating', 'normal')),
                file TEXT NOT NULL,
                width INTEGER NOT NULL,
                height INTEGER NOT NULL,
                created_by INTEGER,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `,
    },
    {
        version: 8,
        name: 'Rutas: alertas de inicio, fin y desvío por usuario y estado de cada vehículo',
        up: `
            CREATE TABLE IF NOT EXISTS route_alerts (
                user_id INTEGER NOT NULL,
                type TEXT NOT NULL CHECK (type IN ('routeStart', 'routeEnd', 'routeDeviation')),
                enabled INTEGER NOT NULL DEFAULT 1,
                route_ids TEXT,
                device_ids TEXT,
                channels TEXT NOT NULL DEFAULT '["web"]',
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (user_id, type)
            );
            CREATE TABLE IF NOT EXISTS route_state (
                device_id INTEGER NOT NULL,
                route_id INTEGER NOT NULL,
                at_start INTEGER NOT NULL DEFAULT 0,
                active INTEGER NOT NULL DEFAULT 0,
                deviated INTEGER NOT NULL DEFAULT 0,
                off_count INTEGER NOT NULL DEFAULT 0,
                started_at DATETIME,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (device_id, route_id)
            );
        `,
    },
    {
        version: 9,
        name: 'Foto de cada vehículo (la guarda y optimiza la API)',
        up: `
            CREATE TABLE IF NOT EXISTS device_photos (
                device_id INTEGER PRIMARY KEY,
                file TEXT NOT NULL,
                width INTEGER,
                height INTEGER,
                bytes INTEGER,
                updated_by INTEGER,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `,
    },
    {
        version: 10,
        name: 'Mensajes entre usuarios (chat)',
        up: `
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                from_user INTEGER NOT NULL,
                to_user INTEGER NOT NULL,
                body TEXT NOT NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                read_at DATETIME
            );
            CREATE INDEX IF NOT EXISTS idx_messages_inbox ON messages(to_user, read_at);
            CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(from_user, to_user, id);
        `,
    },
    {
        version: 11,
        name: 'Foto de perfil de cada usuario',
        up: `
            CREATE TABLE IF NOT EXISTS user_photos (
                user_id INTEGER PRIMARY KEY,
                file TEXT NOT NULL,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `,
    },
    {
        version: 12,
        name: 'Respaldos, limpieza del historial y Google Drive',
        up: `
            CREATE TABLE IF NOT EXISTS backup_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS backup_runs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL CHECK (kind IN ('backup', 'cleanup')),
                trigger TEXT NOT NULL DEFAULT 'manual',
                status TEXT NOT NULL DEFAULT 'running',
                step TEXT,
                files TEXT,
                message TEXT,
                details TEXT,
                started_by INTEGER,
                started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                finished_at DATETIME
            );
            CREATE INDEX IF NOT EXISTS idx_backup_runs_kind ON backup_runs(kind, id);
        `,
    },
    {
        version: 13,
        name: 'Plantillas (correos, mensajes cortos, comandos y rutas) y recuperación de contraseña',
        up: `
            CREATE TABLE IF NOT EXISTS templates (
                kind TEXT NOT NULL,
                id TEXT NOT NULL,
                data TEXT NOT NULL,
                updated_by INTEGER,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (kind, id)
            );
            CREATE TABLE IF NOT EXISTS template_marks (
                key TEXT PRIMARY KEY,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS password_tokens (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                used_at INTEGER,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_password_tokens_user ON password_tokens(user_id);
        `,
    },
    {
        version: 14,
        name: 'Sesiones: momento del último cambio de contraseña de cada usuario',
        up: `
            CREATE TABLE IF NOT EXISTS user_session_epochs (
                user_id INTEGER PRIMARY KEY,
                password_changed_at INTEGER NOT NULL,
                changed_by INTEGER,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `,
    },
    {
        version: 15,
        name: 'Servicios y mantenimientos de cada vehículo (con avisos automáticos)',
        up: `
            CREATE TABLE IF NOT EXISTS vehicle_services (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                type TEXT NOT NULL,              -- odometer | hours | days
                interval_value REAL NOT NULL,    -- km, horas o días
                last_value REAL,                 -- odómetro (km) u horas del último servicio
                last_date TEXT,                  -- fecha del último servicio (tipo días)
                notify_before REAL NOT NULL DEFAULT 0,
                renew INTEGER NOT NULL DEFAULT 0,
                description TEXT,
                emails TEXT,
                channels TEXT NOT NULL DEFAULT '["web"]',
                enabled INTEGER NOT NULL DEFAULT 1,
                status TEXT NOT NULL DEFAULT 'ok', -- ok | soon | due
                current_value REAL,
                notified_soon INTEGER NOT NULL DEFAULT 0,
                notified_due INTEGER NOT NULL DEFAULT 0,
                created_by INTEGER,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_vehicle_services_device ON vehicle_services(device_id);

            CREATE TABLE IF NOT EXISTS vehicle_service_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                service_id INTEGER NOT NULL,
                device_id INTEGER NOT NULL,
                event TEXT NOT NULL,             -- soon | due | done | renewed
                value REAL,
                user_id INTEGER,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_vehicle_service_log_service ON vehicle_service_log(service_id);
        `,
    },
    {
        version: 16,
        name: 'Alertas de conducción (Ecodriving) y webhooks de alertas',
        up: `
            -- Alertas de Ecodriving por usuario (como route_alerts).
            CREATE TABLE IF NOT EXISTS eco_alerts (
                user_id INTEGER NOT NULL,
                type TEXT NOT NULL,              -- harshAcceleration | harshBraking | harshCornering | ecoSpeeding
                enabled INTEGER NOT NULL DEFAULT 1,
                device_ids TEXT,
                channels TEXT NOT NULL DEFAULT '["web"]',
                schedule TEXT,
                command TEXT,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (user_id, type)
            );

            -- Webhook de cada alerta de cada usuario.
            -- alert_key: tipo de alerta de ruta / ecodriving, o "notification:<id>"
            -- para las alertas de Traccar (event_type y alarms se copian de ella).
            CREATE TABLE IF NOT EXISTS alert_webhooks (
                user_id INTEGER NOT NULL,
                alert_key TEXT NOT NULL,
                url TEXT NOT NULL,
                secret TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                event_type TEXT,
                alarms TEXT,
                last_status TEXT,
                last_at DATETIME,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (user_id, alert_key)
            );
            CREATE INDEX IF NOT EXISTS idx_alert_webhooks_event ON alert_webhooks(event_type);
        `,
    },
    {
        version: 17,
        name: 'Alertas asignadas por admin/gerente, plantillas y canales propios del gerente',
        up: `
            -- Alertas de la API (rutas / conducción) que un admin o gerente
            -- (owner_id) le asigna a uno de sus usuarios (user_id). El usuario
            -- recibe la alerta del dueño para SUS vehículos y por sus contactos.
            CREATE TABLE IF NOT EXISTS alert_assignments (
                owner_id INTEGER NOT NULL,
                kind TEXT NOT NULL,              -- route | eco
                type TEXT NOT NULL,              -- routeStart, harshBraking, ...
                user_id INTEGER NOT NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (owner_id, kind, type, user_id)
            );
            CREATE INDEX IF NOT EXISTS idx_alert_assignments_user ON alert_assignments(user_id);

            -- Plantillas propias de cada gerente (encima de las del admin).
            CREATE TABLE IF NOT EXISTS tenant_templates (
                manager_id INTEGER NOT NULL,
                kind TEXT NOT NULL,
                id TEXT NOT NULL,
                data TEXT NOT NULL,
                updated_by INTEGER,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (manager_id, kind, id)
            );

            -- Canales propios de cada gerente para las alertas de la API
            -- (telegram | whatsapp | email). config: JSON con sus datos.
            CREATE TABLE IF NOT EXISTS tenant_channels (
                manager_id INTEGER NOT NULL,
                channel TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                config TEXT NOT NULL DEFAULT '{}',
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (manager_id, channel)
            );
        `,
    },
    {
        version: 18,
        name: 'Eventos de las cámaras (ADAS/DSM) con sus fotos y videos',
        up: `
            -- Cada evento que envía una cámara (fatiga, celular, choque
            -- frontal, salida de carril…). alarm_label: identificación de
            -- 16 bytes del equipo (hex); alarm_number: el número que le da
            -- la plataforma al pedir los adjuntos (0x9208).
            CREATE TABLE IF NOT EXISTS video_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id INTEGER NOT NULL,
                category TEXT NOT NULL,          -- adas | dsm | bsd
                code INTEGER NOT NULL DEFAULT 0, -- código del equipo
                type TEXT NOT NULL,              -- fcw, ldw, fatigue, phone…
                level INTEGER,
                speed REAL,
                latitude REAL,
                longitude REAL,
                event_time DATETIME NOT NULL,
                alarm_label TEXT,
                alarm_number TEXT,
                attachments_expected INTEGER NOT NULL DEFAULT 0,
                attachments_status TEXT,         -- requested | receiving | done | error | none
                attachments_note TEXT,
                status TEXT NOT NULL DEFAULT 'new', -- new | reviewed
                reviewed_by INTEGER,
                reviewed_at DATETIME,
                note TEXT,
                source TEXT NOT NULL DEFAULT 'traccar', -- traccar | gateway
                position_id INTEGER,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_video_events_time ON video_events(event_time);
            CREATE INDEX IF NOT EXISTS idx_video_events_device_time ON video_events(device_id, event_time);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_video_events_label ON video_events(device_id, category, alarm_label);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_video_events_number ON video_events(alarm_number);

            -- Fotos y videos de cada evento (los sube la cámara al servidor
            -- de adjuntos). path: relativo a VIDEO_EVENTS_DIR.
            CREATE TABLE IF NOT EXISTS video_event_files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_id INTEGER NOT NULL REFERENCES video_events(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                kind TEXT NOT NULL,              -- image | video | audio | text | other
                channel INTEGER,
                size INTEGER NOT NULL DEFAULT 0,
                received INTEGER NOT NULL DEFAULT 0,
                complete INTEGER NOT NULL DEFAULT 0,
                path TEXT,
                mime TEXT,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (event_id, name)
            );
            CREATE INDEX IF NOT EXISTS idx_video_event_files_event ON video_event_files(event_id);
        `,
    },
    {
        version: 19,
        name: 'Grabación en la nube: bloques de video guardados en el servidor',
        up: `
            -- Cada bloque (≈1 minuto) que grabó el servidor de un canal.
            -- Horas en milisegundos desde 1970 (UTC). path: relativo a
            -- VIDEO_RECORD_DIR.
            CREATE TABLE IF NOT EXISTS video_recordings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id INTEGER NOT NULL,
                channel INTEGER NOT NULL,
                start_time INTEGER NOT NULL,
                end_time INTEGER NOT NULL,
                size INTEGER NOT NULL DEFAULT 0,
                path TEXT NOT NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_video_recordings_device ON video_recordings(device_id, channel, start_time);
            CREATE INDEX IF NOT EXISTS idx_video_recordings_end ON video_recordings(end_time);
        `,
    },
    {
        version: 20,
        name: 'Registro de comandos enviados y bitácora de avisos',
        up: `
            -- Cada comando que una persona envía desde la plataforma (tarjeta de
            -- controles, comandos personalizados o guardados, video…). Sirve para
            -- el reporte «Comandos enviados»: quién, a qué vehículo, cuándo y desde dónde.
            CREATE TABLE IF NOT EXISTS command_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                user_name TEXT,
                device_id INTEGER NOT NULL,
                device_name TEXT,
                type TEXT NOT NULL,
                description TEXT,
                source TEXT NOT NULL DEFAULT 'control',
                client TEXT NOT NULL DEFAULT 'web',
                ip TEXT,
                user_agent TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_command_log_time ON command_log(created_at);
            CREATE INDEX IF NOT EXISTS idx_command_log_user ON command_log(user_id, created_at);

            -- Cada anuncio enviado desde Mostrar anuncio (reporte «Avisos enviados»).
            CREATE TABLE IF NOT EXISTS announcement_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_by INTEGER NOT NULL,
                created_by_name TEXT,
                title TEXT NOT NULL,
                message TEXT NOT NULL,
                channels TEXT NOT NULL DEFAULT '[]',
                urgent INTEGER NOT NULL DEFAULT 0,
                all_users INTEGER NOT NULL DEFAULT 0,
                recipients INTEGER NOT NULL DEFAULT 0,
                recipient_names TEXT,
                result TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_announcement_log_time ON announcement_log(created_at);
        `,
    },
    {
        version: 21,
        name: 'Alertas de sensores EYE (Teltonika BLE)',
        up: `
            -- Alertas de sensores EYE por usuario (como eco_alerts).
            CREATE TABLE IF NOT EXISTS eye_alerts (
                user_id INTEGER NOT NULL,
                type TEXT NOT NULL,              -- eyeRange | eyeDoor | eyeMovement | eyeBattery | eyeOffline
                enabled INTEGER NOT NULL DEFAULT 1,
                device_ids TEXT,
                channels TEXT NOT NULL DEFAULT '["web"]',
                schedule TEXT,
                command TEXT,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (user_id, type)
            );
        `,
    },
    {
        version: 22,
        name: 'Asistente virtual del chat (botones y estado por usuario)',
        up: `
            -- Botones de respuesta rápida, tarjetas y demás datos de un mensaje del asistente.
            ALTER TABLE messages ADD COLUMN meta TEXT;

            -- En qué paso de la conversación con el asistente está cada usuario.
            CREATE TABLE IF NOT EXISTS assistant_state (
                user_id INTEGER PRIMARY KEY,
                state TEXT NOT NULL DEFAULT '{}',
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `,
    },
    {
        version: 23,
        name: 'Reportes programados (generados por la API) y avisos con botón',
        up: `
            -- Botón del aviso en el centro de notificaciones (p. ej. descargar un reporte).
            ALTER TABLE notifications ADD COLUMN link TEXT;
            ALTER TABLE notifications ADD COLUMN link_text TEXT;

            -- Lo que cada administrador o gerente programó.
            CREATE TABLE IF NOT EXISTS scheduled_reports (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                manager_id INTEGER,
                name TEXT NOT NULL,
                type TEXT NOT NULL,
                format TEXT NOT NULL DEFAULT 'pdf',
                frequency TEXT NOT NULL DEFAULT 'daily',
                hour INTEGER NOT NULL DEFAULT 7,
                weekday INTEGER NOT NULL DEFAULT 1,
                monthday INTEGER NOT NULL DEFAULT 1,
                device_ids TEXT NOT NULL DEFAULT '[]',
                group_ids TEXT NOT NULL DEFAULT '[]',
                emails TEXT NOT NULL DEFAULT '[]',
                enabled INTEGER NOT NULL DEFAULT 1,
                last_run_at DATETIME,
                last_run_day TEXT,
                last_status TEXT,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_scheduled_reports_user ON scheduled_reports(user_id);

            -- Cada archivo generado (se guarda 30 días).
            CREATE TABLE IF NOT EXISTS scheduled_report_runs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                report_id INTEGER,
                user_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                type TEXT NOT NULL,
                format TEXT NOT NULL,
                period_from TEXT NOT NULL,
                period_to TEXT NOT NULL,
                device_count INTEGER NOT NULL DEFAULT 0,
                rows INTEGER NOT NULL DEFAULT 0,
                file_name TEXT,
                file_path TEXT,
                file_size INTEGER NOT NULL DEFAULT 0,
                token TEXT NOT NULL UNIQUE,
                status TEXT NOT NULL DEFAULT 'ok',
                error TEXT,
                email_status TEXT,
                trigger_kind TEXT NOT NULL DEFAULT 'auto',
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                expires_at DATETIME NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_scheduled_report_runs_user ON scheduled_report_runs(user_id, id);
        `,
    },
    {
        version: 24,
        name: 'Índices para la limpieza diaria y la campana de avisos',
        up: `
            -- Avisos de la campana: los más nuevos primero, sin ordenar todo.
            CREATE INDEX IF NOT EXISTS idx_notifications_created_id ON notifications(created_at, id);
            -- Limpieza diaria (ver modules/retention): borrar por fecha sin recorrer la tabla.
            CREATE INDEX IF NOT EXISTS idx_outbox_created ON outbox(created_at);
            CREATE INDEX IF NOT EXISTS idx_vehicle_service_log_time ON vehicle_service_log(created_at);
            CREATE INDEX IF NOT EXISTS idx_route_state_updated ON route_state(updated_at);
            CREATE INDEX IF NOT EXISTS idx_template_marks_created ON template_marks(created_at);
        `,
    },
    {
        version: 25,
        name: 'RNDC: tiempos logísticos reportados como empresa de monitoreo de flota',
        up: `
            -- Una cuenta del RNDC por gerente (manager_id 0 = cuenta general del administrador).
            -- username y password se guardan cifrados (AES-256-GCM, ver modules/rndc/secret.js).
            CREATE TABLE IF NOT EXISTS rndc_accounts (
                manager_id INTEGER PRIMARY KEY,
                enabled INTEGER NOT NULL DEFAULT 0,
                environment TEXT NOT NULL DEFAULT 'pruebas',  -- pruebas | produccion
                username TEXT NOT NULL DEFAULT '',
                password TEXT NOT NULL DEFAULT '',
                nit TEXT NOT NULL DEFAULT '',                  -- NIT de la empresa de monitoreo (numidgps)
                radius_m INTEGER NOT NULL DEFAULT 200,          -- radio de la geocerca de cada punto
                auto_novelties INTEGER NOT NULL DEFAULT 1,
                last_poll_at DATETIME,
                last_poll_ok INTEGER,
                last_poll_message TEXT,
                last_all_at DATETIME,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            );

            -- Manifiestos donde una empresa de transporte nos autorizó a monitorear.
            CREATE TABLE IF NOT EXISTS rndc_manifests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                manager_id INTEGER NOT NULL,
                radicado TEXT NOT NULL,                        -- ingresoidmanifiesto (llave única del RNDC)
                number TEXT,
                transport_nit TEXT,
                plate TEXT NOT NULL,
                device_id INTEGER,
                status TEXT NOT NULL DEFAULT 'active',         -- active | suspended | done
                suspended_reason TEXT,
                no_device_since DATETIME,
                novelty2_sent INTEGER NOT NULL DEFAULT 0,
                informed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (manager_id, radicado)
            );
            CREATE INDEX IF NOT EXISTS idx_rndc_manifests_status ON rndc_manifests(status, manager_id);

            -- Puntos de control de cada manifiesto (1 = cargue, 2 = descargue...).
            CREATE TABLE IF NOT EXISTS rndc_points (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                manifest_id INTEGER NOT NULL,
                code INTEGER NOT NULL,
                address TEXT,
                municipality TEXT,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                appointment_at DATETIME,                       -- cita (UTC); vacía en puntos intermedios
                agreed_minutes INTEGER,
                state TEXT NOT NULL DEFAULT 'pending',         -- pending | inside | departed | no_exit | novelty | expired
                arrived_at DATETIME,
                arrival_lat REAL,
                arrival_lon REAL,
                departed_at DATETIME,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (manifest_id) REFERENCES rndc_manifests(id) ON DELETE CASCADE,
                UNIQUE (manifest_id, code)
            );

            -- Cola de envíos al RNDC (propia: los reintentos duran hasta 72 horas).
            CREATE TABLE IF NOT EXISTS rndc_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                manager_id INTEGER NOT NULL,
                manifest_id INTEGER NOT NULL,
                point_id INTEGER,
                kind TEXT NOT NULL,                            -- rmm | rnmm | anulacion
                payload TEXT NOT NULL,                         -- JSON con las variables del XML
                status TEXT NOT NULL DEFAULT 'pending',        -- pending | sent | rejected | expired
                attempts INTEGER NOT NULL DEFAULT 0,
                next_attempt_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                deadline_at DATETIME,
                last_error TEXT,
                rndc_id TEXT,                                  -- radicado que devuelve el RNDC
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                sent_at DATETIME
            );
            CREATE INDEX IF NOT EXISTS idx_rndc_events_pending ON rndc_events(status, next_attempt_at);
            CREATE INDEX IF NOT EXISTS idx_rndc_events_manifest ON rndc_events(manifest_id);
        `,
    },
    {
        version: 26,
        name: 'RNDC: permanencia mínima para dar por llegado un vehículo',
        up: `ALTER TABLE rndc_accounts ADD COLUMN min_dwell_minutes INTEGER NOT NULL DEFAULT 5;`,
    },
];

function runMigrations() {
    const current = db.pragma('user_version', { simple: true });

    for (const migration of migrations) {
        if (migration.version <= current) {
            continue;
        }
        db.transaction(() => {
            db.exec(migration.up);
            db.pragma(`user_version = ${migration.version}`);
        })();
        console.log(`[DB] Migración ${migration.version} aplicada: ${migration.name}`);
    }
}

module.exports = { runMigrations };
