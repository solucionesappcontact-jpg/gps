// Servidores falsos para las pruebas: Traccar (puerto 18082) y Telegram (18090).
const http = require('http');
const state = {
  users: {
    1: { id: 1, name: 'Admin', administrator: true, attributes: {} },
    5: { id: 5, name: 'Juan', administrator: false, readonly: false, limitCommands: false,
         attributes: { telegramEmergencyIds: '111, 222,abc', telegramChatId: '555' } },
    6: { id: 6, name: 'Ana', administrator: false, attributes: { telegramChatId: '666' } },
    7: { id: 7, name: 'Transportes Ñandú', email: 'gerente@tn.com', administrator: false, userLimit: 5, attributes: {} },
    8: { id: 8, name: 'Chofer de Ñandú', administrator: false, userLimit: 0, attributes: {} },
  },
  managed: { 7: [8] },
  serverAttributes: {},
  reportCalls: [],
  reports: {
    trips: [{ deviceId: 10, deviceName: 'Cam', startTime: '2026-10-09T13:00:00Z', endTime: '2026-10-09T14:10:00Z', startLat: -2.19, startLon: -79.88, endLat: -2.2, endLon: -79.9, startAddress: 'Av. 9 de Octubre, Guayaquil', endAddress: null, distance: 12345, duration: 4200000, averageSpeed: 15, maxSpeed: 40 }],
    stops: [{ deviceId: 10, deviceName: 'Cam', startTime: '2026-10-09T14:10:00Z', endTime: '2026-10-09T16:00:00Z', duration: 6600000, address: 'Samborondón', latitude: -2.2, longitude: -79.9, engineHours: 600000 }],
    summary: [{ deviceId: 10, deviceName: 'Cam', distance: 12345, averageSpeed: 15, maxSpeed: 40, engineHours: 3600000, spentFuel: 2.5, startOdometer: 1000000, endOdometer: 1012345 }],
    events: [{ deviceId: 10, type: 'alarm', eventTime: '2026-10-09T13:30:00Z', attributes: { alarm: 'sos' } }, { deviceId: 10, type: 'geofenceEnter', eventTime: '2026-10-09T13:40:00Z', geofenceId: 1, attributes: {} }],
    route: [{ deviceId: 10, fixTime: '2026-10-09T13:00:00Z', latitude: -2.19, longitude: -79.88, speed: 10, attributes: { ignition: true, totalDistance: 1000000 } }],
  },
  sessions: { 'JSESSIONID=juan': 5, 'JSESSIONID=admin': 1, 'JSESSIONID=gerente': 7, 'JSESSIONID=cliente8': 8 },
  devices: {
    10: { id: 10, name: 'Hilux <ABC-123>', uniqueId: '8600', attributes: { parkSafe: false } },
    20: { id: 20, name: 'Ajeno', uniqueId: '9900', attributes: {} },
  },
  access: { 5: [10], 6: [10], 1: [10, 20] },
  commands: [], shares: [], puts: [], telegram: [], telegramPaths: [], sessionCalls: 0,
  computed: [], permissions: [], notifTests: [],
  geofences: {
    30: { id: 30, name: 'Ruta Centro', area: 'LINESTRING (-2.17 -79.92, -2.16 -79.91, -2.15 -79.90)', attributes: { route: true } },
    31: { id: 31, name: 'Ruta ajena', area: 'LINESTRING (-2.0 -79.0, -2.1 -79.1)', attributes: { route: true } },
    32: { id: 32, name: 'Zona', area: 'POLYGON ((-2 -79, -2.1 -79, -2.1 -79.1, -2 -79))', attributes: {} },
  },
  geoAccess: { 5: [30, 32], 1: [30, 31, 32] },
  // Atributos de la última posición de cada vehículo (odómetro, horas…).
  positionAttributes: {},
  // Alertas de Traccar (notificaciones) de cada usuario y a qué vehículos están ligadas.
  notifications: [
    { id: 70, userId: 5, type: 'deviceOverspeed', always: true, attributes: {}, devices: [] },
    { id: 71, userId: 5, type: 'alarm', always: false, attributes: { alarms: 'sos' }, devices: [10] },
  ],
};
const send = (res, code, body, type='application/json') => { res.writeHead(code, {'Content-Type': type}); res.end(type==='application/json'?JSON.stringify(body):body); };
const whoami = (req) => {
  const auth = req.headers.authorization || '';
  if (auth === 'Bearer svc') return 1;
  const c = (req.headers.cookie || '').split(';').map(s=>s.trim()).find(s=>state.sessions[s]);
  return c ? state.sessions[c] : null;
};
http.createServer((req, res) => {
  let body=''; req.on('data', c=>body+=c); req.on('end', () => {
    const u = new URL(req.url, 'http://x'); const p=u.pathname; const uid=whoami(req);
    if (p === '/api/server') return send(res, 200, { id: 1, attributes: state.serverAttributes || {} });
    if (p.startsWith('/api/reports/')) {
      const ids = u.searchParams.getAll('deviceId').map(Number);
      const kind = p.split('/')[3];
      const rows = (state.reports[kind] || []).filter((r) => ids.includes(r.deviceId));
      state.reportCalls.push({ kind, ids, from: u.searchParams.get('from'), to: u.searchParams.get('to') });
      return send(res, 200, rows);
    }
    if (p === '/api/session') { state.sessionCalls++; return uid ? send(res, 200, state.users[uid]) : send(res, 404, 'no', 'text/plain'); }
    if (!uid) return send(res, 401, 'unauthorized', 'text/plain');
    if (p === '/api/geofences' && req.method === 'GET') {
      const who = u.searchParams.get('userId') ? Number(u.searchParams.get('userId')) : uid;
      return send(res, 200, (state.geoAccess[who] || []).map((id) => state.geofences[id]));
    }
    if (p === '/api/devices' && req.method==='GET' && u.searchParams.get('uniqueId')) {
      const wanted = u.searchParams.get('uniqueId');
      return send(res, 200, (state.access[uid] || []).map((id) => state.devices[id]).filter((d) => d.uniqueId === wanted));
    }
    if (p === '/api/devices' && req.method==='GET' && !u.searchParams.get('id')) {
      const who = u.searchParams.get('userId') ? Number(u.searchParams.get('userId')) : uid;
      return send(res, 200, (state.access[who] || []).map((id) => state.devices[id]));
    }
    if (p === '/api/devices' && req.method==='GET') {
      const id = Number(u.searchParams.get('id'));
      if (!(state.access[uid] || []).includes(id)) return send(res, 400, 'SecurityException', 'text/plain');
      return send(res, 200, [state.devices[id]]);
    }
    let m;
    if ((m = p.match(/^\/api\/devices\/(\d+)$/)) && req.method==='PUT') {
      const d = JSON.parse(body); state.devices[m[1]] = d; state.puts.push(d); return send(res, 200, d);
    }
    if ((m = p.match(/^\/api\/users\/(\d+)$/))) return send(res, 200, state.users[m[1]]);
    if (p === '/api/users' && u.searchParams.get('userId')) { const mid = Number(u.searchParams.get('userId')); return send(res, 200, [state.users[mid], ...(state.managed[mid] || []).map((id) => state.users[id])].filter(Boolean)); }
    if (p === '/api/users' && !u.searchParams.get('deviceId') && req.headers.authorization === 'Bearer svc') return send(res, 200, Object.values(state.users));
    if (p === '/api/users') { const did=Number(u.searchParams.get('deviceId')); return send(res, 200, Object.values(state.users).filter(x=>!x.administrator && state.access[x.id]?.includes(did))); }
    if (p === '/api/attributes/computed/test' && req.method === 'POST') return send(res, 200, 'powerCut', 'text/plain');
    if (p === '/api/attributes/computed' && req.method === 'GET') return send(res, 200, state.computed);
    if (p === '/api/attributes/computed' && req.method === 'POST') { const a = { ...JSON.parse(body), id: 900 + state.computed.length }; state.computed.push(a); return send(res, 200, a); }
    if ((m = p.match(/^\/api\/attributes\/computed\/(\d+)$/)) && req.method === 'PUT') { const a = JSON.parse(body); state.computed = state.computed.map((x) => (x.id === a.id ? a : x)); return send(res, 200, a); }
    if (p === '/api/permissions' && JSON.parse(body || '{}').notificationId) {
      const perm = JSON.parse(body); const n = state.notifications.find((x) => x.id === perm.notificationId);
      if (n && req.method === 'POST') n.userId = perm.userId;
      if (n && req.method === 'DELETE' && n.userId === perm.userId) n.userId = null;
      state.notificationPermissions = [...(state.notificationPermissions || []), { method: req.method, ...perm }];
      res.writeHead(204); return res.end();
    }
    if (p === '/api/notifications' && req.method === 'POST') {
      const n = { ...JSON.parse(body), id: 500 + state.notifications.length, userId: uid, devices: [] };
      state.notifications.push(n);
      const { userId, devices, ...out } = n; return send(res, 200, out);
    }
    if ((m = p.match(/^\/api\/notifications\/(\d+)$/)) && req.method === 'DELETE') {
      state.notifications = state.notifications.filter((x) => x.id !== Number(m[1])); res.writeHead(204); return res.end();
    }
    if (p === '/api/permissions') { const perm = JSON.parse(body); if (req.method === 'POST') { if (state.permissions.some((x) => x.deviceId === perm.deviceId && x.attributeId === perm.attributeId)) return send(res, 400, 'Duplicate entry', 'text/plain'); state.permissions.push(perm); } else { state.permissions = state.permissions.filter((x) => !(x.deviceId === perm.deviceId && x.attributeId === perm.attributeId)); } res.writeHead(204); return res.end(); }
    if ((m = p.match(/^\/api\/notifications\/test\/(\w+)$/)) && req.method === 'POST') { state.notifTests.push({ uid, type: m[1] }); res.writeHead(204); return res.end(); }
    if (p === '/api/positions' && !u.searchParams.get('deviceId')) return send(res, 200, [{ id: 100, deviceId: 20, protocol: 'gt06', attributes: { ignition: true, alarm: 'powerCut' } }]);
    if (p === '/api/positions') return send(res, 200, [{ id: 99, deviceId: Number(u.searchParams.get('deviceId')), latitude: -2.17, longitude: -79.92, fixTime: '2026-10-04T20:00:00Z', attributes: { ...(state.positionAttributes[Number(u.searchParams.get('deviceId'))] || {}) } }]);
    if (p === '/api/notifications' && req.method === 'GET') {
      const byUser = u.searchParams.get('userId'); const byDevice = u.searchParams.get('deviceId');
      let list = state.notifications;
      if (byDevice) list = list.filter((n) => n.devices.includes(Number(byDevice)));
      else list = list.filter((n) => n.userId === (byUser ? Number(byUser) : uid));
      return send(res, 200, list.map(({ userId, devices, ...n }) => n));
    }
    if (p === '/api/server/geocode') return send(res, 200, 'Av. 9 de Octubre, Guayaquil', 'text/plain');
    if (p === '/api/commands/send') { state.commands.push(JSON.parse(body)); return send(res, 200, {}); }
    if (p === '/api/share/device' && req.method === 'POST') { state.shares.push(Object.fromEntries(new URLSearchParams(body))); return send(res, 200, 'tok123', 'text/plain'); }
    send(res, 404, 'nf', 'text/plain');
  });
}).listen(18082);
http.createServer((req, res) => {
  let body=''; req.on('data', c=>body+=c); req.on('end', () => {
    const b = JSON.parse(body);
    if (b.chat_id === '222') { res.writeHead(400, {'Content-Type':'application/json'}); return res.end(JSON.stringify({ ok:false, description: 'Bad Request: chat not found' })); }
    state.telegram.push(b); state.telegramPaths.push(req.url); res.writeHead(200, {'Content-Type':'application/json'}); res.end(JSON.stringify({ ok: true, result: { message_id: state.telegram.length } }));
  });
}).listen(18090);
// Google falso (OAuth + Drive) en el 18093.
state.google = { tokenCalls: [], revoked: [], files: {}, sessions: {}, next: 1 };
http.createServer((req, res) => {
  const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
    const g = state.google; const raw = Buffer.concat(chunks); const u = new URL(req.url, 'http://x'); const p = u.pathname;
    const bearer = (req.headers.authorization || '').replace('Bearer ', '');
    if (p === '/token') {
      const f = new URLSearchParams(raw.toString()); g.tokenCalls.push(Object.fromEntries(f));
      if (f.get('grant_type') === 'authorization_code') {
        if (f.get('code') !== 'good-code') return send(res, 400, { error: 'invalid_grant', error_description: 'Bad code' });
        return send(res, 200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive.file' });
      }
      if (f.get('grant_type') === 'refresh_token' && f.get('refresh_token') === 'rt-1') return send(res, 200, { access_token: 'at-2', expires_in: 3600 });
      return send(res, 400, { error: 'invalid_grant' });
    }
    if (p === '/revoke') { g.revoked.push(new URLSearchParams(raw.toString()).get('token')); return send(res, 200, {}); }
    let m;
    // La dirección de la sesión de subida no lleva token (como en Google).
    if ((m = p.match(/^\/upload\/session\/(\w+)$/)) && req.method === 'PUT') {
      const s = g.sessions[m[1]]; if (!s || raw.length !== s.length) return send(res, 400, { error: { message: 'length mismatch' } });
      const id = `f${g.next++}`; g.files[id] = { id, ...s.meta, size: raw.length, gzipMagic: raw[0] === 0x1f && raw[1] === 0x8b, createdTime: new Date(Date.now() + g.next).toISOString() };
      return send(res, 200, { id });
    }
    if (!bearer.startsWith('at-')) return send(res, 401, { error: { message: 'Invalid Credentials' } });
    if (p === '/drive/v3/about') return send(res, 200, { user: { emailAddress: 'dueno@gmail.com', displayName: 'Dueño' } });
    if (p === '/drive/v3/files' && req.method === 'POST') { const b = JSON.parse(raw.toString()); const id = `f${g.next++}`; g.files[id] = { id, ...b, createdTime: new Date(Date.now() + g.next).toISOString() }; return send(res, 200, { id }); }
    if (p === '/drive/v3/files' && req.method === 'GET') {
      const parent = /'([^']+)' in parents/.exec(u.searchParams.get('q'))[1];
      const list = Object.values(g.files).filter(f => (f.parents || []).includes(parent)).sort((a, b) => b.createdTime.localeCompare(a.createdTime));
      return send(res, 200, { files: list.map(({ id, name, size, createdTime }) => ({ id, name, size: String(size || 0), createdTime })) });
    }
    if ((m = p.match(/^\/drive\/v3\/files\/([^/]+)$/))) {
      if (req.method === 'DELETE') { delete g.files[m[1]]; res.writeHead(204); return res.end(); }
      return g.files[m[1]] ? send(res, 200, { id: m[1], trashed: false }) : send(res, 404, { error: { message: 'File not found' } });
    }
    if (p === '/upload/drive/v3/files' && u.searchParams.get('uploadType') === 'resumable') {
      const sid = `s${g.next++}`; g.sessions[sid] = { meta: JSON.parse(raw.toString()), length: Number(req.headers['x-upload-content-length']) };
      res.writeHead(200, { Location: `http://127.0.0.1:18093/upload/session/${sid}` }); return res.end();
    }
    send(res, 404, { error: { message: 'nf' } });
  });
}).listen(18093);
module.exports = state;
