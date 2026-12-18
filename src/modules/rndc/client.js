const config = require('../../config/env');
const xml = require('./xml');

// ===================================================================
// CLIENTE DEL WEB SERVICE DEL RNDC (SOAP rpc/encoded)
// ===================================================================
// Método AtenderMensajeRNDC con un único parámetro «Request» que lleva el XML.
// Guía de uso del web service del RNDC V4 y Guía de monitoreo de flota v8.
//   Respuesta correcta:  <root><ingresoid>123</ingresoid></root>
//   Respuesta con error: <root><errormsg>...</errormsg></root>
// ===================================================================

const NAMESPACE = 'urn:BPMServicesIntf-IBPMServices';
const SOAP_ACTION = `${NAMESPACE}#AtenderMensajeRNDC`;

const soapEnvelope = (request) =>
    '<?xml version="1.0" encoding="ISO-8859-1"?>' +
    '<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" ' +
    'xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
    'xmlns:SOAP-ENC="http://schemas.xmlsoap.org/soap/encoding/">' +
    '<SOAP-ENV:Body>' +
    `<NS1:AtenderMensajeRNDC xmlns:NS1="${NAMESPACE}" SOAP-ENV:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<Request xsi:type="xsd:string">${xml.escape(request)}</Request>` +
    '</NS1:AtenderMensajeRNDC></SOAP-ENV:Body></SOAP-ENV:Envelope>';

// Errores del RNDC que NO se arreglan reintentando (el dato está mal o ya existe).
class RndcError extends Error {
    constructor(message, { duplicate = false, retryable = false, code = '' } = {}) {
        super(message);
        this.name = 'RndcError';
        this.duplicate = duplicate;
        this.retryable = retryable;
        this.code = code;
    }
}

const urlFor = (environment, contingency = false) => {
    if (environment === 'produccion') return contingency ? config.rndc.urls.contingencia : config.rndc.urls.produccion;
    return config.rndc.urls.pruebas;
};

// Envía el XML y devuelve el árbol de <root>. Lanza RndcError si hay <errormsg>.
async function call({ environment, request }) {
    let response;
    try {
        response = await fetch(urlFor(environment), {
            method: 'POST',
            headers: {
                'Content-Type': 'text/xml; charset=ISO-8859-1',
                SOAPAction: SOAP_ACTION,
            },
            body: Buffer.from(soapEnvelope(request), 'latin1'),
            signal: AbortSignal.timeout(config.rndc.timeoutMs),
        });
    } catch (error) {
        // Sin conexión o caído: se reintenta (el RNDC permite enviar hasta 24 h después de restablecido).
        throw new RndcError(`No se pudo conectar con el RNDC: ${error.message}`, { retryable: true });
    }
    const body = Buffer.from(await response.arrayBuffer()).toString('latin1');
    if (response.status >= 500) {
        throw new RndcError(`El RNDC respondió ${response.status}`, { retryable: true });
    }

    // La respuesta SOAP trae el XML escapado dentro de <return>.
    const envelope = xml.parse(body);
    const find = (node, name) => {
        if (!node) return null;
        if (node.name === name) return node;
        for (const item of node.children) {
            const found = find(item, name);
            if (found) return found;
        }
        return null;
    };
    const fault = find(envelope, 'faultstring');
    if (fault) throw new RndcError(`SOAP: ${xml.unescape(fault.text).trim()}`, { retryable: response.status >= 500 });
    const ret = find(envelope, 'return');
    const inner = ret ? xml.unescape(ret.text).trim() : body;
    const root = find(xml.parse(inner), 'root');
    if (!root) throw new RndcError('Respuesta del RNDC ilegible', { retryable: true });

    const errormsg = xml.text(root, 'errormsg');
    if (errormsg) {
        const code = (/error\s+([a-z]{3}\d{3})/i.exec(errormsg) || /^(GPS\d+)/i.exec(errormsg) || [])[1] || '';
        throw new RndcError(errormsg, {
            duplicate: /duplicado/i.test(errormsg),
            // GPS200 = consultó antes de tiempo; se reintenta luego.
            retryable: /^GPS200/i.test(errormsg) || /GPS200/i.test(code),
            code: code.toUpperCase(),
        });
    }
    return root;
}

// ---------- Operaciones ----------

// Consulta de manifiestos autorizados (tipo 9, proceso 4).
async function queryManifests(account, { which = 'NUEVOS', radicado = null } = {}) {
    const documento = { numidgps: account.nit };
    if (radicado) documento.ingresoidmanifiesto = radicado;
    else documento.manifiestos = which;
    const root = await call({
        environment: account.environment,
        request: xml.buildRequest({
            username: account.username,
            password: account.password,
            tipo: 9,
            procesoid: 4,
            documento,
        }),
    });
    return parseManifests(root);
}

const toNumber = (value) => {
    if (String(value ?? '').trim() === '') return null;
    const n = Number(String(value).replace(',', '.'));
    return Number.isFinite(n) ? n : null;
};

function parseManifests(root) {
    const out = [];
    for (const doc of xml.children(root, 'documento')) {
        const points = xml.children(xml.child(doc, 'puntoscontrol'), 'puntocontrol').map((p) => ({
            code: Number(xml.text(p, 'codpuntocontrol')),
            municipality: xml.text(p, 'codmunicipio'),
            address: xml.text(p, 'direccion'),
            date: xml.text(p, 'fechacita'),
            time: xml.text(p, 'horacita'),
            latitude: toNumber(xml.text(p, 'latitud')),
            longitude: toNumber(xml.text(p, 'longitud')),
            agreedMinutes: toNumber(xml.text(p, 'tiempopactado')),
            adjustment: Number(xml.text(p, 'ajuste')) || 0,
        }));
        out.push({
            radicado: xml.text(doc, 'ingresoidmanifiesto'),
            transportNit: xml.text(doc, 'numnitempresatransporte'),
            number: xml.text(doc, 'nummanifiestocarga'),
            issuedAt: xml.text(doc, 'fechaexpedicionmanifiesto'),
            plate: xml.text(doc, 'numplaca'),
            adjustment: Number(xml.text(doc, 'ajuste')) || 0,
            points: points.filter((p) => Number.isInteger(p.code)),
        });
    }
    return out.filter((m) => m.radicado);
}

// Envía un RMM (tiempos reales de un punto), una novedad RNMM o una anulación.
const PROCESS = { rmm: 60, rnmm: 46, anulacion: 68 };

async function send(account, kind, variables) {
    const procesoid = PROCESS[kind];
    if (!procesoid) throw new Error(`Tipo de envío desconocido: ${kind}`);
    const root = await call({
        environment: account.environment,
        request: xml.buildRequest({
            username: account.username,
            password: account.password,
            tipo: 1,
            procesoid,
            variables: { numidgps: account.nit, ...variables },
        }),
    });
    return xml.text(root, 'ingresoid');
}

module.exports = { call, queryManifests, parseManifests, send, RndcError, soapEnvelope };
