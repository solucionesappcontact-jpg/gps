const service = require('./service');
const { toId } = require('../../utils/http');

// Express 5 captura los errores (también los de funciones async) y los envía
// al manejador de errores de app.js, por eso aquí no hace falta try/catch.

function list(req, res) {
    res.json(service.listForUser(req.user.id));
}

function markAsRead(req, res) {
    res.json(service.markAsRead(toId(req.params.id), req.user.id));
}

function create(req, res) {
    res.status(201).json(service.createAnnouncement(req.body, req.user));
}

module.exports = { list, markAsRead, create };
