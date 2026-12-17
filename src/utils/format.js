const config = require('../config/env');
const { serverTimeZone } = require('./serverTime');

const escapeHtml = (value) =>
    String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

const formatDateTime = (value) => {
    const date = value ? new Date(value) : new Date();
    const valid = Number.isNaN(date.getTime()) ? new Date() : date;
    return valid.toLocaleString(config.locale, {
        dateStyle: 'short',
        timeStyle: 'short',
        timeZone: serverTimeZone(),
    });
};

const hasCoordinates = (position) =>
    Number.isFinite(Number(position?.latitude)) &&
    Number.isFinite(Number(position?.longitude)) &&
    position?.latitude !== null &&
    position?.longitude !== null;

const mapsUrl = (position) =>
    hasCoordinates(position)
        ? `https://www.google.com/maps/search/?api=1&query=${position.latitude},${position.longitude}`
        : null;

// "123, -45,  abc" -> ['123', '-45'] (IDs de chat de Telegram válidos, sin repetir)
const parseChatIds = (...values) => {
    const ids = values
        .flatMap((value) => (Array.isArray(value) ? value : String(value ?? '').split(',')))
        .map((id) => String(id).trim())
        .filter((id) => /^-?\d+$/.test(id));
    return [...new Set(ids)];
};

module.exports = {
    escapeHtml,
    formatDateTime,
    hasCoordinates,
    mapsUrl,
    parseChatIds,
};
