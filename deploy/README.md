# Despliegue completo (Docker / EasyPanel)

Levanta MariaDB + Traccar 6.16 + velozatech-api + nginx (mismo esquema que el servidor actual).

```
Navegador -> proxy(nginx) -+-> /platform-api/*  -> velozatech-api:3610
                           +-> todo lo demas    -> traccar:8082 (web + /api + websocket)
GPS -> puertos 5000-5099 (tcp/udp) -> traccar
```

## Pasos
1. `cd deploy && cp .env.example .env` y completa (DOMAIN, claves, FORWARD_SECRET).
2. `mkdir -p data/traccar-conf data/templates web`
3. `cp traccar/traccar.xml.example data/traccar-conf/traccar.xml` y cambia los `CAMBIAR_*`
   (clave de MariaDB, `FORWARD_SECRET` en `forward.url`/`event.forward.url`, Telegram, SMTP, `web.url`).
4. Pon en `deploy/web/` el build del frontend (el `index.html` y `assets/`). No esta en este repo.
5. `docker compose up -d --build`
6. Entra a `https://DOMINIO`, crea el administrador de Traccar, crea el usuario de servicio
   (administrador) y pon su token en `.env` (`TRACCAR_SERVICE_TOKEN`); luego `docker compose up -d`.
7. Prueba `https://DOMINIO/platform-api/health`.

## EasyPanel
- Crea una app tipo **Docker Compose** con este repo y la ruta `deploy/docker-compose.yml`,
  o ejecuta `docker compose` por SSH en el VPS.
- El dominio (con HTTPS de EasyPanel) apunta al servicio `proxy`, puerto 80.
- Abre en el firewall los puertos GPS 5000-5099 (y 6025-6027 si usas video).

## Migrar desde el servidor actual
Hace falta ademas (no estan en el repo): volcado de MariaDB (`mysqldump traccar`),
`/opt/traccar/data/velozatech-web` (frontend), y `database/` + `uploads/` de la API.
