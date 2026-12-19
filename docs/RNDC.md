# RNDC · Reporte de tiempos logísticos

La plataforma actúa como **Empresa de Monitoreo de Flota (EMF)** ante el RNDC del
Ministerio de Transporte: informa a qué hora llegó y salió cada vehículo de los puntos
de cargue y descargue de un manifiesto. Está basado en la *Guía de monitoreo de flota v8*
y la *Guía de uso del web service del RNDC V4*.

## Cómo funciona

1. **Consulta** (cada 15 min, y todos los manifiestos una vez al día): pide al RNDC los
   manifiestos donde una empresa de transporte autorizó el NIT de la EMF (tipo 9, proceso 4).
2. **Vehículo**: cada manifiesto se liga al dispositivo de Traccar por la **placa**. Se usa el
   atributo del dispositivo `placa`; si no existe, la placa escrita en el nombre (ej. `Hilux <ABC-123>`).
   Solo se buscan dispositivos de la empresa dueña de la cuenta.
3. **Geocerca**: cada punto de control es un círculo (radio configurable, 200 m por defecto).
   Llegada = primera posición dentro. Salida = 2 posiciones seguidas fuera de 1,25 × el radio.
   Si el vehículo estuvo dentro menos de la **permanencia mínima** (5 min por defecto, `minDwellMinutes`)
   solo pasó por ahí: no cuenta como llegada y no se reporta nada.
4. **RMM** (proceso 60): al salir se envía la llegada y salida reales. Si el vehículo pasa
   ~68 h dentro, se envía con `sinsalida = S` antes de las 72 h que da el RNDC.
5. **RNMM** (proceso 46, novedades): automática la **1** (el vehículo no llegó: se envía entre 24 y 25 h
   después de la cita) y la **2** (la placa no está en la plataforma: una vez, pasada la cita).
   Las 3, 4, 5 y 6 se envían a mano.
6. **Reintentos**: si el RNDC está caído o hay un error de red se reintenta (2, 4, 8… hasta 60 min)
   hasta el plazo del envío (72 h para el RMM). Si el RNDC contesta con un error de datos el envío
   queda *rechazado* y se puede corregir y reintentar. Un duplicado se da por enviado.
7. **Cierre de puntos**: un punto que no recibió al vehículo vence 25 h después de su cita (con las novedades
   automáticas apagadas simplemente vence, sin enviar nada). Sin cita legible se usa la fecha en que se informó + 24 h.
8. **Ajustes**: cambio de cita, de sitio, anulación del manifiesto o trasbordo no planeado se
   aplican automáticamente (anulado/trasbordo suspenden el monitoreo).

Las horas se informan en hora de Colombia (UTC-5), formato `dd/mm/aaaa` y `HH:MM`.

## Configuración

Variable obligatoria en el servidor: **`RNDC_SECRET_KEY`** (≥ 16 caracteres). Con ella se cifran
(AES-256-GCM) el usuario y la clave del RNDC de cada empresa en la base de datos. Nunca se muestran
completos ni se escriben en los registros.

Cada empresa (gerente) configura **su** cuenta (el administrador, la general o la de una empresa con
`?managerId=`):

| Método | Ruta | Para qué |
|---|---|---|
| GET/PUT/DELETE | `/rndc/account` | Ver/guardar/borrar usuario, clave, NIT (`numidgps`), ambiente (`pruebas`/`produccion`), radio, novedades automáticas, activar |
| POST | `/rndc/poll` | Consultar ya los manifiestos (sirve para probar las credenciales). `{"all":true}` pide TODOS |
| GET | `/rndc/manifests` | Manifiestos con sus puntos y envíos |
| GET | `/rndc/events` | Envíos (`?status=pending|sent|rejected|expired`) |
| POST | `/rndc/events/:id/retry` | Reintentar un envío rechazado o vencido |
| POST | `/rndc/events/:id/annul` | Anular un RMM enviado (proceso 68), `{"observaciones":"..."}` |
| POST | `/rndc/manifests/:id/novelty` | Novedad manual `{"codnovedad":3,"codpuntocontrol":1}` |
| POST | `/rndc/points/:id/report` | Reporte manual si el GPS falló `{"arrivedAt","departedAt"}` o `{"noExit":true}` |

Usuario del web service: la EMF lo solicita en el portal RNDC2 y crea un usuario de monitoreo
(tipo 2), con forma `usuario@NIT`. El ambiente de **pruebas** del Ministerio usa los mismos usuarios y
claves que producción.

## Consulta desde otra plataforma (solo lectura)

La plataforma de la empresa de transporte (p. ej. Ruta) puede ver el estado de cada manifiesto sin tener
sesión de Traccar. Variable: **`RNDC_INTEGRATION_KEY`** (≥ 16 caracteres, la inventas tú; la misma se pone en la otra plataforma).

```
GET /platform-api/integration/rndc/manifests?managerId=7&radicado=123456789
Cabecera: X-Integration-Key: <la llave>
```

Filtros: `managerId` (obligatorio: la empresa en el GPS) y uno de `radicado`, `plate` o `status`. Devuelve los manifiestos con sus
puntos (cita, llegada, salida, estado) y los envíos al RNDC (sin credenciales ni datos internos). No permite cambiar nada.

## Probar sin credenciales (simulador)

```bash
node test/rndcSimulator.js 18999
# RNDC_URL_PRUEBAS=http://127.0.0.1:18999/soap/IBPMServices
# usuario: usuario@900123456   clave: clave-simulada
npm test           # incluye test/rndc.test.js
```

## Límites conocidos

- Un solo punto de control por posición se evalúa contra el círculo; las remesas consolidadas con
  reglas especiales (`tipoconsolidada`) y los viajes fuera del alcance de la guía no se tratan de forma especial.
- Las coordenadas del RMM son las de la posición donde se detectó la llegada.
- Las posiciones anteriores a la fecha en que se informó el manifiesto se ignoran.
- Esta versión no incluye pantalla en la web (solo la API); el frontend compilado no tiene fuentes en el repo.
