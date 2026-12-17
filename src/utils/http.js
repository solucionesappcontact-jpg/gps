// Error con código HTTP. Lánzalo desde cualquier servicio y el manejador
// de errores de app.js responde con ese código y mensaje.
class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const toId = (value, name = 'id') => {
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0) {
        throw new HttpError(400, `${name} inválido`);
    }
    return id;
};

module.exports = { HttpError, toId };
