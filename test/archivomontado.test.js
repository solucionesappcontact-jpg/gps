const assert = require('assert');
// traccar.xml montado suelto en Docker: rename da EBUSY y hay que escribir
// dentro del mismo archivo. Se simula el EBUSY (montar requiere root).
const os = require('os');
const path = require('path');
const fs = require('fs');
const TMP = path.join(os.tmpdir(), `platform-api-montado-${Date.now()}`);
fs.mkdirSync(path.join(TMP, 'conf'), { recursive: true });
const FILE = path.join(TMP, 'conf', 'traccar.xml');
fs.writeFileSync(FILE, '<?xml version="1.0"?>\n<!DOCTYPE properties SYSTEM "http://java.sun.com/dtd/properties.dtd">\n<properties>\n<entry key="database.driver">x</entry>\n</properties>\n');
Object.assign(process.env, { TRACCAR_CONFIG_FILE: FILE, DATABASE_FILE: path.join(TMP, 'api.db'), UPLOADS_DIR: path.join(TMP, 'up') });
const xml = require('../src/integrations/traccarXml');

const results = [];
const test = (name, fn) => { try { fn(); results.push(['OK', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const realRename = fs.renameSync;
const busy = (code) => { fs.renameSync = () => { const e = new Error(`${code}: resource busy or locked, rename`); e.code = code; throw e; }; };

test('traccar.xml montado suelto (EBUSY): se guarda dentro del mismo archivo', () => {
  const inode = fs.statSync(FILE).ino;
  busy('EBUSY');
  try {
    const copy = xml.write({ 'whatsapp.enable': 'true' });
    assert.ok(copy && fs.existsSync(copy), 'saca la copia de seguridad antes');
  } finally {
    fs.renameSync = realRename;
  }
  assert.match(fs.readFileSync(FILE, 'utf8'), /<entry key='whatsapp.enable'>true<\/entry>/);
  assert.strictEqual(fs.statSync(FILE).ino, inode, 'el mismo archivo (el montaje sigue funcionando)');
  assert.ok(!fs.existsSync(`${FILE}.tmp`), 'no deja el temporal');
});

test('sin problemas de montaje sigue usando temporal + rename', () => {
  xml.write({ 'whatsapp.enable': 'false' });
  assert.match(fs.readFileSync(FILE, 'utf8'), /<entry key='whatsapp.enable'>false<\/entry>/);
  assert.ok(!fs.existsSync(`${FILE}.tmp`));
});

test('otros errores no se esconden', () => {
  busy('EIO');
  try {
    assert.throws(() => xml.write({ 'whatsapp.enable': 'true' }), /EIO/);
  } finally {
    fs.renameSync = realRename;
  }
  assert.match(fs.readFileSync(FILE, 'utf8'), /whatsapp.enable'>false/, 'el original queda intacto');
});

const failed = results.filter((r) => r[0] !== 'OK');
results.forEach((r) => console.log(r.join(' | ')));
console.log(failed.length ? `${failed.length} FALLARON` : `${results.length}/${results.length} pruebas de archivo montado OK`);
process.exit(failed.length ? 1 : 0);
