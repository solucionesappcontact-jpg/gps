# Tracker7 - Módulo de Eventos
## Arquitectura y Roadmap Oficial

**Versión:** 1.0
**Estado:** En planificación
**Última actualización:** Agosto 2026

---

# Objetivo

Construir un sistema de eventos completamente independiente del sistema de notificaciones de Traccar.

Este módulo será responsable de procesar todos los eventos GPS y distribuirlos mediante diferentes canales de comunicación.

El objetivo principal es mantener una arquitectura limpia, modular y fácil de mantener.

---

# Principios del Proyecto

## 1. No modificar módulos estables

El módulo de Notificaciones actual ya funciona correctamente.

Su única responsabilidad será:

Administrador
↓

Enviar anuncios o mensajes a los usuarios.

No se utilizará para eventos GPS.

No se seguirá agregando lógica dentro de este módulo.

---

## 2. Separación de responsabilidades

Tracker7 estará dividido en módulos independientes.

```
Tracker7

├── Monitor
├── Reportes
├── Configuración
├── Notificaciones
├── Eventos
├── Centro de Notificaciones
└── API Platform
```

Cada módulo deberá poder evolucionar sin afectar a los demás.

---

# Módulos

## Notificaciones

Responsabilidad:

Administrador
↓

Usuarios

Ejemplos:

- Avisos
- Promociones
- Mantenimientos
- Mensajes importantes

No procesa eventos GPS.

---

## Eventos

Responsabilidad:

Procesar eventos generados por Traccar.

Ejemplos:

- Encendido
- Apagado
- SOS
- Exceso de velocidad
- Geocercas
- Offline
- Online
- Movimiento
- Desconexión
- Batería baja

Este módulo será completamente nuevo.

---

## Email

El correo NO se utilizará para alertas GPS.

Únicamente para:

- Crear usuario
- Recuperar contraseña
- Verificación
- Cambios de contraseña

Se utilizará el sistema oficial de Traccar.

---

# Configuración

Toda la configuración de Firebase, Telegram, WhatsApp y demás canales estará centralizada.

No existirán formularios dentro del servidor para configurar estos datos.

Archivo:

```
branding.js
```

Ejemplo:

```javascript
firebase: {

    apiKey: "...",

    authDomain: "...",

    projectId: "...",

    messagingSenderId: "...",

    appId: "...",

}
```

También:

```javascript
telegram: {

}

whatsapp: {

}

mail: {

}
```

De esta forma toda la configuración del Frontend estará centralizada.

---

# Arquitectura Backend

```
events/

controller.js

routes.js

service.js

repository.js

telegram/

firebase/

whatsapp/

mail/
```

Cada canal tendrá su propia carpeta.

Ejemplo:

```
telegram/

send.js

format.js

service.js
```

```
firebase/

send.js

service.js
```

```
whatsapp/

send.js

service.js
```

Cada canal crecerá de forma independiente.

---

# Arquitectura Frontend

Se desarrollará primero el Frontend.

La API será construida después.

---

## Sidebar

Nuevo módulo:

```
Eventos
```

No reutilizar el módulo Alertas original de Traccar.

---

## Overlay

Diseño moderno.

Inspirado en GPSWOX.

Con apariencia tipo iPhone.

No utilizar ventanas antiguas de Traccar.

---

## Lista de Eventos

Mostrar eventos preconfigurados.

Ejemplo:

- Encendido
- Apagado
- SOS
- Offline
- Online
- Movimiento
- Exceso velocidad
- Geocerca
- Batería baja
- Desconexión

El usuario únicamente activará o desactivará eventos.

No podrá crear nuevos tipos.

---

# Configuración de un Evento

Cada evento podrá configurar:

## Dispositivos

Mostrar únicamente los dispositivos asignados al usuario.

Incluso el Administrador deberá seleccionar qué dispositivos desea monitorear.

---

## Horarios

Configurar días y horarios.

Ejemplo:

Lunes

08:00

↓

18:00

---

## Popup

Seleccionar:

- Color
- Duración
- Posición (futuro)

---

## Sonido

Preparado para futuras versiones.

---

## Comando

Opcional.

Si existe.

Enviar automáticamente un comando al GPS cuando ocurra el evento.

---

## Canales

Cada evento podrá activar uno o varios canales.

Ejemplo:

☑ Popup

☑ Firebase

☑ Telegram

☑ WhatsApp

---

# Centro de Notificaciones

Los eventos también aparecerán dentro del Centro de Notificaciones.

El Centro únicamente mostrará información.

No permitirá configurar eventos.

---

# Permisos

Administrador

- Configuración global
- Branding
- API
- Canales
- Eventos globales

Usuario

- Configurar únicamente sus eventos.
- Solo verá sus dispositivos.

---

# Roadmap

## Fase 1

✅ Finalizada

- Módulo de anuncios.
- Protección del menú.
- Protección por URL.
- Centro de Notificaciones.

---

## Fase 2

Pendiente

Construcción del panel Eventos.

Objetivos:

- Sidebar.
- Overlay.
- Lista.
- Diseño.

---

## Fase 3

Pendiente

Configuración de eventos.

- Dispositivos.
- Horarios.
- Popup.
- Comando.
- Canales.

---

## Fase 4

Pendiente

Construcción de Platform API.

Crear:

```
events/
```

---

## Fase 5

Pendiente

Implementar canales.

Orden:

1. Firebase
2. Telegram
3. WhatsApp
4. Mail (solo autenticación)

---

# Decisiones Técnicas

## No utilizar formularios para configurar Firebase.

Toda la configuración estará en:

```
branding.js
```

---

## Mantener módulos desacoplados.

No mezclar:

- Eventos
- Notificaciones
- Centro de Notificaciones

Cada módulo tendrá una única responsabilidad.

---

# Estado Actual

## Completado

- Sistema de anuncios.
- Centro de Notificaciones.
- Protección de permisos.
- Arquitectura definida.

---

## Pendiente

- Panel Eventos.
- API.
- Firebase.
- Telegram.
- WhatsApp.
- Comandos automáticos.
- Popup moderno.

---

# Objetivo Final

Obtener un sistema modular donde cada componente pueda evolucionar de manera independiente sin afectar los módulos ya terminados.

La prioridad será siempre mantener una arquitectura limpia, desacoplada y fácil de mantener.