// ===================================================================
// SIMULADOR DEL WEB SERVICE DEL RNDC
// ===================================================================
// Imita lo que dice la guía del Ministerio (SOAP AtenderMensajeRNDC):
//   - consulta de manifiestos (tipo 9, proceso 4) con límite de 15 minutos (GPS200),
//   - RMM (proceso 60): duplicados y plazo de 72 h,
//   - RNMM (proceso 46) y anulación de RMM (proceso 68).
// Sirve para probar sin credenciales reales. Para usarlo con la API:
//     node test/rndcSimulator.js 18999
//     RNDC_URL_PRUEBAS=http://127.0.0.1:18999/soap/IBPMServices
// y en la cuenta RNDC usuario «usuario@900123456» / clave «clave-simulada».
// ===================================================================
const http = require('http');
const xml = require('../src/modules/rndc/xml');

function createSimulator({ user = 'usuario@900123456', pass = 'clave-simulada' } = {}) {
    const state = {
        manifests: [], // manifiestos autorizados (en formato de la respuesta)
        delivered: new Set(), // radicados ya entregados en NUEVOS
        received: [], // todo lo que llegó: { procesoid, variables }
        lastQueryAt: 0,
        rateLimit: true,
        down: false, // simula caída del RNDC (HTTP 503)
        failNext: null, // mensaje de error forzado para el próximo envío
        nextId: 1000,
        seen: new Set(),
    };

    const reply = (res, inner) => {
        const body =
            '<?xml version="1.0" encoding="ISO-8859-1"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">' +
            `<SOAP-ENV:Body><NS1:AtenderMensajeRNDCResponse xmlns:NS1="urn:BPMServicesIntf-IBPMServices"><return xsi:type="xsd:string">${xml.escape(inner)}</return>` +
            '</NS1:AtenderMensajeRNDCResponse></SOAP-ENV:Body></SOAP-ENV:Envelope>';
        res.writeHead(200, { 'Content-Type': 'text/xml; charset=ISO-8859-1' });
        res.end(Buffer.from(body, 'latin1'));
    };
    const error = (res, message) => reply(res, `<?xml version='1.0' encoding='ISO-8859-1' ?><root><errormsg>${message}</errormsg></root>`);
    const ok = (res, id) => reply(res, `<?xml version='1.0' encoding='ISO-8859-1' ?><root><ingresoid>${id}</ingresoid></root>`);

    const manifestXml = (m) =>
        `<documento><ingresoidmanifiesto>${m.radicado}</ingresoidmanifiesto><numnitempresatransporte>${m.transportNit || '800111222'}</numnitempresatransporte>` +
        `<nummanifiestocarga>${m.number || m.radicado}</nummanifiestocarga><fechaexpedicionmanifiesto>${m.issued || '2026/03/04'}</fechaexpedicionmanifiesto>` +
        `<numplaca>${m.plate}</numplaca>${m.ajuste ? `<ajuste>${m.ajuste}</ajuste>` : ''}<puntoscontrol>` +
        m.points.map((p) =>
            `<puntocontrol><codpuntocontrol>${p.code}</codpuntocontrol><codmunicipio>${p.municipality || '05001000'}</codmunicipio>` +
            `<direccion>${xml.escape(p.address || 'Bodega')}</direccion><fechacita>${p.date}</fechacita><horacita>${p.time || ''}</horacita>` +
            `<latitud>${p.latitude}</latitud><longitud>${p.longitude}</longitud><tiempopactado>${p.agreedMinutes ?? 60}</tiempopactado>${p.ajuste ? `<ajuste>${p.ajuste}</ajuste>` : ''}</puntocontrol>`).join('') +
        '</puntoscontrol></documento>';

    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            if (state.down) { res.writeHead(503); return res.end('caído'); }
            const text = Buffer.from(body, 'binary').toString('latin1');
            const request = /<Request[^>]*>([\s\S]*?)<\/Request>/.exec(text);
            if (!request) return error(res, 'error GPS000: solicitud sin Request');
            const root = xml.parse(xml.unescape(request[1])).children.find((n) => n.name === 'root');
            const acceso = xml.child(root, 'acceso');
            if (xml.text(acceso, 'username') !== user || xml.text(acceso, 'password') !== pass) return error(res, 'error SEG001: usuario o clave inválidos');
            const solicitud = xml.child(root, 'solicitud');
            const tipo = Number(xml.text(solicitud, 'tipo'));
            const proceso = Number(xml.text(solicitud, 'procesoid'));

            if (tipo === 9 && proceso === 4) {
                const doc = xml.child(root, 'documento');
                if (state.rateLimit && Date.now() - state.lastQueryAt < 15 * 60_000) return error(res, 'GPS200: debe esperar 15 minutos entre consultas');
                state.lastQueryAt = Date.now();
                const which = xml.text(doc, 'manifiestos') || 'ID';
                const list = state.manifests.filter((m) => which !== 'NUEVOS' || !state.delivered.has(m.radicado) || m.ajuste || m.points.some((p) => p.ajuste));
                list.forEach((m) => state.delivered.add(m.radicado));
                return reply(res, `<?xml version='1.0' encoding='ISO-8859-1' ?><root>${list.map(manifestXml).join('')}</root>`);
            }

            const variables = {};
            (xml.child(root, 'variables')?.children || []).forEach((n) => { variables[n.name] = xml.unescape(n.text).trim(); });
            state.received.push({ procesoid: proceso, variables });
            if (state.failNext) { const message = state.failNext; state.failNext = null; return error(res, message); }
            if (tipo === 1 && proceso === 60) {
                const key = `${variables.ingresoidmanifiesto}:${variables.codpuntocontrol}`;
                if (state.seen.has(key)) return error(res, 'duplicado:1 ya existe un RMM para este punto de control');
                if (!variables.fechallegada || !/^\d\d\/\d\d\/\d{4}$/.test(variables.fechallegada) || !/^\d\d:\d\d$/.test(variables.horallegada || '')) return error(res, 'error rmm020: fecha u hora de llegada inválida');
                if (!variables.sinsalida && !(variables.fechasalida && variables.horasalida)) return error(res, 'error rmm021: falta la salida');
                state.seen.add(key);
                state.nextId += 1;
                return ok(res, state.nextId);
            }
            if (tipo === 1 && (proceso === 46 || proceso === 68)) {
                state.nextId += 1;
                return ok(res, state.nextId);
            }
            return error(res, `error GPS001: proceso ${proceso} no soportado por el simulador`);
        });
    });
    return { server, state };
}

module.exports = { createSimulator };

if (require.main === module) {
    const port = Number(process.argv[2]) || 18999;
    const { server } = createSimulator();
    server.listen(port, () => console.log(`Simulador RNDC en http://127.0.0.1:${port}/soap/IBPMServices (usuario@900123456 / clave-simulada)`));
}
