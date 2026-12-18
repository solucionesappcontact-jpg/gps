// ===================================================================
// XML DEL RNDC
// ===================================================================
// El web service del RNDC trabaja con textos XML sencillos (sin atributos
// importantes ni espacios de nombres). Se escribe un lector pequeño en vez de
// sumar una dependencia. Tolera lo que muestra la guía del Ministerio, como
// «</ fechacita>» o «<tiempopactado>65</tiempopactado >».
// ===================================================================

const escape = (value) =>
    String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

const unescape = (value) =>
    String(value ?? '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
        .replace(/&amp;/g, '&');

// Solo letras y números sin tildes: el RNDC usa ISO-8859-1 y muchos campos no aceptan otros.
const plain = (value) =>
    String(value ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^\x20-\x7e]/g, '');

// Convierte { a: 1, b: 'x' } en <a>1</a><b>x</b> (omite vacíos).
const fields = (object) =>
    Object.entries(object)
        .filter(([, value]) => value !== undefined && value !== null && String(value) !== '')
        .map(([name, value]) => `<${name}>${escape(plain(value))}</${name}>`)
        .join('');

// Mensaje completo que se envía dentro del SOAP.
function buildRequest({ username, password, tipo, procesoid, variables, documento }) {
    return (
        "<?xml version='1.0' encoding='ISO-8859-1' ?>" +
        `<root><acceso><username>${escape(plain(username))}</username><password>${escape(plain(password))}</password></acceso>` +
        `<solicitud><tipo>${tipo}</tipo><procesoid>${procesoid}</procesoid></solicitud>` +
        (variables ? `<variables>${fields(variables)}</variables>` : '') +
        (documento ? `<documento>${fields(documento)}</documento>` : '') +
        '</root>'
    );
}

// Árbol: { name, text, children: [] }
function parse(text) {
    const root = { name: '#root', text: '', children: [] };
    const stack = [root];
    const re = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<\s*(\/)?\s*([A-Za-z_][\w.-]*)[^>]*?(\/)?\s*>|([^<]+)/g;
    let match;
    while ((match = re.exec(String(text ?? '')))) {
        const [whole, closing, name, selfClosing, content] = match;
        if (content !== undefined) {
            stack[stack.length - 1].text += content;
        } else if (name) {
            const lower = name.toLowerCase();
            if (closing) {
                // Cierra hasta la etiqueta que coincide (tolera etiquetas mal cerradas).
                for (let i = stack.length - 1; i > 0; i -= 1) {
                    if (stack[i].name === lower) {
                        stack.length = i;
                        break;
                    }
                }
            } else {
                const node = { name: lower, text: '', children: [] };
                stack[stack.length - 1].children.push(node);
                if (!selfClosing && !/\/\s*>$/.test(whole)) stack.push(node);
            }
        }
    }
    return root;
}

const child = (node, name) => node?.children.find((item) => item.name === name);
const children = (node, name) => (node ? node.children.filter((item) => item.name === name) : []);
const text = (node, name) => {
    const found = name ? child(node, name) : node;
    return found ? unescape(found.text).trim() : '';
};

module.exports = { escape, unescape, plain, fields, buildRequest, parse, child, children, text };
