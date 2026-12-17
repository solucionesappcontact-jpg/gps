// ===================================================================
// PLANTILLAS DE ACTIVACIÓN DE FÁBRICA (una por cada protocolo que usas)
// ===================================================================
// Comandos para que el equipo se conecte a tu servidor. Los marcadores se
// reemplazan en la web:
//   {{server}}   dominio o IP del servidor GPS (ajuste de la sección)
//   {{port}}     puerto del protocolo (el de tu traccar.xml o el de fábrica)
//   {{apn}}      APN de la operadora del chip (se escribe al activar)
//   {{password}} clave SMS del equipo (por defecto la de la marca)
//   {{imei}}     identificador del dispositivo en la plataforma
//
// IMPORTANTE: los comandos cambian entre modelos y firmwares de la misma
// marca. Cada plantilla dice de dónde sale y qué puede variar. El
// administrador puede editarlas; "Restaurar" vuelve a estos valores.
// ===================================================================

const step = (title, command, note = '') => ({ title, command, note });

const SEEDS = [
    {
        seedKey: 'gt06',
        protocol: 'gt06',
        name: 'Concox / Jimi IoT (GT06N, GT800, AT4, VL103, JM-VL…)',
        password: '',
        notes:
            'Comandos SMS del juego estándar de Concox/Jimi IoT (no llevan clave). El equipo responde por SMS a cada comando. '
            + 'En la plataforma, el identificador es el IMEI completo (15 dígitos). Algunos modelos piden "SERVER,666666,1,..." '
            + 'con clave: si responde "error", pruebe esa forma.',
        source: 'Manuales de comandos Concox GT06N/GT800 y Jimi IoT (SMS command list).',
        steps: [
            step('Configurar el APN', 'APN,{{apn}}#', 'Si la operadora pide usuario y clave: APN,{{apn}},usuario,clave#'),
            step('Apuntar al servidor', 'SERVER,1,{{server}},{{port}},0#', 'El 1 indica dominio; para una IP use SERVER,0,{{server}},{{port}},0#. El último 0 = TCP.'),
            step('Intervalo de reporte', 'TIMER,10,300#', '10 s con el motor encendido y 300 s apagado (algunos modelos: TIMER,10#).'),
            step('Reiniciar el equipo', 'RESET#', 'Espere 1–2 minutos a que se conecte.'),
            step('Verificar', 'PARAM#', 'Responde con el servidor, APN e IMEI configurados. STATUS# muestra GPRS y GPS.'),
        ],
    },
    {
        seedKey: 'gps103',
        protocol: 'gps103',
        name: 'Coban / TK103 / GPS103 (TK103A/B, GPS303, TK303…)',
        password: '123456',
        notes:
            'Comandos SMS de Coban (clave de fábrica 123456). Los clones de TK103 usan casi siempre esta misma lista. '
            + 'Traccar recomienda poner la zona horaria en 0 para que la hora llegue en UTC. El identificador es el IMEI (en algunos clones, los últimos 11–12 dígitos: mire el registro de Traccar si no aparece).',
        source: 'Manual de usuario Coban GPS103/TK103B y guía de Traccar (gps103, puerto 5001).',
        steps: [
            step('Inicializar', 'begin{{password}}', 'Responde "begin ok". Borra los ajustes anteriores.'),
            step('Configurar el APN', 'apn{{password}} {{apn}}', 'Usuario/clave si hace falta: apnuser{{password}} usuario y apnpasswd{{password}} clave.'),
            step('Apuntar al servidor', 'adminip{{password}} {{server}} {{port}}', 'Acepta IP o dominio según el firmware; si no conecta con dominio, use la IP.'),
            step('Activar GPRS', 'gprs{{password}}', 'Cambia el equipo de modo SMS a modo GPRS.'),
            step('Zona horaria UTC', 'time zone{{password}} 0', 'Recomendado por Traccar para el protocolo gps103.'),
            step('Reporte continuo', 'fix030s***n{{password}}', 'Envía la posición cada 30 s sin límite. Use fix060s para cada minuto.'),
            step('Verificar', 'check{{password}}', 'Responde estado de GPS, GSM y GPRS.'),
        ],
    },
    {
        seedKey: 'teltonika',
        protocol: 'teltonika',
        name: 'Teltonika (FMB, FMC, FMM, FMT…)',
        password: '',
        notes:
            'Comando SMS "setparam". Los DOS espacios al inicio son obligatorios cuando el equipo no tiene usuario ni clave SMS '
            + '(de fábrica). 2001–2003 = APN/usuario/clave, 2004 = dominio, 2005 = puerto, 2006 = protocolo (0 TCP, 1 UDP). '
            + 'También puede configurarlo con Teltonika Configurator por USB/Bluetooth. Identificador: IMEI.',
        source: 'Wiki Teltonika: FMB SMS/GPRS command list y parámetros GPRS (2001–2006).',
        steps: [
            step('APN y servidor en un solo SMS', '  setparam 2001:{{apn}};2002:;2003:;2004:{{server}};2005:{{port}};2006:0', 'Respete los dos espacios del inicio. Si tiene usuario/clave SMS: "usuario clave setparam ...".'),
            step('Verificar conexión', '  getstatus', 'Debe decir "GPRS: 1" y "Link: 1" cuando ya está conectado al servidor.'),
            step('Ver posición GPS', '  getgps', 'Confirma que el equipo tiene señal GPS.'),
            step('Reiniciar (si no conecta)', '  cpureset', 'Opcional.'),
        ],
    },
    {
        seedKey: 'gl200',
        protocol: 'gl200',
        name: 'Queclink (GV300, GV55, GL300, GV57, GV58…)',
        password: 'gv300',
        notes:
            'Comandos @Track de Queclink por SMS. El primer parámetro es la clave, que de fábrica es el nombre del modelo en '
            + 'minúsculas (gv300, gv55, gl300…). La cantidad de campos vacíos cambia entre modelos y versiones del protocolo: '
            + 'compare con el "@Track Air Interface Protocol" de su modelo. Identificador: IMEI.',
        source: 'Queclink @Track Air Interface Protocol (AT+GTBSI / AT+GTSRI / AT+GTFRI) y foros de Traccar/GPS-Trace.',
        steps: [
            step('Configurar el APN', 'AT+GTBSI={{password}},{{apn}},,,,,,,FFFF$', 'Con usuario/clave: AT+GTBSI={{password}},{{apn}},usuario,clave,,,,,FFFF$'),
            step('Apuntar al servidor', 'AT+GTSRI={{password}},3,,1,{{server}},{{port}},,0,,0,0,0,,,,FFFF$', '3 = TCP conexión permanente; 1 = activa el servidor principal.'),
            step('Intervalo de reporte', 'AT+GTFRI={{password}},1,,,,,,30,30,,,,0,,,,,,FFFF$', 'Reporte fijo cada 30 s (revise el orden de campos en el manual de su modelo).'),
            step('Reiniciar', 'AT+GTRTO={{password}},3,,,,,,FFFF$', '3 = reinicio del equipo.'),
        ],
    },
    {
        seedKey: 'suntech',
        protocol: 'suntech',
        name: 'Suntech (ST300, ST340, ST4300, ST4310…)',
        password: '',
        notes:
            'Comando de red NTW. El segundo campo es el ID del equipo (número de serie de la etiqueta en los ST300/ST340; '
            + 'en la serie universal ST4xxx es el IMEI). "02" es la versión del comando. Los modelos de la serie universal usan el '
            + 'prefijo SA200 en lugar de ST300. También se configura con el programa "Suntech Device Manager". '
            + 'En Traccar el identificador es el ID que envía el equipo (serie o IMEI).',
        source: 'Suntech ST300 / Universal (SA200) Protocol: comandos NTW y RPT.',
        steps: [
            step('Red: APN y servidor (ST300/ST340)', 'ST300NTW;{{imei}};02;0;{{apn}};;;{{server}};{{port}};;;;', 'Campos: ID;02;autenticación;APN;usuario;clave;IP;puerto;IP respaldo;puerto respaldo;SMS;PIN.'),
            step('Red: serie universal (ST4300/ST4310)', 'SA200NTW;{{imei}};02;0;{{apn}};;;{{server}};{{port}};;;;', 'Use este en lugar del anterior si su modelo es de la serie universal.'),
            step('Verificar', 'ST300CMD;{{imei}};02;StatusReq', 'En la serie universal: SA200CMD;{{imei}};02;StatusReq'),
            step('Reiniciar', 'ST300CMD;{{imei}};02;Reboot', 'En la serie universal: SA200CMD;{{imei}};02;Reboot'),
        ],
    },
    {
        seedKey: 'meitrack',
        protocol: 'meitrack',
        name: 'Meitrack (T366, T333, MVT380, MVT600, T622…)',
        password: '0000',
        notes:
            'Comandos SMS Meitrack: clave (0000 de fábrica), código del comando y parámetros. A21 = parámetros GPRS '
            + '(1 = TCP), A12 = intervalo en unidades de 10 s. Identificador: IMEI. También se configura con "Meitrack Manager".',
        source: 'Meitrack GPRS/SMS Protocol (comandos A21, A12, F02) y guía de inicio Meitrack.',
        steps: [
            step('APN y servidor', '{{password}},A21,1,{{server}},{{port}},{{apn}},,', 'Formato: clave,A21,modo(1 TCP / 0 UDP),IP o dominio,puerto,APN,usuario,clave'),
            step('Intervalo de reporte', '{{password}},A12,3', 'Cada 30 s (3 × 10 s). Use 6 para cada minuto.'),
            step('Verificar', '{{password}},A10', 'Responde la posición actual.'),
            step('Reiniciar GSM/GPRS', '{{password}},F02', 'Reinicia el módulo para que se conecte con los nuevos datos.'),
        ],
    },
    {
        seedKey: 'jt808',
        protocol: 'jt808',
        name: 'JT808 (Jimi 4G, SinoTrack ST-901L/906L, Howen, Huabao…)',
        password: '0000',
        notes:
            'JT808 es un estándar chino: cada fabricante usa su propio formato de SMS. Abajo están los dos más comunes '
            + '(Jimi/Concox y SinoTrack). IMPORTANTE: en JT808 el identificador NO siempre es el IMEI: el equipo se presenta con su '
            + '"número de terminal" (normalmente el IMEI sin el primer dígito o los últimos 11–12 dígitos). Si no aparece, revise '
            + 'el registro de Traccar (log) para ver el ID que envía y úselo como identificador.',
        source: 'Manuales Jimi IoT (JT808), SinoTrack ST-901L/ST-906L y protocolo JT/T 808-2013.',
        steps: [
            step('Jimi/Concox: APN', 'APN,{{apn}}#', ''),
            step('Jimi/Concox: servidor', 'SERVER,1,{{server}},{{port}},0#', 'El 1 indica dominio (0 para IP).'),
            step('SinoTrack: APN', '803{{password}} {{apn}}', 'Clave de fábrica 0000.'),
            step('SinoTrack: servidor', '804{{password}} {{server}} {{port}}', 'En SinoTrack use la IP si no acepta dominio.'),
            step('SinoTrack: modo GPRS', '710{{password}}', 'Activa el envío por GPRS (algunos firmwares ya vienen activos).'),
            step('Howen / Streamax / otros', '(configurar con el programa del fabricante)', 'Muchos equipos JT808 de video o de flota se configuran por PC: servidor = {{server}}, puerto = {{port}}, protocolo JT808.'),
        ],
    },
    {
        seedKey: 'jt1078',
        protocol: 'jt1078',
        name: 'JT1078 cámaras / MDVR (Jimi JC400/JC450, Howen…)',
        password: '',
        notes:
            'JT1078 es la parte de VIDEO de JT808. El equipo necesita DOS servidores: el de posiciones (JT808, puerto 5015) y el de '
            + 'video (JT1078, puerto {{port}}). La mayoría se configura desde el menú del MDVR o con la app/programa del fabricante. '
            + 'En la plataforma el dispositivo se registra con el número de terminal JT808.',
        source: 'Protocolo JT/T 1078-2016 y manuales Jimi IoT JC400/JC450, Howen Hero.',
        steps: [
            step('Servidor de posiciones (JT808)', 'SERVER,1,{{server}},5015,0#', 'Formato Jimi. En otros MDVR: menú Red → Centro/Plataforma 1 → {{server}}:5015, protocolo JT808.'),
            step('Servidor de video (JT1078)', '{{server}}:{{port}}', 'En el menú del MDVR o la app del fabricante: "servidor de medios / video" = {{server}}, puerto {{port}}.'),
            step('APN', 'APN,{{apn}}#', 'Formato Jimi. En MDVR: menú Red → 4G → APN.'),
        ],
    },
    {
        seedKey: 'jt600',
        protocol: 'jt600',
        name: 'Jointech (JT600, JT701, JT702, JT709…)',
        password: '',
        notes:
            'Comandos SMS de Jointech entre paréntesis. Antes de configurar por SMS, algunos modelos exigen registrar el número '
            + 'autorizado (vea el manual). P06 = SIM/servidor/APN, P04 = intervalos. Identificador: ID del equipo (etiqueta).',
        source: 'Guía Jointech JT701 (IBS / Wialon) y "The protocol of JT600 V1.8" publicado por Traccar.',
        steps: [
            step('Servidor y APN', '(P06,1,{{server}},{{port}},{{apn}},,)', 'Formato: (P06,1,IP,puerto,APN,usuario,clave). Para la SIM 2 use 3 en lugar de 1.'),
            step('Intervalo de reporte', '(P04,1,60,30)', '60 s en movimiento y 30 min en reposo (según modelo).'),
            step('Verificar', '(P99)', 'Consulta el estado (no todos los modelos lo tienen).'),
        ],
    },
    {
        seedKey: 'topflytech',
        protocol: 'topflytech',
        name: 'TopFlyTech serie T880x (T8803, T8806, T8603…)',
        password: '654321',
        notes:
            'Equipos TopFlyTech antiguos (protocolo "topflytech", puerto {{port}}). La forma más segura es la herramienta '
            + '"TopFlyTech Tracker Config" por USB. Los SMS cambian según firmware; verifique con el manual de su modelo. '
            + 'Identificador: IMEI.',
        source: 'Manuales TopFlyTech T880x (SMS commands). Formato variable según firmware.',
        steps: [
            step('APN', 'APN,{{password}},{{apn}}#', 'Algunos firmwares no piden la clave: APN,{{apn}}#'),
            step('Servidor', 'IP,{{password}},{{server}},{{port}}#', 'Algunos firmwares: IP,1,{{server}},{{port}}#'),
            step('Verificar', 'STATUS#', ''),
        ],
    },
    {
        seedKey: 't800x',
        protocol: 't800x',
        name: 'TopFlyTech nuevos (TLW1, TLW2, TLD1, TLP1, T8608…)',
        password: '654321',
        notes:
            'Los TopFlyTech modernos usan el protocolo t800x (puerto {{port}}), distinto del de la serie T880x antigua. '
            + 'Se configuran con la app/PC "TopFlyTech Tracker Config" o por SMS; el formato puede variar con el firmware. '
            + 'Identificador: IMEI.',
        source: 'Manuales TopFlyTech TLW/TLD/TLP (SMS commands) y decodificador T800x de Traccar.',
        steps: [
            step('APN', 'APN,{{password}},{{apn}}#', ''),
            step('Servidor', 'IP,{{password}},{{server}},{{port}}#', 'Use la IP si el firmware no acepta dominio.'),
            step('Verificar', 'STATUS#', ''),
        ],
    },
    {
        seedKey: 'h02',
        protocol: 'h02',
        name: 'H02: Boxtrack, Cantrack, Sinotrack (ST-901, ST-906, G01…)',
        password: '0000',
        notes:
            'Equipos con protocolo H02 (puerto 5013): Boxtrack, Cantrack G01/G03, Sinotrack ST-901/ST-906 y clones. '
            + 'Comandos SMS con la clave al inicio (de fábrica 0000). Responden "… ok" a cada comando. Algunos firmwares '
            + 'usan otra clave (123456) o comandos distintos: si no responde, revise el manual de su modelo. '
            + 'Identificador en la plataforma: el ID de 10 dígitos que muestra el equipo (normalmente los últimos dígitos del IMEI); '
            + 'si no aparece, mire el registro de Traccar.',
        source: 'Lista de comandos SMS Sinotrack ST-901/ST-906 (familia H02) y decodificador h02 de Traccar (puerto 5013).',
        steps: [
            step('Configurar el APN', '803{{password}} {{apn}}', 'Con usuario y clave de la operadora: 803{{password}} {{apn}} usuario clave'),
            step('Apuntar al servidor', '804{{password}} {{server}} {{port}}', 'Acepta IP o dominio según el firmware; si no conecta con dominio, use la IP.'),
            step('Activar GPRS', '710{{password}}', 'Cambia el equipo de modo SMS a modo GPRS (envío por internet).'),
            step('Intervalo de reporte', '805{{password}} 30', 'Una posición cada 30 s con el motor encendido.'),
            step('Zona horaria UTC', '896{{password}}E00', 'Traccar recibe la hora en UTC y la muestra con su zona horaria.'),
            step('Verificar', 'RCONF', 'Responde con el servidor, el APN, el ID y el intervalo configurados.'),
        ],
    },
    {
        seedKey: 'osmand',
        protocol: 'osmand',
        name: 'Celular: Traccar Client / OsmAnd',
        password: '',
        notes:
            'Para rastrear un celular con la app gratuita "Traccar Client" (Android/iOS). No hay SMS: se configura en la app. '
            + 'El "Identificador del dispositivo" de la app debe ser igual al identificador del dispositivo en la plataforma.',
        source: 'Documentación de Traccar Client y protocolo OsmAnd (puerto 5055).',
        steps: [
            step('Instalar la app', 'Traccar Client', 'Desde Google Play o App Store.'),
            step('Identificador del dispositivo', '{{imei}}', 'Escríbalo en la app en "Identificador de dispositivo".'),
            step('URL del servidor', 'http://{{server}}:{{port}}', 'Si su servidor tiene HTTPS en ese puerto, use https://'),
            step('Precisión y frecuencia', 'Alta · 30 s', 'Active el servicio en la app y permita la ubicación "Todo el tiempo".'),
        ],
    },
    {
        seedKey: 'dualcam',
        protocol: 'dualcam',
        name: 'Teltonika DualCam (cámara)',
        password: '',
        notes:
            'La DualCam no tiene SIM: se conecta a un GPS Teltonika (FMC/FMB compatible). Primero active el GPS con la plantilla '
            + 'de Teltonika (puerto 5027). Las fotos/videos se envían al servidor de archivos de la cámara, que en Traccar es el '
            + 'puerto {{port}}. Se configura en Teltonika Configurator → Accesorios → DualCam.',
        source: 'Wiki Teltonika: DualCam (configuración y servidor de archivos) y protocolo dualcam de Traccar.',
        steps: [
            step('Activar el GPS Teltonika', '  setparam 2001:{{apn}};2004:{{server}};2005:5027;2006:0', 'El GPS al que se conecta la cámara (puerto Teltonika 5027).'),
            step('Servidor de la cámara', '{{server}}:{{port}}', 'Configurator → DualCam → Dominio del servidor = {{server}}, Puerto = {{port}}, protocolo TCP.'),
            step('Verificar el GPS', '  getstatus', 'El GPS debe estar conectado ("Link: 1") para que la cámara envíe archivos.'),
        ],
    },
    {
        seedKey: 'at2000',
        protocol: 'at2000',
        name: 'AT2000',
        password: '',
        notes:
            'Protocolo binario cifrado; no encontramos un manual público confiable de comandos SMS para estos equipos. '
            + 'Configúrelo con el programa o la app del fabricante: servidor {{server}}, puerto {{port}}, TCP, APN de la operadora. '
            + 'Identificador: IMEI (15 dígitos). Edite esta plantilla con los comandos de su proveedor.',
        source: 'Decodificador at2000 de Traccar (puerto 5128). Comandos: según el proveedor.',
        steps: [
            step('Servidor', '{{server}}:{{port}}', 'En el programa del fabricante: dirección del servidor y puerto, modo TCP.'),
            step('APN', '{{apn}}', 'En el mismo programa, en la sección de red móvil.'),
            step('Identificador', '{{imei}}', 'Debe coincidir con el IMEI del equipo.'),
        ],
    },
];

module.exports = { SEEDS };
