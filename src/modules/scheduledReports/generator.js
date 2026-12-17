const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');
const config = require('../../config/env');
const traccar = require('../../integrations/traccar');
const branding = require('../branding/service');
const { serverTimeZone } = require('../../utils/serverTime');

// ===================================================================
// GENERADOR DE REPORTES PROGRAMADOS (PDF y Excel en el servidor)
// ===================================================================
// Toma los datos de los reportes de Traccar con el usuario de servicio y
// arma el archivo con el diseño de la marca: banda con el color principal,
// logo, título, período, tarjetas de resumen y una tabla por vehículo.
// ===================================================================

const MAX_POSITIONS = 20000; // tope de posiciones por reporte (recurso del servidor)

const TYPES = {
    trips: { label: 'Viajes', description: 'Cada recorrido: inicio, fin, distancia, duración y velocidades.' },
    stops: { label: 'Paradas', description: 'Dónde y cuánto tiempo estuvo detenido cada vehículo.' },
    summary: { label: 'Resumen', description: 'Totales por vehículo: distancia, horas de motor, velocidad máxima y combustible.' },
    events: { label: 'Eventos', description: 'Las alertas y eventos ocurridos, por tipo.' },
    geofences: { label: 'Geocercas', description: 'Entradas y salidas de geocercas.' },
    route: { label: 'Posiciones', description: 'Punto por punto (hasta 20.000 posiciones).' },
    fuel: { label: 'Combustible', description: 'Distancia, combustible consumido y rendimiento por vehículo.' },
};

const EVENT_LABELS = {
    deviceOnline: 'En línea', deviceOffline: 'Desconectado', deviceUnknown: 'Estado desconocido', deviceMoving: 'En movimiento', deviceStopped: 'Detenido',
    deviceOverspeed: 'Exceso de velocidad', deviceFuelDrop: 'Caída de combustible', deviceFuelIncrease: 'Carga de combustible', commandResult: 'Resultado de comando',
    geofenceEnter: 'Entró a geocerca', geofenceExit: 'Salió de geocerca', alarm: 'Alarma', ignitionOn: 'Encendido', ignitionOff: 'Apagado', maintenance: 'Mantenimiento',
    textMessage: 'Mensaje', driverChanged: 'Cambio de conductor', media: 'Multimedia', queuedCommandSent: 'Comando en cola enviado', deviceInactive: 'Inactivo',
};
const ALARM_LABELS = {
    sos: 'SOS', powerCut: 'Batería desconectada', powerOff: 'Apagado', lowBattery: 'Batería baja', lowPower: 'Energía baja', vibration: 'Vibración', movement: 'Movimiento',
    overspeed: 'Exceso de velocidad', tampering: 'Manipulación', tow: 'Remolque', hardBraking: 'Frenada brusca', hardAcceleration: 'Aceleración brusca', hardCornering: 'Giro brusco',
    geofenceEnter: 'Entró a geocerca', geofenceExit: 'Salió de geocerca', gpsAntennaCut: 'Antena GPS cortada', accident: 'Accidente', door: 'Puerta', jamming: 'Interferencia',
    temperature: 'Temperatura', fault: 'Falla', powerRestored: 'Energía restaurada', idle: 'Ralentí', fatigueDriving: 'Fatiga', removing: 'Equipo retirado',
};

// ---------- Formato ----------
const tz = () => serverTimeZone();
const fmtDateTime = (value) => {
    if (!value) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('es-EC', { timeZone: tz(), day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
};
const fmtDate = (value) => new Date(value).toLocaleDateString('es-EC', { timeZone: tz(), day: '2-digit', month: 'short', year: 'numeric' });
const fmtKm = (meters) => `${(Number(meters || 0) / 1000).toFixed(1)} km`;
const fmtSpeed = (knots) => `${Math.round(Number(knots || 0) * 1.852)} km/h`;
const fmtDuration = (ms) => {
    const total = Math.max(0, Math.round(Number(ms || 0) / 60000));
    const h = Math.floor(total / 60);
    const m = total % 60;
    return h ? `${h} h ${m} min` : `${m} min`;
};
const fmtHours = (ms) => `${(Number(ms || 0) / 3600000).toFixed(1)} h`;
const fmtFuel = (liters) => `${Number(liters || 0).toFixed(1)} L`;
const coords = (lat, lon) => (lat || lon ? `${Number(lat).toFixed(5)}, ${Number(lon).toFixed(5)}` : '');
const place = (address, lat, lon) => address || coords(lat, lon);
const eventLabel = (event) => {
    if (event.type === 'alarm') return ALARM_LABELS[event.attributes?.alarm] || `Alarma: ${event.attributes?.alarm || ''}`;
    return EVENT_LABELS[event.type] || event.type;
};
const periodText = (from, to) => {
    const a = fmtDate(from);
    const b = fmtDate(new Date(new Date(to).getTime() - 1));
    return a === b ? a : `${a} al ${b}`;
};

// ---------- Datos de Traccar ----------
const query = (deviceIds, from, to, extra = '') =>
    `${deviceIds.map((id) => `deviceId=${id}`).join('&')}&from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}${extra}`;

async function fetchRows(type, devices, from, to) {
    const ids = devices.map((d) => d.id);
    if (!ids.length) return [];
    const list = async (endpoint, extra) => {
        const out = await traccar.asService(`/api/reports/${endpoint}?${query(ids, from, to, extra)}`);
        return Array.isArray(out) ? out : [];
    };
    switch (type) {
        case 'trips': return list('trips');
        case 'stops': return list('stops');
        case 'summary':
        case 'fuel': return list('summary', '&daily=false');
        case 'events': return list('events', '&type=allEvents');
        case 'geofences': return (await list('events', '&type=geofenceEnter&type=geofenceExit'));
        case 'route': {
            const rows = await list('route');
            return rows.length > MAX_POSITIONS ? rows.slice(0, MAX_POSITIONS) : rows;
        }
        default: return [];
    }
}

// Columnas de cada tipo: { key, label, width (proporción), get(row, ctx) }
const COLUMNS = {
    trips: [
        { key: 'start', label: 'Inicio', width: 1.1, get: (r) => fmtDateTime(r.startTime) },
        { key: 'end', label: 'Fin', width: 1.1, get: (r) => fmtDateTime(r.endTime) },
        { key: 'from', label: 'Desde', width: 2, get: (r) => place(r.startAddress, r.startLat, r.startLon) },
        { key: 'to', label: 'Hasta', width: 2, get: (r) => place(r.endAddress, r.endLat, r.endLon) },
        { key: 'distance', label: 'Distancia', width: 0.8, get: (r) => fmtKm(r.distance), align: 'right' },
        { key: 'duration', label: 'Duración', width: 0.8, get: (r) => fmtDuration(r.duration), align: 'right' },
        { key: 'avg', label: 'Vel. media', width: 0.7, get: (r) => fmtSpeed(r.averageSpeed), align: 'right' },
        { key: 'max', label: 'Vel. máx.', width: 0.7, get: (r) => fmtSpeed(r.maxSpeed), align: 'right' },
    ],
    stops: [
        { key: 'start', label: 'Inicio', width: 1.1, get: (r) => fmtDateTime(r.startTime) },
        { key: 'end', label: 'Fin', width: 1.1, get: (r) => fmtDateTime(r.endTime) },
        { key: 'place', label: 'Lugar', width: 3, get: (r) => place(r.address, r.latitude, r.longitude) },
        { key: 'duration', label: 'Detenido', width: 0.9, get: (r) => fmtDuration(r.duration), align: 'right' },
        { key: 'engine', label: 'Motor encendido', width: 0.9, get: (r) => fmtHours(r.engineHours), align: 'right' },
    ],
    summary: [
        { key: 'distance', label: 'Distancia', width: 1, get: (r) => fmtKm(r.distance), align: 'right' },
        { key: 'avg', label: 'Vel. media', width: 1, get: (r) => fmtSpeed(r.averageSpeed), align: 'right' },
        { key: 'max', label: 'Vel. máx.', width: 1, get: (r) => fmtSpeed(r.maxSpeed), align: 'right' },
        { key: 'engine', label: 'Horas de motor', width: 1, get: (r) => fmtHours(r.engineHours), align: 'right' },
        { key: 'fuel', label: 'Combustible', width: 1, get: (r) => fmtFuel(r.spentFuel), align: 'right' },
        { key: 'odo', label: 'Odómetro inicial → final', width: 1.6, get: (r) => `${fmtKm(r.startOdometer)} → ${fmtKm(r.endOdometer)}` },
    ],
    fuel: [
        { key: 'distance', label: 'Distancia', width: 1, get: (r) => fmtKm(r.distance), align: 'right' },
        { key: 'fuel', label: 'Combustible consumido', width: 1.2, get: (r) => fmtFuel(r.spentFuel), align: 'right' },
        { key: 'perf', label: 'Rendimiento', width: 1, get: (r) => (r.spentFuel > 0 ? `${(Number(r.distance || 0) / 1000 / Number(r.spentFuel)).toFixed(1)} km/L` : '—'), align: 'right' },
        { key: 'per100', label: 'Consumo', width: 1, get: (r) => (r.distance > 0 ? `${((Number(r.spentFuel || 0) * 100000) / Number(r.distance)).toFixed(1)} L/100 km` : '—'), align: 'right' },
        { key: 'engine', label: 'Horas de motor', width: 1, get: (r) => fmtHours(r.engineHours), align: 'right' },
    ],
    events: [
        { key: 'time', label: 'Fecha y hora', width: 1.1, get: (r) => fmtDateTime(r.eventTime) },
        { key: 'type', label: 'Evento', width: 1.6, get: (r) => eventLabel(r) },
        { key: 'geofence', label: 'Geocerca', width: 1.4, get: (r, ctx) => (r.geofenceId ? ctx.geofences.get(r.geofenceId) || `#${r.geofenceId}` : '') },
        { key: 'detail', label: 'Detalle', width: 2, get: (r) => [r.attributes?.alarm ? `Alarma: ${ALARM_LABELS[r.attributes.alarm] || r.attributes.alarm}` : '', r.attributes?.speed ? `${Math.round(r.attributes.speed * 1.852)} km/h` : '', r.attributes?.result || ''].filter(Boolean).join(' · ') },
    ],
    geofences: [
        { key: 'time', label: 'Fecha y hora', width: 1.1, get: (r) => fmtDateTime(r.eventTime) },
        { key: 'type', label: 'Movimiento', width: 1.2, get: (r) => (r.type === 'geofenceEnter' ? 'Entró' : 'Salió') },
        { key: 'geofence', label: 'Geocerca', width: 2.5, get: (r, ctx) => ctx.geofences.get(r.geofenceId) || `#${r.geofenceId}` },
    ],
    route: [
        { key: 'time', label: 'Fecha y hora', width: 1.1, get: (r) => fmtDateTime(r.fixTime) },
        { key: 'coords', label: 'Coordenadas', width: 1.4, get: (r) => coords(r.latitude, r.longitude) },
        { key: 'address', label: 'Dirección', width: 2.4, get: (r) => r.address || '' },
        { key: 'speed', label: 'Velocidad', width: 0.8, get: (r) => fmtSpeed(r.speed), align: 'right' },
        { key: 'ignition', label: 'Motor', width: 0.7, get: (r) => (r.attributes?.ignition === undefined ? '' : r.attributes.ignition ? 'Encendido' : 'Apagado') },
        { key: 'odo', label: 'Odómetro', width: 0.9, get: (r) => (r.attributes?.totalDistance ? fmtKm(r.attributes.totalDistance) : ''), align: 'right' },
    ],
};

// Tarjetas de resumen de arriba
function kpis(type, rows, devices) {
    const sum = (key) => rows.reduce((acc, r) => acc + Number(r[key] || 0), 0);
    const max = (key) => rows.reduce((acc, r) => Math.max(acc, Number(r[key] || 0)), 0);
    switch (type) {
        case 'trips': return [
            ['Recorridos', String(rows.length)], ['Distancia total', fmtKm(sum('distance'))], ['Tiempo en movimiento', fmtDuration(sum('duration'))],
            ['Velocidad máxima', fmtSpeed(max('maxSpeed'))], ['Vehículos', String(devices.length)],
        ];
        case 'stops': return [
            ['Paradas', String(rows.length)], ['Tiempo detenido', fmtDuration(sum('duration'))], ['Parada más larga', fmtDuration(max('duration'))],
            ['Motor encendido detenido', fmtHours(sum('engineHours'))], ['Vehículos', String(devices.length)],
        ];
        case 'summary': return [
            ['Vehículos', String(devices.length)], ['Distancia total', fmtKm(sum('distance'))], ['Velocidad máxima', fmtSpeed(max('maxSpeed'))],
            ['Horas de motor', fmtHours(sum('engineHours'))], ['Combustible', fmtFuel(sum('spentFuel'))],
        ];
        case 'fuel': {
            const distance = sum('distance');
            const fuel = sum('spentFuel');
            return [
                ['Vehículos', String(devices.length)], ['Distancia total', fmtKm(distance)], ['Combustible consumido', fmtFuel(fuel)],
                ['Rendimiento promedio', fuel > 0 ? `${(distance / 1000 / fuel).toFixed(1)} km/L` : '—'],
            ];
        }
        case 'events':
        case 'geofences': {
            const counts = new Map();
            rows.forEach((r) => { const k = type === 'geofences' ? (r.type === 'geofenceEnter' ? 'Entradas' : 'Salidas') : eventLabel(r); counts.set(k, (counts.get(k) || 0) + 1); });
            const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
            return [['Total', String(rows.length)], ['Vehículos', String(devices.length)], ...top.map(([k, n]) => [k, String(n)])];
        }
        case 'route': return [
            ['Posiciones', String(rows.length) + (rows.length >= MAX_POSITIONS ? ' (tope)' : '')], ['Velocidad máxima', fmtSpeed(max('speed'))], ['Vehículos', String(devices.length)],
        ];
        default: return [];
    }
}

// ---------- Marca ----------
function brandFor(managerId) {
    const b = branding.effective(managerId || null) || {};
    const color = /^#[0-9a-f]{6}$/i.test(String(b.colors?.primary || '')) ? b.colors.primary : '#2563eb';
    const logoRel = b.logos?.login?.light || b.logos?.sidebarExpanded?.light || b.logos?.sidebarCollapsed?.light || null;
    let logoFile = null;
    if (logoRel && /\.(png|jpe?g)$/i.test(logoRel) && String(logoRel).startsWith('uploads/')) {
        const candidate = path.join(config.uploadsDir, String(logoRel).replace(/^uploads\//, ''));
        if (fs.existsSync(candidate)) logoFile = candidate;
    }
    return { name: b.appName || config.companyName, color, logoFile, website: b.contact?.website || '' };
}

const hexToRgb = (hex) => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

// ---------- PDF ----------
function buildPdf({ file, brand, title, subtitle, type, from, to, devices, rows, ctx, generatedAt }) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, bufferPages: true, info: { Title: title, Author: brand.name } });
        const stream = fs.createWriteStream(file);
        doc.pipe(stream);
        const W = doc.page.width;
        const M = 28;
        const inner = W - M * 2;
        const columns = COLUMNS[type];
        const typeLabel = TYPES[type].label;

        // Banda de la marca
        doc.rect(0, 0, W, 64).fill(brand.color);
        let textX = M;
        if (brand.logoFile) {
            try {
                doc.image(brand.logoFile, M, 10, { fit: [120, 44], align: 'left', valign: 'center' });
                textX = M + 132;
            } catch {
                textX = M;
            }
        }
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(16).text(brand.name, textX, 16, { width: inner - 260 });
        doc.font('Helvetica').fontSize(10).text(`${subtitle || 'Reporte programado'} · ${typeLabel}`, textX, 38, { width: inner - 260 });
        doc.font('Helvetica').fontSize(9).text(`Generado el ${fmtDateTime(generatedAt)}`, W - M - 240, 20, { width: 240, align: 'right' });
        doc.text(`Período: ${periodText(from, to)}`, W - M - 240, 36, { width: 240, align: 'right' });

        // Título y tarjetas
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(15).text(title, M, 80, { width: inner });
        doc.fillColor('#64748b').font('Helvetica').fontSize(9.5).text(`${devices.length} vehículo${devices.length === 1 ? '' : 's'}: ${devices.map((d) => d.name).join(', ')}`, M, 100, { width: inner });
        let y = doc.y + 10;
        const cards = kpis(type, rows, devices);
        if (cards.length) {
            const gap = 8;
            const cw = (inner - gap * (cards.length - 1)) / cards.length;
            cards.forEach(([label, value], i) => {
                const x = M + i * (cw + gap);
                doc.roundedRect(x, y, cw, 44, 8).fillAndStroke('#f8fafc', '#e2e8f0');
                doc.fillColor('#64748b').font('Helvetica').fontSize(7.5).text(label.toUpperCase(), x + 10, y + 8, { width: cw - 20 });
                doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(13).text(value, x + 10, y + 20, { width: cw - 20 });
            });
            y += 56;
        }

        // Tabla por vehículo
        const totalWidth = columns.reduce((acc, c) => acc + c.width, 0);
        const colWidths = columns.map((c) => (inner * c.width) / totalWidth);
        const rowHeightFor = (cells, size) => {
            doc.fontSize(size);
            let h = 0;
            cells.forEach((text, i) => { h = Math.max(h, doc.heightOfString(String(text || ' '), { width: colWidths[i] - 8 })); });
            return Math.max(16, h + 6);
        };
        const header = () => {
            doc.rect(M, y, inner, 18).fill(brand.color);
            let x = M;
            columns.forEach((c, i) => {
                doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.5).text(c.label.toUpperCase(), x + 4, y + 5, { width: colWidths[i] - 8, align: c.align || 'left' });
                x += colWidths[i];
            });
            y += 18;
        };
        const ensure = (h) => {
            if (y + h > doc.page.height - 40) {
                doc.addPage();
                y = M;
                header();
            }
        };
        const groups = new Map();
        rows.forEach((r) => { const id = r.deviceId; if (!groups.has(id)) groups.set(id, []); groups.get(id).push(r); });
        const ordered = devices.filter((d) => groups.has(d.id)).map((d) => [d, groups.get(d.id)]);
        if (!ordered.length) {
            doc.fillColor('#64748b').font('Helvetica').fontSize(11).text('Sin datos en este período.', M, y + 10);
        }
        ordered.forEach(([device, list]) => {
            ensure(44);
            doc.fillColor(brand.color).font('Helvetica-Bold').fontSize(11).text(device.name, M, y + 6, { width: inner });
            doc.fillColor('#64748b').font('Helvetica').fontSize(8).text(`${list.length} registro${list.length === 1 ? '' : 's'}${device.uniqueId ? ` · ${device.uniqueId}` : ''}`, M, y + 20, { width: inner });
            y += 34;
            header();
            list.forEach((row, n) => {
                const cells = columns.map((c) => c.get(row, ctx));
                const h = rowHeightFor(cells, 7.5);
                ensure(h);
                if (n % 2) doc.rect(M, y, inner, h).fill('#f8fafc');
                let x = M;
                cells.forEach((text, i) => {
                    doc.fillColor('#0f172a').font('Helvetica').fontSize(7.5).text(String(text || ''), x + 4, y + 3, { width: colWidths[i] - 8, align: columns[i].align || 'left' });
                    x += colWidths[i];
                });
                doc.moveTo(M, y + h).lineTo(M + inner, y + h).lineWidth(0.3).stroke('#e2e8f0');
                y += h;
            });
            y += 8;
        });

        // Pie con número de página
        const range = doc.bufferedPageRange();
        for (let i = range.start; i < range.start + range.count; i += 1) {
            doc.switchToPage(i);
            doc.fillColor('#94a3b8').font('Helvetica').fontSize(7.5)
                .text(`${brand.name}${brand.website ? ` · ${brand.website}` : ''}`, M, doc.page.height - 24, { width: inner / 2, lineBreak: false })
                .text(`Página ${i + 1} de ${range.count}`, M + inner / 2, doc.page.height - 24, { width: inner / 2, align: 'right', lineBreak: false });
        }
        doc.end();
        stream.on('finish', resolve);
        stream.on('error', reject);
    });
}

// ---------- Excel ----------
async function buildExcel({ file, brand, title, type, from, to, devices, rows, ctx, generatedAt }) {
    const wb = new ExcelJS.Workbook();
    wb.creator = brand.name;
    const ws = wb.addWorksheet(TYPES[type].label.slice(0, 31));
    const columns = COLUMNS[type];
    const [r, g, b] = hexToRgb(brand.color);
    const argb = `FF${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
    const headers = ['Vehículo', ...columns.map((c) => c.label)];

    ws.addRow([brand.name]).font = { bold: true, size: 16, color: { argb } };
    ws.addRow([title]).font = { bold: true, size: 12 };
    ws.addRow([`Período: ${periodText(from, to)} · Generado el ${fmtDateTime(generatedAt)}`]).font = { color: { argb: 'FF64748B' } };
    ws.addRow([`Vehículos: ${devices.map((d) => d.name).join(', ')}`]).font = { color: { argb: 'FF64748B' } };
    ws.addRow([]);
    kpis(type, rows, devices).forEach(([label, value]) => {
        const row = ws.addRow([label, value]);
        row.getCell(1).font = { bold: true };
    });
    ws.addRow([]);
    const head = ws.addRow(headers);
    head.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
        cell.alignment = { vertical: 'middle' };
    });
    const names = new Map(devices.map((d) => [d.id, d.name]));
    rows.forEach((row) => ws.addRow([names.get(row.deviceId) || `#${row.deviceId}`, ...columns.map((c) => c.get(row, ctx))]));
    ws.columns.forEach((col, i) => {
        let width = 12;
        col.eachCell({ includeEmpty: false }, (cell) => { width = Math.max(width, Math.min(60, String(cell.value ?? '').length + 2)); });
        col.width = i === 0 ? Math.min(width, 32) : width;
    });
    ws.views = [{ state: 'frozen', ySplit: head.number }];
    await wb.xlsx.writeFile(file);
}

// Genera el archivo y devuelve { file, rows, size }. «rows» opcional: datos ya
// consultados con fetchRows (el Asistente los revisa antes para no armar un
// archivo vacío). «subtitle» va en la banda del PDF.
async function generate({ type, format, title, subtitle, from, to, devices, managerId, dir, baseName, rows: given }) {
    const rows = given || (await fetchRows(type, devices, from, to));
    const geofences = new Map();
    if (type === 'events' || type === 'geofences') {
        const ids = [...new Set(rows.map((r) => r.geofenceId).filter(Boolean))];
        if (ids.length) {
            const list = await traccar.asService('/api/geofences?all=true').catch(() => []);
            (Array.isArray(list) ? list : []).forEach((gf) => geofences.set(gf.id, gf.name));
        }
    }
    const brand = brandFor(managerId);
    fs.mkdirSync(dir, { recursive: true });
    const ext = format === 'excel' ? 'xlsx' : 'pdf';
    const file = path.join(dir, `${baseName}.${ext}`);
    const args = { file, brand, title, subtitle, type, from, to, devices, rows, ctx: { geofences }, generatedAt: new Date() };
    if (format === 'excel') await buildExcel(args);
    else await buildPdf(args);
    return { file, rows: rows.length, size: fs.statSync(file).size, ext };
}

module.exports = { generate, fetchRows, TYPES, periodText, fmtDateTime, MAX_POSITIONS };
