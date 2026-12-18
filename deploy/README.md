# Despliegue completo (Docker Compose / EasyPanel)

MariaDB + Traccar 6.16 + velozatech-api + nginx. Sin pasos por SSH: el servicio `init`
crea `traccar.xml` la primera vez a partir de `traccar/traccar.xml.template` y tus variables.

```
Navegador -> proxy(nginx:80) -+-> /platform-api/*  -> velozatech-api:3610
                              +-> todo lo demas    -> traccar:8082 (web + /api + websocket)
GPS -> puertos 5000-5099 (tcp/udp) -> traccar
```

## EasyPanel
1. Proyecto > **+ Service > Compose**. Source: Git, repo y rama `main`, ruta `deploy/docker-compose.yml`.
2. **Environment**: pega `deploy/.env.example` y completa DOMAIN, claves, FORWARD_SECRET, Telegram.
3. **Deploy**.
4. **Domains**: tu dominio -> servicio `proxy`, puerto `80`, HTTPS.
5. Firewall del VPS: abre 5000-5099 TCP/UDP (y 6025-6027 si usas video). No abras 8082 ni 3610.
6. Abre `https://DOMINIO`, registra el primer usuario (queda administrador), crea el usuario
   de servicio (administrador), genera su token, ponlo en `TRACCAR_SERVICE_TOKEN` y **Deploy** otra vez.
7. Prueba `https://DOMINIO/platform-api/health`.

Los canales de Firebase y WhatsApp se configuran luego desde la plataforma (Servidor > Canales).
Para cambiar un valor del `traccar.xml` despues del primer arranque, hazlo desde la plataforma:
el archivo ya no se regenera desde las variables.

## Frontend personalizado
Usa la web estandar de Traccar incluida en la imagen. Para tu build propio, monta una carpeta
en `/opt/traccar/web` del servicio `traccar` y agrega `web.path` en `traccar.xml`.
