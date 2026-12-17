// «Aplicar y reiniciar Traccar» en Docker: reinicia el contenedor de
// Traccar a través del socket de Docker (montado en el contenedor de la API).
//
// Con cientos de puertos de GPS publicados, Docker puede tardar 1 o 2
// minutos en reiniciar. Por eso el pedido de reinicio queda corriendo en
// segundo plano y este script termina en cuanto Traccar se detuvo; luego
// la API espera (TRACCAR_RESTART_TIMEOUT) a que vuelva a responder.
const http = require('http');
const { spawn } = require('child_process');

const name = process.argv[2] || 'velozatech-traccar';
const SOCKET = '/var/run/docker.sock';

const docker = (method, path, timeoutMs = 10_000) =>
  new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCKET, path, method }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Docker no respondió')));
    req.end();
  });

const state = async () => {
  const r = await docker('GET', `/containers/${encodeURIComponent(name)}/json`, 5_000);
  if (r.status !== 200) throw new Error(`No existe el contenedor «${name}»`);
  return JSON.parse(r.body).State;
};

(async () => {
  // Proceso hijo: hace el reinicio y espera lo que haga falta.
  if (process.argv[3] === '--hijo') {
    await docker('POST', `/containers/${encodeURIComponent(name)}/restart?t=20`, 10 * 60_000).catch(() => {});
    return;
  }
  const before = await state();
  spawn(process.execPath, [__filename, name, '--hijo'], { detached: true, stdio: 'ignore' }).unref();
  // Espera a que Traccar se detenga o vuelva a arrancar (máx. 30 s). Si
  // Docker sigue trabajando, el reinicio continúa en segundo plano: Traccar
  // ya dejó de responder y la API espera a que vuelva.
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000));
    const now = await state().catch(() => null);
    if (now && (!now.Running || now.StartedAt !== before.StartedAt)) break;
  }
  process.exit(0);
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
