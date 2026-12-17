const { HttpError } = require('../utils/http');

// ===================================================================
// WHATSAPP POR HTTP (igual que un «Gateway SMS»)
// ===================================================================
// Una sola forma de configurarlo para el administrador y los gerentes:
//   method:   POST | GET
//   encoding: json | form        (cómo va el cuerpo en POST)
//   auth:     none | basic | token
//   user / password              (auth = basic)
//   token                        (auth = token → cabecera Authorization)
//   headers:  "Accept: text/plain; X-Api-Key: abc;"
//   url:      https://api.com/api/message?token=…&to=%NUMBER%&message=%MESSAGE%
// Variables: %NUMBER% (teléfono) y %MESSAGE% (texto). También {phone}/{message}.
// %NUMBER_NOPLUS%: el teléfono sin «+» (593991112222), para las APIs que lo piden así.
//
// En POST, los parámetros de la URL también se envían en el cuerpo (JSON o
// formulario), así funciona con las APIs que leen uno u otro.
//
// Traccar (alertas nativas) solo sabe hacer POST a una URL fija con un
// cuerpo donde reemplaza {phone} y {message}: toTraccar() lo traduce solo.
// ===================================================================

const MASK = '••••••••';
const NUMBER = /%NUMBER%|\{phone\}/g;
const NUMBER_NOPLUS = /%NUMBER_NOPLUS%/g;
const noPlus = (phone) => String(phone).replace(/^\+/, '');
const MESSAGE = /%MESSAGE%|\{message\}/g;
const SECRET_PARAM = /token|key|secret|pass|auth|apikey/i;

const has = (value) => value !== undefined && value !== null && String(value).trim() !== '';

// "A: b; C: d" o una por línea → [['A','b'], ['C','d']]
function parseHeaders(text) {
    return String(text || '')
        .split(/[;\n]+/)
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
            const at = part.indexOf(':');
            return at > 0 ? [part.slice(0, at).trim(), part.slice(at + 1).trim()] : null;
        })
        .filter((pair) => pair && /^[A-Za-z0-9-]{1,60}$/.test(pair[0]));
}

const splitUrl = (url) => {
    const at = url.indexOf('?');
    return at < 0 ? { base: url, query: '' } : { base: url.slice(0, at), query: url.slice(at + 1) };
};

// Parámetros de la URL respetando %NUMBER% / %MESSAGE% (sin decodificarlos).
const paramsOf = (url) =>
    splitUrl(url)
        .query.split('&')
        .filter(Boolean)
        .map((pair) => {
            const at = pair.indexOf('=');
            const key = decodeURIComponent(at < 0 ? pair : pair.slice(0, at));
            const raw = at < 0 ? '' : pair.slice(at + 1);
            const value = /%NUMBER(?:_NOPLUS)?%|%MESSAGE%|\{phone\}|\{message\}/.test(raw) ? raw : safeDecode(raw);
            return [key, value];
        });

function safeDecode(value) {
    try {
        return decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
        return value;
    }
}

// Configuración guardada → forma completa (también la antigua: url + template).
function normalize(config) {
    const c = config || {};
    if (!c.method && has(c.template)) {
        // Forma antigua (Traccar): POST a url fija con cuerpo plantilla.
        return { legacy: true, method: 'POST', url: String(c.url || ''), template: String(c.template), auth: c.authorization ? 'token' : c.user ? 'basic' : 'none', token: c.authorization || '', user: c.user || '', password: c.password || '', headers: '' };
    }
    return {
        method: c.method === 'GET' ? 'GET' : 'POST',
        encoding: c.encoding === 'form' ? 'form' : 'json',
        auth: ['basic', 'token'].includes(c.auth) ? c.auth : 'none',
        user: String(c.user || ''),
        password: String(c.password || ''),
        token: String(c.token || ''),
        headers: String(c.headers || ''),
        url: String(c.url || '').trim(),
    };
}

const complete = (config) => {
    const c = normalize(config);
    if (c.legacy) return has(c.url) && has(c.template);
    return /^https?:\/\//i.test(c.url) && /%NUMBER(?:_NOPLUS)?%|\{phone\}/.test(c.url) && /%MESSAGE%|\{message\}/.test(c.url);
};

// Oculta los valores sensibles de la URL (token=…) para mostrarla en la web.
function maskUrl(url) {
    const { base, query } = splitUrl(url);
    if (!query) return url;
    const parts = query.split('&').map((pair) => {
        const at = pair.indexOf('=');
        if (at < 0) return pair;
        const key = pair.slice(0, at);
        const value = pair.slice(at + 1);
        return SECRET_PARAM.test(key) && value && !/%NUMBER(?:_NOPLUS)?%|%MESSAGE%/.test(value) ? `${key}=${MASK}` : pair;
    });
    return `${base}?${parts.join('&')}`;
}

// Si la URL llega con ••••, se recupera el valor guardado de ese parámetro.
function unmaskUrl(url, previousUrl) {
    if (!url.includes(MASK) || !previousUrl) return url;
    const previous = Object.fromEntries(
        splitUrl(previousUrl)
            .query.split('&')
            .filter(Boolean)
            .map((pair) => {
                const at = pair.indexOf('=');
                return at < 0 ? [pair, ''] : [pair.slice(0, at), pair.slice(at + 1)];
            }),
    );
    const { base, query } = splitUrl(url);
    const parts = query.split('&').map((pair) => {
        const at = pair.indexOf('=');
        if (at < 0) return pair;
        const key = pair.slice(0, at);
        return pair.slice(at + 1) === MASK && previous[key] !== undefined ? `${key}=${previous[key]}` : pair;
    });
    return `${base}?${parts.join('&')}`;
}

// Para la web: sin claves.
function view(config) {
    const c = normalize(config);
    if (c.legacy) {
        // Se muestra como URL con variables (lo mismo que se enviará).
        return view(fromTemplate(c));
    }
    return {
        method: c.method,
        encoding: c.encoding,
        auth: c.auth,
        user: c.user,
        password: has(c.password) ? MASK : '',
        token: has(c.token) ? MASK : '',
        headers: c.headers,
        url: maskUrl(c.url),
    };
}

// Lo que llega del navegador → configuración lista para guardar.
function clean(input, previous) {
    const old = previous ? normalize(previous) : null;
    // eslint-disable-next-line no-use-before-define
    const prev = old ? (old.legacy ? fromTemplate(old) : old) : normalize({});
    const body = input || {};
    let url = String(body.url ?? '').trim();
    url = unmaskUrl(url, prev.url);
    if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new HttpError(400, 'La URL debe empezar con http:// o https://');
    if (!/%NUMBER(?:_NOPLUS)?%|\{phone\}/.test(url)) throw new HttpError(400, 'Falta la variable %NUMBER% en la URL');
    if (!/%MESSAGE%|\{message\}/.test(url)) throw new HttpError(400, 'Falta la variable %MESSAGE% en la URL');
    const keep = (value, old) => (value === undefined || value === MASK ? old : String(value));
    const config = {
        method: body.method === 'GET' ? 'GET' : 'POST',
        encoding: body.encoding === 'form' ? 'form' : 'json',
        auth: ['basic', 'token'].includes(body.auth) ? body.auth : 'none',
        user: String(body.user ?? '').trim().slice(0, 120),
        password: keep(body.password, prev.password).slice(0, 200),
        token: keep(body.token, prev.token).trim().slice(0, 500),
        headers: String(body.headers ?? '').trim().slice(0, 1000),
        url: url.slice(0, 1500),
    };
    if (config.auth === 'basic' && !has(config.user)) throw new HttpError(400, 'Falta el usuario de la autenticación básica');
    if (config.auth === 'token' && !has(config.token)) throw new HttpError(400, 'Falta el token de autenticación');
    return config;
}

// Forma antigua (url + plantilla del cuerpo) → URL con variables.
function fromTemplate(legacy) {
    const template = String(legacy.template || '').trim();
    let pairs = [];
    let encoding = 'json';
    if (template.startsWith('{')) {
        try {
            pairs = Object.entries(JSON.parse(template)).map(([k, v]) => [k, String(v)]);
        } catch {
            pairs = [];
        }
    } else {
        encoding = 'form';
        pairs = template.split('&').filter(Boolean).map((pair) => {
            const at = pair.indexOf('=');
            return [safeDecode(at < 0 ? pair : pair.slice(0, at)), at < 0 ? '' : pair.slice(at + 1)];
        });
    }
    const query = pairs
        .map(([k, v]) => `${encodeURIComponent(k)}=${v.replace(/\{phone\}/g, '%NUMBER%').replace(/\{message\}/g, '%MESSAGE%').replace(/[^%A-Za-z0-9._~-]/g, (ch) => encodeURIComponent(ch))}`)
        .join('&');
    const { base } = splitUrl(String(legacy.url || ''));
    return {
        method: 'POST',
        encoding,
        auth: legacy.auth || 'none',
        user: legacy.user || '',
        password: legacy.password || '',
        token: legacy.token || '',
        headers: '',
        url: query ? `${base}?${query}` : base,
    };
}

// Petición HTTP para un mensaje.
function buildRequest(config, phone, message) {
    const c = normalize(config);
    const headers = {};
    if (c.auth === 'basic') headers.Authorization = `Basic ${Buffer.from(`${c.user}:${c.password}`).toString('base64')}`;
    if (c.auth === 'token') headers.Authorization = c.token;
    if (c.legacy) {
        const isJson = c.template.startsWith('{') || c.template.startsWith('[');
        const fill = (value) => (isJson ? JSON.stringify(String(value)).slice(1, -1) : encodeURIComponent(value));
        headers['Content-Type'] = isJson ? 'application/json' : 'application/x-www-form-urlencoded';
        return { url: c.url, method: 'POST', headers, body: c.template.replace(/\{phone\}/g, fill(phone)).replace(/\{message\}/g, fill(message)) };
    }
    parseHeaders(c.headers).forEach(([name, value]) => {
        headers[name] = value;
    });
    const url = c.url.replace(NUMBER_NOPLUS, encodeURIComponent(noPlus(phone))).replace(NUMBER, encodeURIComponent(phone)).replace(MESSAGE, encodeURIComponent(message));
    if (c.method === 'GET') return { url, method: 'GET', headers };
    const params = paramsOf(c.url).map(([k, v]) => [k, v.replace(NUMBER_NOPLUS, noPlus(phone)).replace(NUMBER, phone).replace(MESSAGE, message)]);
    let body;
    if (c.encoding === 'form') {
        body = new URLSearchParams(params).toString();
        if (!headers['Content-Type']) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else {
        body = JSON.stringify(Object.fromEntries(params));
        if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    }
    return { url, method: 'POST', headers, body };
}

// Para traccar.xml (alertas nativas): POST a la URL sin variables y cuerpo
// con {phone}/{message}. Solo admite una cabecera (la de autenticación).
function toTraccar(config) {
    const c = normalize(config);
    const params = paramsOf(c.url);
    const fixed = params.filter(([, v]) => !/%NUMBER(?:_NOPLUS)?%|%MESSAGE%|\{phone\}|\{message\}/.test(v));
    const { base } = splitUrl(c.url);
    const url = fixed.length ? `${base}?${new URLSearchParams(fixed).toString()}` : base;
    const asTraccar = (v) => v.replace(/%NUMBER(?:_NOPLUS)?%/g, '{phone}').replace(/%MESSAGE%/g, '{message}');
    const template =
        c.encoding === 'form'
            ? params.map(([k, v]) => `${encodeURIComponent(k)}=${/\{phone\}|\{message\}|%NUMBER(?:_NOPLUS)?%|%MESSAGE%/.test(v) ? asTraccar(v) : encodeURIComponent(v)}`).join('&')
            : JSON.stringify(Object.fromEntries(params.map(([k, v]) => [k, asTraccar(v)])));
    const entries = {
        'sms.http.url': url,
        'sms.http.template': template,
        'sms.http.authorization': null,
        'sms.http.authorizationHeader': null,
        'sms.http.user': null,
        'sms.http.password': null,
    };
    if (c.auth === 'token') entries['sms.http.authorization'] = c.token;
    else if (c.auth === 'basic') {
        entries['sms.http.user'] = c.user;
        entries['sms.http.password'] = c.password;
    } else {
        const [first] = parseHeaders(c.headers).filter(([name]) => !/^content-type$/i.test(name));
        if (first) {
            entries['sms.http.authorizationHeader'] = first[0];
            entries['sms.http.authorization'] = first[1];
        }
    }
    return entries;
}

module.exports = { MASK, normalize, complete, view, clean, buildRequest, toTraccar, fromTemplate, parseHeaders, maskUrl };
