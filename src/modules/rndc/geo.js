// Distancia en metros entre dos coordenadas (fórmula de haversine).
const R = 6371008.8;
const rad = (degrees) => (degrees * Math.PI) / 180;

function distance(lat1, lon1, lat2, lon2) {
    const dLat = rad(lat2 - lat1);
    const dLon = rad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

module.exports = { distance };
