# Web (frontend compilado)

`dist/` es el build de la web (copiado de `/opt/traccar/data/velozatech-web` del servidor anterior).
**No es el codigo fuente**: para cambiar la web hace falta el proyecto original (Vite).

La imagen (`Dockerfile`) sirve la web con nginx y reenvia:
- `/api/*` -> Traccar (`TRACCAR_UPSTREAM`, por defecto `web_solucionesapp_traccar:8082`)
- `/platform-api/*` y `/manifest.webmanifest` -> API (`API_UPSTREAM`, por defecto `web_solucionesapp_api_gps:3610`)

## EasyPanel
Servicio **App** nuevo, nombre `web`: Source GitHub (este repo, rama `main`), Build **Dockerfile**,
ruta de build `/web`. Si tus servicios se llaman distinto, cambia las variables `TRACCAR_UPSTREAM`
y `API_UPSTREAM` en Environment. Dominio: puerto `80`.
