// ===================================================================
// BASE DE SOLUCIONES DEL ASISTENTE (de fábrica)
// ===================================================================
// El administrador la edita en Configuración → Asistente. Cada tema tiene
// título, palabras clave (para reconocer lo que escribe el cliente) y la
// solución paso a paso. {platform} se reemplaza por el nombre de la marca.
// ===================================================================

const DEFAULT_ARTICLES = [
    {
        id: 'no-reporta',
        title: 'Mi vehículo no reporta o aparece desconectado',
        keywords: ['no reporta', 'desconectado', 'sin señal', 'no actualiza', 'ultima posicion', 'no se mueve en el mapa'],
        body: 'Revisa esto en orden:\n\n1. **Que el vehículo tenga batería.** Si estuvo apagado varios días o le desconectaron la batería, el GPS deja de reportar.\n2. **Cobertura.** En parqueaderos subterráneos, zonas rurales o entre edificios altos la señal se pierde; al salir vuelve a reportar solo.\n3. **El chip de datos.** Si el plan del chip venció o no tiene saldo, el equipo no puede enviar datos.\n4. **Pídele al equipo que reporte.** En este chat elige «Actualizar GPS»: le enviamos una orden por datos y por SMS.\n\nSi después de esto sigue sin reportar, escríbenos con «Hablar con una persona» y revisamos el equipo.',
    },
    {
        id: 'bloqueo',
        title: 'No puedo bloquear o desbloquear el vehículo',
        keywords: ['no bloquea', 'no desbloquea', 'bloqueo no funciona', 'corte de motor', 'no apaga'],
        body: 'El bloqueo se envía por datos al equipo y necesita que esté **conectado**:\n\n1. Mira en el mapa si el vehículo reporta hace poco. Si está desconectado, el comando queda en espera y se ejecuta cuando vuelva a conectarse.\n2. El bloqueo actúa **con el vehículo detenido o a baja velocidad** por seguridad. Si va en marcha, el corte puede demorar hasta que se detenga.\n3. Si tu usuario tiene «Límite de comandos» o es de solo lectura, no podrás enviar bloqueos: pídele al administrador que te lo habilite.\n4. Cuando el equipo recibe la orden, en el mapa el sensor «Bloqueo» cambia a activo.\n\nSi el vehículo está conectado y no responde al bloqueo, puede ser un problema de instalación (relé). Escríbenos con «Hablar con una persona».',
    },
    {
        id: 'alertas',
        title: 'No me llegan las alertas',
        keywords: ['alertas', 'notificaciones', 'no me llega', 'no me avisa', 'telegram', 'whatsapp', 'push'],
        body: '1. Entra a **Alertas** y comprueba que la alerta esté encendida y tenga marcado el canal (Web, WhatsApp, Telegram o Push).\n2. En tu **Perfil → Datos de la cuenta** revisa que tu teléfono y tu Telegram estén bien escritos.\n3. Para Push en el celular, abre la app, ve a Perfil y acepta las notificaciones; en iPhone la app debe estar **instalada en la pantalla de inicio**.\n4. Algunas alertas tienen horario: revisa que no estén limitadas a ciertas horas.\n\nSi todo está bien y no llegan, escríbenos con «Hablar con una persona».',
    },
    {
        id: 'compartir',
        title: 'Cómo comparto la ubicación de mi vehículo',
        keywords: ['compartir', 'enlace', 'link', 'ubicacion', 'mandar ubicacion'],
        body: 'En este chat elige **«Compartir ubicación»**, el vehículo y por cuánto tiempo. Te damos un enlace que puedes copiar o enviar por WhatsApp. Quien lo abra verá el vehículo en tiempo real hasta que el enlace venza, sin necesidad de usuario ni contraseña.',
    },
    {
        id: 'reportes',
        title: 'Cómo saco un reporte',
        keywords: ['reporte', 'historial', 'recorrido', 'kilometros', 'paradas', 'viajes', 'excel', 'pdf'],
        body: 'En este chat elige **«Reportes»**, el tipo de reporte, el vehículo y el período. Te abrimos el reporte listo para ver y descargar en PDF o Excel.\n\nLos más usados:\n• **Viajes**: cada recorrido con origen, destino, distancia y duración.\n• **Paradas**: dónde y cuánto tiempo estuvo detenido.\n• **Resumen**: kilómetros, velocidad máxima y horas de motor por día.\n• **Posiciones**: cada punto que envió el GPS.',
    },
    {
        id: 'app',
        title: 'Cómo instalo la app en mi celular',
        keywords: ['app', 'aplicacion', 'instalar', 'celular', 'iphone', 'android'],
        body: 'La plataforma se instala como app desde el navegador, sin tiendas:\n\n• **Android (Chrome):** abre la página, toca los tres puntos y «Agregar a pantalla de inicio» (o «Instalar app»).\n• **iPhone (Safari):** toca el botón de compartir y «Añadir a pantalla de inicio».\n\nQueda con ícono propio, pantalla completa y notificaciones.',
    },
    {
        id: 'contrasena',
        title: 'Olvidé mi contraseña o quiero cambiarla',
        keywords: ['contraseña', 'password', 'clave', 'olvide', 'cambiar contraseña'],
        body: 'Para cambiarla: **Perfil → Cambiar contraseña**. Si la olvidaste, en la pantalla de inicio de sesión toca «Olvidé mi contraseña» y te enviamos un enlace al correo registrado. Si no recibes el correo, escríbenos con «Hablar con una persona».',
    },
    {
        id: 'ignicion',
        title: 'El estado de encendido / apagado no es correcto',
        keywords: ['ignicion', 'encendido', 'apagado', 'motor', 'ralenti'],
        body: 'El estado de encendido lo manda el equipo GPS según cómo esté instalado:\n\n1. Si el equipo no tiene conectado el cable de ignición, la plataforma lo deduce por el movimiento: puede marcar «apagado» cuando está encendido pero quieto.\n2. Si siempre marca encendido, puede estar conectado a corriente permanente en vez de la llave.\n\nAvísanos con «Hablar con una persona» y revisamos la instalación.',
    },
];

module.exports = { DEFAULT_ARTICLES };
