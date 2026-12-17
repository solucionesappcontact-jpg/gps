const assert = require('assert');
// Pruebas del WhatsApp tipo «Gateway SMS» (sin servidores: solo la lógica).
const path = require('path');
const gateway = require(path.join(__dirname, '..', 'src', 'integrations', 'whatsappGateway'));

const results = [];
const test = (name, fn) => {
  try {
    fn();
    results.push(['OK', name]);
  } catch (e) {
    results.push(['FAIL', name, e.message]);
  }
};

const URL = 'https://waapi.ejemplo.org/api/message?token=ABC123&to=%NUMBER%&message=%MESSAGE%';

test('whatsapp: POST JSON lleva la URL con datos y el mismo JSON en el cuerpo', () => {
  const r = gateway.buildRequest({ method: 'POST', encoding: 'json', auth: 'none', url: URL }, '593991234567', 'Hola & "chau"');
  assert.strictEqual(r.method, 'POST');
  assert.strictEqual(r.url, 'https://waapi.ejemplo.org/api/message?token=ABC123&to=593991234567&message=Hola%20%26%20%22chau%22');
  assert.deepStrictEqual(JSON.parse(r.body), { token: 'ABC123', to: '593991234567', message: 'Hola & "chau"' });
  assert.strictEqual(r.headers['Content-Type'], 'application/json');
});

test('whatsapp: GET sin cuerpo; formulario; autenticación y cabeceras', () => {
  let r = gateway.buildRequest({ method: 'GET', url: URL }, '5939', 'x y');
  assert.strictEqual(r.body, undefined);
  assert.ok(r.url.endsWith('to=5939&message=x%20y'));
  r = gateway.buildRequest({ method: 'POST', encoding: 'form', auth: 'basic', user: 'u', password: 'p', headers: 'Accept: text/plain; X-Key: 9;', url: URL }, '5939', 'a+b');
  assert.strictEqual(r.body, 'token=ABC123&to=5939&message=a%2Bb');
  assert.strictEqual(r.headers.Authorization, `Basic ${Buffer.from('u:p').toString('base64')}`);
  assert.strictEqual(r.headers.Accept, 'text/plain');
  assert.strictEqual(r.headers['X-Key'], '9');
  r = gateway.buildRequest({ method: 'POST', auth: 'token', token: 'Bearer T', url: URL }, '1', '2');
  assert.strictEqual(r.headers.Authorization, 'Bearer T');
});

test('whatsapp: se traduce a traccar.xml (POST a URL fija con {phone} y {message})', () => {
  let e = gateway.toTraccar({ method: 'POST', encoding: 'json', url: URL });
  assert.strictEqual(e['sms.http.url'], 'https://waapi.ejemplo.org/api/message?token=ABC123');
  assert.deepStrictEqual(JSON.parse(e['sms.http.template']), { token: 'ABC123', to: '{phone}', message: '{message}' });
  e = gateway.toTraccar({ method: 'POST', encoding: 'form', headers: 'X-Api-Key: 77', url: URL });
  assert.strictEqual(e['sms.http.template'], 'token=ABC123&to={phone}&message={message}');
  assert.strictEqual(e['sms.http.authorizationHeader'], 'X-Api-Key');
  assert.strictEqual(e['sms.http.authorization'], '77');
});

test('whatsapp: la configuración antigua de traccar.xml se ve como URL con variables', () => {
  const v = gateway.view({ url: 'https://api.x/send', template: '{"token":"T1","to":"{phone}","message":"{message}"}' });
  assert.strictEqual(v.method, 'POST');
  assert.strictEqual(v.encoding, 'json');
  assert.strictEqual(v.url, `https://api.x/send?token=${gateway.MASK}&to=%NUMBER%&message=%MESSAGE%`);
  const r = gateway.buildRequest({ url: 'https://api.x/send', template: '{"token":"T1","to":"{phone}","message":"{message}"}' }, '5', 'hi "x"');
  assert.deepStrictEqual(JSON.parse(r.body), { token: 'T1', to: '5', message: 'hi "x"' });
});

test('whatsapp: validación y claves ocultas que se conservan', () => {
  assert.throws(() => gateway.clean({ url: 'ftp://x' }), /http/);
  assert.throws(() => gateway.clean({ url: 'https://x.com/?to=%NUMBER%' }), /%MESSAGE%/);
  assert.throws(() => gateway.clean({ auth: 'token', url: URL }), /token/);
  const saved = gateway.clean({ method: 'POST', auth: 'token', token: 'Bearer Z', url: URL });
  const shown = gateway.view(saved);
  assert.ok(!JSON.stringify(shown).includes('ABC123') && !JSON.stringify(shown).includes('Bearer Z'));
  const again = gateway.clean({ ...shown }, saved);
  assert.strictEqual(again.url, URL);
  assert.strictEqual(again.token, 'Bearer Z');
});

for (const [status, name, error] of results) console.log(status === 'OK' ? '✔' : '✘', name, error || '');
const failed = results.filter((r) => r[0] !== 'OK').length;
console.log(`\n${results.length - failed}/${results.length} pruebas OK`);
process.exit(failed ? 1 : 0);
