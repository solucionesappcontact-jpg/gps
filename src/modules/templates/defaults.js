// ===================================================================
// PLANTILLAS DE FÁBRICA
// ===================================================================
// Lo que el administrador no cambió se toma de aquí ("Restaurar original"
// vuelve a esto). Cada variable trae un ejemplo para la vista previa.
// ===================================================================

const V = (name, label, sample) => ({ name, label, sample });

const COMMON_EMAIL = [V('company', 'Empresa', 'Velozatech'), V('link', 'Enlace del botón', 'https://rastreo.ejemplo.com')];

// ---------- 1. Correos (los envía esta API) ----------
const EMAIL = {
    accountCreated: {
        name: 'Cuenta creada',
        description: 'Cuando un administrador o gerente crea un usuario.',
        icon: 'person',
        vars: [V('user', 'Nombre del usuario', 'María Pérez'), V('email', 'Correo (usuario)', 'maria@correo.com'), V('password', 'Contraseña (solo si se eligió enviarla)', 'Clave2026'), ...COMMON_EMAIL],
        defaults: {
            subject: '¡Bienvenido a {{company}}! Tu cuenta está lista',
            heading: 'Tu cuenta está lista',
            body:
                'Hola **{{user}}**,\n\n' +
                'Se creó tu cuenta en la plataforma de rastreo de **{{company}}**. Desde ahora puedes ver tus vehículos en tiempo real, recibir alertas y revisar tus recorridos desde la web o el celular.\n\n' +
                '**Usuario:** {{email}}{{#password}}\n**Contraseña:** {{password}}{{/password}}\n\n' +
                '{{#password}}Por seguridad, te recomendamos cambiar la contraseña la primera vez que ingreses.{{/password}}',
            button: 'Ingresar a la plataforma',
        },
    },
    passwordReset: {
        name: 'Recuperar contraseña',
        description: 'Enlace para crear una contraseña nueva (vence en 1 hora y sirve una sola vez).',
        icon: 'key',
        vars: [V('user', 'Nombre del usuario', 'María Pérez'), V('email', 'Correo', 'maria@correo.com'), V('expiresIn', 'Vigencia del enlace', '1 hora'), ...COMMON_EMAIL],
        defaults: {
            subject: 'Restablece tu contraseña de {{company}}',
            heading: '¿Olvidaste tu contraseña?',
            body:
                'Hola **{{user}}**,\n\n' +
                'Recibimos una solicitud para restablecer la contraseña de tu cuenta **{{email}}**. Haz clic en el botón para crear una nueva.\n\n' +
                'El enlace vence en **{{expiresIn}}** y solo se puede usar una vez. Si no fuiste tú, ignora este correo: tu contraseña no cambiará.',
            button: 'Crear nueva contraseña',
        },
    },
    userExpiration: {
        name: 'Cuenta por vencer',
        description: 'Aviso automático antes de que venza la cuenta de un usuario.',
        icon: 'event',
        vars: [V('user', 'Nombre del usuario', 'María Pérez'), V('email', 'Correo', 'maria@correo.com'), V('expiration', 'Fecha de vencimiento', '15/10/2026'), V('daysText', 'Tiempo que falta', '3 días'), ...COMMON_EMAIL],
        defaults: {
            subject: 'Tu cuenta de {{company}} vence en {{daysText}}',
            heading: 'Tu cuenta está por vencer',
            body:
                'Hola **{{user}}**,\n\n' +
                'Te recordamos que tu cuenta **{{email}}** vence el **{{expiration}}** (en {{daysText}}).\n\n' +
                'Para seguir viendo tus vehículos y recibiendo alertas sin interrupciones, comunícate con nosotros y renuévala a tiempo.',
            button: 'Ir a la plataforma',
        },
    },
    deviceExpiration: {
        name: 'Dispositivo por vencer',
        description: 'Aviso automático a los usuarios de un vehículo antes de que venza su servicio.',
        icon: 'car',
        vars: [V('user', 'Nombre del usuario', 'María Pérez'), V('vehicle', 'Vehículo', 'Hilux ABC-1234'), V('expiration', 'Fecha de vencimiento', '15/10/2026'), V('daysText', 'Tiempo que falta', '7 días'), ...COMMON_EMAIL],
        defaults: {
            subject: 'El servicio de {{vehicle}} vence en {{daysText}}',
            heading: 'Un vehículo está por vencer',
            body:
                'Hola **{{user}}**,\n\n' +
                'El servicio de rastreo del vehículo **{{vehicle}}** vence el **{{expiration}}** (en {{daysText}}).\n\n' +
                'Renuévalo a tiempo para no perder la ubicación en tiempo real, las alertas ni el historial de recorridos.',
            button: 'Ver mis vehículos',
        },
    },
    registered: {
        name: 'Registro desde el inicio de sesión',
        description: 'Bienvenida cuando un cliente se registra solo desde la pantalla de ingreso.',
        icon: 'welcome',
        vars: [V('user', 'Nombre del usuario', 'María Pérez'), V('email', 'Correo', 'maria@correo.com'), ...COMMON_EMAIL],
        defaults: {
            subject: '¡Gracias por registrarte en {{company}}!',
            heading: '¡Bienvenido!',
            body:
                'Hola **{{user}}**,\n\n' +
                'Tu registro en **{{company}}** se completó correctamente. Ya puedes ingresar con tu correo **{{email}}** y la contraseña que elegiste.\n\n' +
                'Si necesitas ayuda para agregar tu primer vehículo, escríbenos y con gusto te ayudamos.',
            button: 'Iniciar sesión',
        },
    },
    scheduledReport: {
        name: 'Reporte programado',
        description: 'Correo con el reporte programado (PDF o Excel) adjunto y el botón para descargarlo.',
        icon: 'report',
        vars: [
            V('user', 'Nombre del usuario', 'María Pérez'), V('report', 'Nombre del reporte', 'Viajes semanal'), V('type', 'Tipo de reporte', 'Viajes'),
            V('period', 'Período que cubre', '06 oct 2026 al 12 oct 2026'), V('vehicles', 'Vehículos', 'Camioneta 1, Camión 2'), V('format', 'Formato', 'PDF'),
            V('expires', 'Cuánto tiempo queda disponible', '30 días'), V('date', 'Fecha de envío', '13/10/2026 07:00'), ...COMMON_EMAIL,
        ],
        defaults: {
            subject: 'Reporte listo: {{report}} ({{period}})',
            heading: 'Tu reporte está listo',
            body:
                'Hola **{{user}}**,\n\n' +
                'Ya se generó el reporte **{{report}}** ({{type}}, {{format}}) que programaste en **{{company}}**.\n\n' +
                '**Período:** {{period}}\n**Vehículos:** {{vehicles}}\n\n' +
                'Va adjunto a este correo y también puedes descargarlo con el botón (disponible {{expires}}). Lo encuentras además en el centro de notificaciones de la plataforma.\n\n' +
                'Generado el {{date}}.',
            button: 'Descargar reporte',
        },
    },
    share: {
        name: 'Compartir ubicación por correo',
        description: 'Cuando alguien comparte un vehículo desde «Compartir → Correo».',
        icon: 'share',
        vars: [V('sender', 'Quién comparte', 'María Pérez'), V('vehicle', 'Vehículo', 'Hilux ABC-1234'), V('until', 'Disponible hasta', '06/10/2026 18:30'), V('message', 'Mensaje personal (opcional)', 'Te comparto dónde voy.'), ...COMMON_EMAIL],
        defaults: {
            subject: '{{sender}} compartió contigo la ubicación de {{vehicle}}',
            heading: 'Ubicación en tiempo real',
            body:
                'Hola,\n\n' +
                '**{{sender}}** compartió contigo la ubicación en tiempo real del vehículo **{{vehicle}}**.\n\n' +
                '{{#message}}“{{message}}”{{/message}}\n\n' +
                'El enlace estará disponible hasta el **{{until}}**. No necesitas usuario ni contraseña para abrirlo.',
            button: 'Ver ubicación en el mapa',
        },
    },
};

// ---------- 2. Mensajes cortos de Traccar (SMS/WhatsApp, Telegram, Push) ----------
const SHORT_VARS = {
    vehicle: V('vehicle', 'Vehículo', 'Hilux ABC-1234'),
    event: V('event', 'Evento', 'Encendido'),
    time: V('time', 'Fecha y hora', '06/10/2026 14:35'),
    address: V('address', 'Dirección (o coordenadas)', 'Av. 9 de Octubre 100, Guayaquil'),
    mapUrl: V('mapUrl', 'Enlace a Google Maps', 'https://www.google.com/maps?q=-2.1894,-79.8891'),
    speed: V('speed', 'Velocidad', '92 km/h'),
    geofence: V('geofence', 'Geozona', 'Matriz Centro'),
    alarm: V('alarm', 'Tipo de alarma', 'Corte de energía'),
    driver: V('driver', 'Conductor', 'Carlos Ruiz'),
    maintenance: V('maintenance', 'Mantenimiento', 'Cambio de aceite'),
    result: V('result', 'Respuesta del equipo', 'Relay ON'),
    user: V('user', 'Usuario que recibe', 'María Pérez'),
    company: V('company', 'Empresa', 'Velozatech'),
};

const base = ['vehicle', 'event', 'time', 'address', 'mapUrl', 'speed', 'user', 'company'];

const shortBody = (first, extra = '') =>
    `${first}\n🚗 Vehículo: {{vehicle}}${extra}\n🕒 Hora: {{time}}\n📍 Ubicación: {{address}}\n🗺️ Ver en el mapa: {{mapUrl}}`;

const SHORT = {
    deviceOnline: { name: 'En línea', event: 'En línea', vars: base, body: shortBody('🟢 {{event}}') },
    deviceOffline: { name: 'Fuera de línea', event: 'Fuera de línea', vars: base, body: shortBody('🔴 {{event}}') },
    deviceUnknown: { name: 'Estado desconocido', event: 'Estado desconocido', vars: base, body: shortBody('⚪ {{event}}') },
    deviceInactive: { name: 'Inactivo', event: 'Inactivo', vars: base, body: shortBody('💤 {{event}}') },
    deviceMoving: { name: 'En movimiento', event: 'En movimiento', vars: base, body: shortBody('🚀 {{event}}', '\n💨 Velocidad: {{speed}}') },
    deviceStopped: { name: 'Detenido', event: 'Detenido', vars: base, body: shortBody('🛑 {{event}}') },
    deviceOverspeed: {
        name: 'Exceso de velocidad',
        event: 'Exceso de velocidad',
        vars: [...base, 'geofence'],
        body: shortBody('⚠️ {{event}}', '\n💨 Velocidad: {{speed}}{{#geofence}}\n🧭 Zona: {{geofence}}{{/geofence}}'),
    },
    ignitionOn: { name: 'Motor encendido', event: 'Motor encendido', vars: base, body: shortBody('🔑 {{event}}') },
    ignitionOff: { name: 'Motor apagado', event: 'Motor apagado', vars: base, body: shortBody('⏹️ {{event}}') },
    geofenceEnter: { name: 'Entrada a geozona', event: 'Entró a la geozona', vars: [...base, 'geofence'], body: shortBody('📥 {{event}} {{geofence}}') },
    geofenceExit: { name: 'Salida de geozona', event: 'Salió de la geozona', vars: [...base, 'geofence'], body: shortBody('📤 {{event}} {{geofence}}') },
    // Traccar 6.16+: pasó por la geozona entre dos posiciones (event.geofence.segmentCrossing).
    geofenceCrossed: { name: 'Cruce de geozona', event: 'Cruzó la geozona', vars: [...base, 'geofence'], body: shortBody('↔️ {{event}} {{geofence}}') },
    alarm: { name: 'Alarma', event: 'Alarma', vars: [...base, 'alarm'], body: shortBody('🚨 {{event}}: {{alarm}}') },
    deviceFuelDrop: { name: 'Baja de combustible', event: 'Baja de combustible', vars: base, body: shortBody('⛽ {{event}}') },
    deviceFuelIncrease: { name: 'Carga de combustible', event: 'Carga de combustible', vars: base, body: shortBody('⛽ {{event}}') },
    maintenance: { name: 'Mantenimiento', event: 'Mantenimiento requerido', vars: [...base, 'maintenance'], body: shortBody('🔧 {{event}}: {{maintenance}}') },
    driverChanged: { name: 'Cambio de conductor', event: 'Cambio de conductor', vars: [...base, 'driver'], body: shortBody('🧑‍✈️ {{event}}', '\n👤 Conductor: {{driver}}') },
    commandResult: { name: 'Respuesta de comando', event: 'Respuesta de comando', vars: [...base, 'result'], body: shortBody('📟 {{event}}', '\n💬 Respuesta: {{result}}') },
};

// Cuándo se envía cada uno (se muestra en la tarjeta).
const SHORT_DESC = {
    deviceOnline: 'El equipo GPS se conecta a la plataforma.',
    deviceOffline: 'El equipo GPS deja de comunicarse.',
    deviceUnknown: 'No se sabe el estado del equipo.',
    deviceInactive: 'El equipo lleva tiempo sin enviar datos.',
    deviceMoving: 'El vehículo empieza a moverse.',
    deviceStopped: 'El vehículo se detiene.',
    deviceOverspeed: 'Supera el límite de velocidad.',
    ignitionOn: 'Se enciende el motor (ignición).',
    ignitionOff: 'Se apaga el motor (ignición).',
    geofenceEnter: 'Entra a una geozona.',
    geofenceExit: 'Sale de una geozona.',
    geofenceCrossed: 'Pasa por una geozona sin reportar dentro (Traccar 6.16+).',
    alarm: 'SOS, corte de energía, remolque y demás alarmas.',
    deviceFuelDrop: 'Baja brusca del nivel de combustible.',
    deviceFuelIncrease: 'Subida del nivel de combustible.',
    maintenance: 'Toca un mantenimiento programado.',
    driverChanged: 'Cambia el conductor identificado.',
    commandResult: 'El equipo responde a un comando.',
};

// Tipos de alarma en español (para {{alarm}}).
const ALARMS = {
    general: 'General', sos: 'SOS', vibration: 'Vibración', movement: 'Movimiento', lowspeed: 'Baja velocidad',
    overspeed: 'Exceso de velocidad', fallDown: 'Caída', lowPower: 'Energía baja', lowBattery: 'Batería baja',
    fault: 'Falla', powerOff: 'Equipo apagado', powerOn: 'Equipo encendido', door: 'Puerta', lock: 'Bloqueo',
    unlock: 'Desbloqueo', geofence: 'Geozona', geofenceEnter: 'Entrada a geozona', geofenceExit: 'Salida de geozona',
    gpsAntennaCut: 'Antena GPS cortada', accident: 'Accidente', tow: 'Remolque', idle: 'Ralentí', highRpm: 'RPM altas',
    hardAcceleration: 'Aceleración brusca', hardBraking: 'Frenado brusco', hardCornering: 'Giro brusco',
    laneChange: 'Cambio de carril', fatigueDriving: 'Conducción con fatiga', powerCut: 'Corte de energía',
    powerRestored: 'Energía restablecida', jamming: 'Inhibidor de señal', temperature: 'Temperatura',
    parking: 'Estacionamiento', bonnet: 'Capó', footBrake: 'Freno de pie', fuelLeak: 'Fuga de combustible',
    tampering: 'Manipulación', removing: 'Retiro del equipo',
};

// ---------- 3. Mensajes de comandos (los envía esta API) ----------
// body: texto de Telegram / WhatsApp (*negrita*). title + message: aviso
// web y Push. El botón «📍 VER UBICACIÓN» se agrega solo.
const CMD_VARS = [V('vehicle', 'Vehículo', 'Hilux ABC-1234'), V('user', 'Usuario', 'María Pérez'), V('time', 'Fecha y hora', '06/10/2026 14:35'), V('address', 'Dirección', 'Av. 9 de Octubre 100, Guayaquil'), V('mapUrl', 'Enlace a Google Maps', 'https://www.google.com/maps/search/?api=1&query=-2.1894,-79.8891'), V('company', 'Empresa', 'Velozatech')];

const LINE = '━━━━━━━━━━━━━━━━━━━━';
const COMMAND = {
    sosApp: {
        name: 'SOS desde la app',
        description: 'Cuando el usuario toca el botón SOS en la app. Va a sus contactos de emergencia.',
        icon: 'sos',
        vars: CMD_VARS,
        defaults: {
            title: '🚨 ALERTA SOS',
            message: 'Se activó una alerta SOS en {{vehicle}}.',
            body:
                `*🚨🚨 ALERTA SOS 🚨🚨*\n${LINE}\n\n*🆘 EMERGENCIA VEHICULAR*\nSe ha activado el botón SOS del vehículo.\n\n` +
                '*🚗 Vehículo*\n{{vehicle}}\n\n*👤 Usuario*\n{{user}}\n\n*📅 Fecha y hora*\n{{time}}\n\n*📍 Ubicación*\n{{address}}\n\n' +
                `${LINE}\n*⚠️ ATIENDE ESTA ALERTA LO ANTES POSIBLE.*\n\nEste mensaje fue enviado automáticamente por *{{company}}*.\n\n*{{company}}* | Seguridad en movimiento`,
        },
    },
    sosDevice: {
        name: 'SOS del GPS',
        description: 'Cuando el equipo GPS envía su alarma SOS (botón físico).',
        icon: 'sos',
        vars: CMD_VARS,
        defaults: {
            title: '🚨 ALERTA SOS DEL GPS',
            message: 'El GPS de {{vehicle}} envió una alarma SOS.',
            body:
                `*🚨🚨 ALERTA SOS 🚨🚨*\n${LINE}\n\n*🆘 EMERGENCIA VEHICULAR*\nSe ha presionado el botón SOS del GPS del vehículo.\n\n` +
                '*🚗 Vehículo*\n{{vehicle}}\n\n*👤 Usuario*\n{{user}}\n\n*📅 Fecha y hora*\n{{time}}\n\n*📍 Ubicación*\n{{address}}\n\n' +
                `${LINE}\n*⚠️ ATIENDE ESTA ALERTA LO ANTES POSIBLE.*\n\nEste mensaje fue enviado automáticamente por *{{company}}*.\n\n*{{company}}* | Seguridad en movimiento`,
        },
    },
    parkSafe: {
        name: 'Parqueo Seguro',
        description: 'Cuando Parqueo Seguro inmoviliza el vehículo por un encendido no autorizado.',
        icon: 'park',
        vars: CMD_VARS,
        defaults: {
            title: '🅿️ PARQUEO SEGURO',
            message: '{{vehicle}} fue inmovilizado automáticamente por Parqueo Seguro.',
            body:
                `*🅿️🚨 PARQUEO SEGURO*\n${LINE}\n\n*🔒 INMOVILIZACIÓN AUTOMÁTICA*\nEl vehículo ha sido inmovilizado por un intento de encendido sin autorización.\n\n` +
                '*🚗 Vehículo*\n{{vehicle}}\n\n*👤 Usuario*\n{{user}}\n\n*📅 Fecha y hora*\n{{time}}\n\n*📍 Ubicación*\n{{address}}\n\n' +
                `${LINE}\n*⚠️ EL VEHÍCULO SE ENCUENTRA INMOVILIZADO.*\n\nEste mensaje fue enviado automáticamente por *{{company}}*.\n\n*{{company}}* | Seguridad en movimiento`,
        },
    },
};

// ---------- 4. Alertas de rutas ----------
const ROUTE_VARS = [V('vehicle', 'Vehículo', 'Hilux ABC-1234'), V('route', 'Ruta', 'Ruta Centro'), V('time', 'Fecha y hora', '06/10/2026 14:35'), V('address', 'Dirección', 'Av. 9 de Octubre 100, Guayaquil'), V('mapUrl', 'Enlace a Google Maps', 'https://www.google.com/maps/search/?api=1&query=-2.1894,-79.8891'), V('company', 'Empresa', 'Velozatech')];

const routeBody = (head, line) =>
    `*${head}*\n${LINE}\n\n${line}\n\n*🚗 Vehículo*\n{{vehicle}}\n\n*📅 Fecha y hora*\n{{time}}\n\n*📍 Ubicación*\n{{address}}\n\n${LINE}\n*{{company}}* | Seguridad en movimiento`;

const ROUTE = {
    routeStart: {
        name: 'Inicio de ruta',
        description: 'El vehículo sale del punto de inicio de la ruta.',
        icon: 'start',
        vars: ROUTE_VARS,
        defaults: {
            title: '🟢 Inicio de ruta',
            message: '{{vehicle}} comenzó la ruta {{route}}.',
            body: routeBody('🟢 INICIO DE RUTA', 'El vehículo comenzó la ruta *{{route}}*.'),
        },
    },
    routeEnd: {
        name: 'Fin de ruta',
        description: 'El vehículo llega al final de la ruta.',
        icon: 'end',
        vars: [...ROUTE_VARS.slice(0, 2), V('duration', 'Duración del recorrido', '1 h 25 min'), ...ROUTE_VARS.slice(2)],
        defaults: {
            title: '🏁 Fin de ruta',
            message: '{{vehicle}} llegó al final de la ruta {{route}}.',
            body: routeBody('🏁 FIN DE RUTA', 'El vehículo llegó al final de la ruta *{{route}}*.{{#duration}}\n⏱️ Duración: {{duration}}{{/duration}}'),
        },
    },
    routeDeviation: {
        name: 'Desvío de ruta',
        description: 'El vehículo se sale del trazado de la ruta.',
        icon: 'deviation',
        vars: [...ROUTE_VARS.slice(0, 2), V('distance', 'Distancia a la ruta', '120 m'), ...ROUTE_VARS.slice(2)],
        defaults: {
            title: '⚠️ Desvío de ruta',
            message: '{{vehicle}} se salió de la ruta {{route}}{{#distance}} (a {{distance}}){{/distance}}.',
            body: routeBody('⚠️ DESVÍO DE RUTA', 'El vehículo se salió de la ruta *{{route}}*{{#distance}} (a {{distance}}){{/distance}}.'),
        },
    },
};

module.exports = { EMAIL, SHORT, SHORT_DESC, SHORT_VARS, ALARMS, COMMAND, ROUTE, V };
