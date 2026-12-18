# platform-api

API complementaria para Traccar. Agrega funciones propias (Centro de Notificaciones, SOS, Parqueo Seguro, alertas por Telegram) **sin modificar el backend de Traccar**, para poder actualizar Traccar sin perder nada.

## Cómo encaja con Traccar

```text
Navegador ──► nginx ──┬──► Traccar (8082)          /api/...
                      └──► platform-api (3000/3001) /platform-api/...
                                 │
Traccar ── reenvía posiciones ───┤  (traccar.xml: forward.url)
        └─ reenvía eventos ──────┘  (traccar.xml: event.forward.url)
                                 │
                                 ├──► SQLite (database/app.db)
                                 └──► cola de envíos ──► Telegram (luego Firebase, WhatsApp)
```

- **Usuarios:** la API no tiene usuarios propios. Usa la misma sesión de Traccar: el navegador envía la cookie y la API le pregunta a Traccar quién es.
- **Tareas automáticas:** se hacen con un *usuario de servicio* (administrador de Traccar) configurado en `.env`.
- **Parqueo Seguro y SOS del GPS:** Traccar reenvía cada posición y evento a la API, así funcionan aunque nadie tenga la plataforma abierta.
- **Mensajes externos:** nunca se envían dentro de la petición; van a la tabla `outbox` y un proceso los envía con reintentos.

## Estructura

```text
src/
  server.js              arranque: migraciones, servidor y cola de envíos
  app.js                 rutas y CORS
  config/env.js          lee .env
  database/
    database.js          conexión SQLite (ruta absoluta, WAL)
    migrations.js        cambios de la base, versionados
  middleware/
    auth.js              sesión de Traccar, administrador, clave de reenvío
    errors.js            respuestas de error en JSON
  integrations/
    traccar.js           llamadas a la API REST de Traccar
  outbox/
    outbox.js            cola de envíos con reintentos
    channels/            un archivo por canal (telegram.js; luego firebase.js...)
  modules/
    notifications/       Centro de Notificaciones y anuncios del administrador
    alerts/              SOS (botón de la app y alarma del GPS) + plantillas de mensajes
    parkSafe/            Parqueo Seguro
    traccarEvents/       rutas que llama Traccar
    health/              estado de la API y cola de envíos
    branding/            marca editable: colores, logos, fondo, favicon, contacto
    activity/            último acceso de cada usuario (web, web móvil o app)
    tenants/             gerentes: enlace /e/<empresa>, dominio propio y su marca
    channels/            canales de Traccar (WhatsApp, Email, Push, Telegram) en traccar.xml
    profiles/            perfiles por protocolo GPS: reglas, vinculación automática, diagnóstico
test/
  e2e.test.js            prueba completa contra un Traccar y un Telegram falsos
```

## Rutas

| Método | Ruta | Quién | Para qué |
|---|---|---|---|
| GET | `/health` | público | estado de la API, base y Traccar |
| GET | `/notifications` | usuario | sus notificaciones de los últimos 7 días |
| PATCH | `/notifications/:id/read` | usuario | marcar como leída |
| POST | `/notifications` | admin | anuncio `{ title, message, users[], urgent, telegramChatIds? }` |
| POST | `/alerts/sos` | usuario | botón SOS `{ deviceId }` |
| POST | `/park-safe/:deviceId` | usuario | activar/desactivar `{ enabled }` |
| POST | `/traccar/positions?secret=` | Traccar | posiciones reenviadas |
| POST | `/traccar/events?secret=` | Traccar | eventos reenviados |
| GET | `/admin/outbox?status=` | admin | últimos envíos (para revisar fallos) |
| GET | `/branding` | público | marca: nombre, colores, logos, fondo, favicon, contacto |
| PUT | `/branding` | admin | cambiar `{ appName, colors: { primary, secondary }, contact: { whatsapp, website, facebook, instagram, youtube, tiktok } }` |
| POST | `/branding/assets/:slot` | admin | subir imagen `{ dataUrl }` (slots: `loginLight`, `loginDark`, `sidebarCollapsedLight`, `sidebarCollapsedDark`, `sidebarExpandedLight`, `sidebarExpandedDark`, `background`, `favicon`, `pwa192`, `pwa512`, `pwaMaskable`) |
| DELETE | `/branding/assets/:slot` | admin | quitar imagen (vuelve a la de fábrica) |
| GET | `/uploads/branding/...` | público | imágenes subidas (con cabeceras de seguridad) |
| GET | `/manifest.webmanifest` | público | ficha de la app instalable (PWA) según la marca (`?t=empresa`) |
| GET | `/channels` | admin | estado de los canales y del reinicio (nunca devuelve claves) |
| PUT | `/channels/:id` | admin | `whatsapp` `{url, token, format?}` · `email` `{host, port, security, username, password, from}` · `push` `{serviceAccount}` · `telegram` `{key, chatId}` · `{enabled:false}` desactiva |
| POST | `/channels/apply` | admin | reinicia Traccar en segundo plano; si no arranca restaura la copia |
| POST | `/channels/:id/test` | admin | prueba por ese canal al admin |
| GET | `/profiles` | admin | protocolos: alertas que da cada uno, equipos y datos observados |
| POST | `/profiles/sync` | admin | vincula reglas a todos los equipos según su protocolo |
| POST | `/profiles/settings` | admin | ajustes recomendados en traccar.xml |
| POST | `/profiles/rules/:key/test` | admin | `{deviceId}` prueba una regla con su última posición |
| GET | `/tenants` | admin | gerentes con su enlace y dominio |
| PUT | `/tenants/:managerId` | admin | `{ slug?, domain? }` crea o cambia el acceso de un gerente |
| DELETE | `/tenants/:managerId` | admin | quita el acceso y la marca propia (no borra el usuario) |
| GET | `/tenant/me` | gerente | su acceso y su marca |
| PUT | `/tenant/me/branding` | gerente | cambiar su marca (mismos campos que `/branding`) |
| POST/DELETE | `/tenant/me/branding/assets/:slot` | gerente | subir / quitar sus imágenes |
| POST | `/activity/ping` | sesión | la app avisa que está abierta `{ client: 'web' \| 'mobile-web' \| 'app' }` |
| GET | `/activity/users` | sesión | último acceso: el admin ve a todos; un gerente, solo a sus usuarios |

Todas funcionan también con el prefijo `/platform-api/...`.

## Atributos que usa en Traccar

| Dónde | Atributo | Ejemplo |
|---|---|---|
| Usuario | `telegramEmergencyIds` | `123456,-100987654` (contactos para SOS) |
| Usuario | `telegramChatId` | `123456` (su chat; Parqueo Seguro y respaldo del SOS del GPS) |
| Dispositivo | `parkSafe`, `parkSafeUserId`, `engineBlocked` | los maneja la app |
| Dispositivo | `parkSafeCommand` (opcional) | `engineStop` por defecto |

## Comandos

```bash
npm install      # instalar dependencias
npm run dev      # desarrollo (se reinicia al guardar)
npm start        # producción (mejor con pm2)
npm test         # prueba completa sin tocar nada real
```

Instalación en el servidor: ver `../docs/INSTALACION.md`.

## Agregar un canal nuevo (Firebase, WhatsApp...)

1. Crea `src/outbox/channels/firebase.js` que exporte `isEnabled()` y `send(destinatario, payload)`.
2. Regístralo en `src/outbox/channels/index.js`.
3. Desde cualquier servicio: `outbox.enqueue('firebase', token, { title, body })`.

## Cambiar la base de datos

Agrega una migración **nueva al final** de `src/database/migrations.js`. Nunca edites una que ya se ejecutó.

## RNDC (tiempos logísticos)

Reporte de llegada y salida de los puntos de control de los manifiestos al RNDC como empresa de monitoreo de flota. Ver `docs/RNDC.md`. Requiere la variable `RNDC_SECRET_KEY`.
