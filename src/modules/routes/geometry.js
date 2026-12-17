// Geometría simple para rutas (sin librerías).
// Traccar guarda las líneas como WKT con el orden "latitud longitud":
//   LINESTRING (-2.17 -79.92, -2.16 -79.91, ...)

function parseLineString(area) {
    const match = /^\s*LINESTRING\s*\(([^)]*)\)\s*$/i.exec(String(area || ''));
    if (!match) return null;
    const points = match[1]
        .split(',')
        .map((pair) => pair.trim().split(/\s+/).map(Number))
        .filter(([lat, lon]) => Number.isFinite(lat) && Number.isFinite(lon))
        .map(([lat, lon]) => ({ lat, lon }));
    return points.length >= 2 ? points : null;
}

const toRad = (d) => (d * Math.PI) / 180;

function distanceMeters(a, b) {
    const R = 6371000;
    const dLat = toRad(b.lat - a.lat);
    const dLon = toRad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Distancia (m) de un punto a la línea de la ruta. Proyección local plana:
// precisa para distancias cortas (corredores de decenas o cientos de metros).
function distanceToLine(point, line) {
    const kx = 111320 * Math.cos(toRad(point.lat));
    const ky = 110540;
    const px = point.lon * kx;
    const py = point.lat * ky;
    let best = Infinity;
    for (let i = 0; i < line.length - 1; i += 1) {
        const ax = line[i].lon * kx;
        const ay = line[i].lat * ky;
        const bx = line[i + 1].lon * kx;
        const by = line[i + 1].lat * ky;
        const dx = bx - ax;
        const dy = by - ay;
        const len = dx * dx + dy * dy;
        const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
        const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
        if (d < best) best = d;
    }
    return best;
}

function lineLength(line) {
    let total = 0;
    for (let i = 0; i < line.length - 1; i += 1) total += distanceMeters(line[i], line[i + 1]);
    return total;
}

module.exports = { parseLineString, distanceMeters, distanceToLine, lineLength };
