function notFound(req, res) {
    res.status(404).json({ error: `Ruta no encontrada: ${req.method} ${req.path}` });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(error, req, res, next) {
    const status = Number(error.status) || 500;
    if (status >= 500) {
        console.error(`[API] ${req.method} ${req.originalUrl}:`, error);
    }
    let message = error.message;
    if (status >= 500 && !error.status) {
        // A un administrador se le dice la causa (para poder arreglarla);
        // al resto, solo que hubo un error.
        message = req.user?.administrator
            ? `Error interno del servidor: ${String(error.message || error).slice(0, 300)}`
            : 'Error interno del servidor';
    }
    res.status(status).json({ error: message });
}

module.exports = { notFound, errorHandler };
