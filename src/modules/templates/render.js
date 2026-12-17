const { escapeHtml } = require('../../utils/format');

// ===================================================================
// MOTOR DE PLANTILLAS (pequeño y seguro, estilo "mustache")
// ===================================================================
//   {{variable}}             → se reemplaza por su valor
//   {{#variable}}…{{/variable}} → el bloque solo aparece si la variable tiene valor
//   {{^variable}}…{{/variable}} → el bloque solo aparece si NO tiene valor
// Formato del texto:
//   Correos:  **negrita**, línea en blanco = párrafo nuevo
//   Telegram: *negrita* (en WhatsApp se ve igual)
// Los valores SIEMPRE se escapan (HTML) en correos y Telegram: un nombre de
// vehículo con "<b>" nunca rompe el mensaje ni inyecta nada.
// Internamente cada variable se cambia por una "marca" (caracteres de uso
// privado de Unicode) y al final se pone su valor. Así el formato (negritas,
// párrafos) se aplica al texto de la plantilla y nunca a los datos.
// ===================================================================

const OPEN = '';
const CLOSE = '';
const EXPR_OPEN = '';
const EXPR_CLOSE = '';
const PRIVATE = /[-]/g;
const TAG = /\{\{\s*([#^/]?)\s*([A-Za-z][\w]*)\s*\}\}/g;
const SLOT = /(\d+)/g;

const has = (value) => value !== undefined && value !== null && value !== false && String(value).trim() !== '';

// Recorre la plantilla. Modo normal: resuelve los bloques {{#x}} con los
// valores. Modo velocity: deja los bloques como marcas (#if de Velocity).
function expand(template, vars = {}, { velocity = false } = {}) {
    const source = String(template ?? '').replace(PRIVATE, '');
    const slots = [];
    const slot = (item) => {
        slots.push(item);
        return `${OPEN}${slots.length - 1}${CLOSE}`;
    };
    let out = '';
    let last = 0;
    const stack = []; // { name, skipping }
    const skipping = () => stack.some((s) => s.skip);
    for (const match of source.matchAll(TAG)) {
        const [whole, sigil, name] = match;
        if (!skipping()) out += source.slice(last, match.index);
        last = match.index + whole.length;
        if (sigil === '#' || sigil === '^') {
            const inverted = sigil === '^';
            if (velocity) {
                if (!skipping()) out += slot({ type: 'if', name, inverted });
                stack.push({ name, skip: false });
            } else {
                const show = inverted ? !has(vars[name]) : has(vars[name]);
                stack.push({ name, skip: !show });
            }
        } else if (sigil === '/') {
            // Cierra el último bloque con ese nombre (si no hay, se ignora).
            const index = stack.map((s) => s.name).lastIndexOf(name);
            if (index >= 0) {
                const closed = stack.splice(index);
                if (velocity && !skipping()) closed.forEach(() => { out += slot({ type: 'end' }); });
            }
        } else if (!skipping()) {
            out += slot({ type: 'var', name });
        }
    }
    if (!skipping()) out += source.slice(last);
    if (velocity) stack.forEach(() => { out += slot({ type: 'end' }); });
    return { text: out, slots };
}

const finalize = (text, slots, fn) => text.replace(SLOT, (_, i) => fn(slots[Number(i)]) ?? '');

const value = (vars, name) => (has(vars[name]) ? String(vars[name]) : '');

// ---------- Texto plano (títulos, push, SMS) ----------
function renderPlain(template, vars = {}) {
    const { text, slots } = expand(template, vars);
    return finalize(text, slots, (s) => value(vars, s.name)).replace(/\n{3,}/g, '\n\n').trim();
}

// ---------- Telegram (HTML de Telegram: solo <b>) ----------
function renderTelegram(template, vars = {}) {
    const { text, slots } = expand(template, vars);
    const html = escapeHtml(text).replace(/\*([^*\n]+)\*/g, '<b>$1</b>');
    return finalize(html, slots, (s) => escapeHtml(value(vars, s.name))).replace(/\n{3,}/g, '\n\n').trim();
}

// ---------- Cuerpo del correo (párrafos HTML) ----------
const P_STYLE = 'margin:0 0 16px;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.65;color:#334155;';

function paragraphsHtml(text) {
    return text
        .split(/\n[ \t]*\n/)
        .map((p) => p.replace(/^\s+|\s+$/g, ''))
        .filter((p) => p.replace(SLOT, 'x').trim())
        .map((p) => {
            const html = escapeHtml(p)
                .replace(/\*\*([^*]+?)\*\*/g, '<strong style="color:#0f172a;">$1</strong>')
                .replace(/\n/g, '<br>');
            return `<p style="${P_STYLE}">${html}</p>`;
        })
        .join('\n');
}

// Párrafos vacíos (una variable sin valor) se quitan después de reemplazar.
const dropEmpty = (html) => html.replace(new RegExp(`<p style="${P_STYLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">\\s*(<br>\\s*)*</p>\\n?`, 'g'), '');

function emailBody(template, vars = {}, slotValue = null) {
    const { text, slots } = expand(template, vars);
    const html = finalize(paragraphsHtml(text), slots, slotValue || ((s) => escapeHtml(value(vars, s.name))));
    return slotValue ? html : dropEmpty(html);
}

function emailPlain(template, vars = {}) {
    return renderPlain(template, vars).replace(/\*\*([^*]+?)\*\*/g, '$1');
}

// ---------- Diseño del correo (tablas + estilos en línea, 600 px) ----------
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

const normalizeColor = (color, fallback = '#0f62fe') => {
    const c = HEX.test(String(color || '').trim()) ? String(color).trim() : fallback;
    return c.length === 4 ? `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}` : c.toLowerCase();
};

const luminance = (hex) => {
    const n = normalizeColor(hex);
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(n.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const isLight = (hex) => luminance(hex) > 0.45;

const FONT = 'Segoe UI,Roboto,Helvetica,Arial,sans-serif';

/**
 * brand: { name, color, logo: { url, onBand }, website, whatsapp, phoneText }
 * button: { text, url }   (url puede ser una expresión de Velocity ya armada)
 */
function emailLayout({ brand, preheader = '', heading = '', bodyHtml = '', button = null, footerNote = '', year = new Date().getFullYear() }) {
    const color = normalizeColor(brand.color);
    const light = isLight(color);
    const onColor = light ? '#0f172a' : '#ffffff';
    const name = escapeHtml(brand.name || '');
    let logo = `<span style="font-family:${FONT};font-size:22px;font-weight:800;letter-spacing:-.2px;color:${onColor};">${name}</span>`;
    if (brand.logo?.url) {
        const img = `<img src="${escapeHtml(brand.logo.url)}" alt="${name}" height="40" style="display:block;height:40px;width:auto;max-width:220px;border:0;outline:none;text-decoration:none;">`;
        logo = brand.logo.boxed
            ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="background:#ffffff;border-radius:12px;padding:8px 14px;">${img}</td></tr></table>`
            : img;
    }
    const contact = [
        brand.website ? `<a href="${escapeHtml(brand.website)}" style="color:${color};text-decoration:none;font-weight:600;">${escapeHtml(brand.website.replace(/^https?:\/\//, '').replace(/\/$/, ''))}</a>` : '',
        brand.whatsapp ? `<a href="https://wa.me/${escapeHtml(String(brand.whatsapp).replace(/\D/g, ''))}" style="color:${color};text-decoration:none;font-weight:600;">WhatsApp ${escapeHtml(brand.whatsapp)}</a>` : '',
    ].filter(Boolean).join('&nbsp;&nbsp;·&nbsp;&nbsp;');

    const buttonHtml = button?.url && button?.text
        ? `<tr><td style="background:#ffffff;padding:4px 36px 8px;" class="vz-pad">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td align="center" bgcolor="${color}" style="border-radius:10px;background:${color};">
<a href="${button.url}" target="_blank" style="display:inline-block;padding:14px 30px;font-family:${FONT};font-size:15px;font-weight:700;line-height:1;color:${onColor};text-decoration:none;border-radius:10px;">${escapeHtml(button.text)}</a>
</td></tr></table>
</td></tr>
<tr><td style="background:#ffffff;padding:18px 36px 32px;" class="vz-pad">
<p style="margin:0;font-family:${FONT};font-size:12px;line-height:1.6;color:#94a3b8;">Si el botón no funciona, copia y pega este enlace en tu navegador:<br><a href="${button.url}" target="_blank" style="color:${color};word-break:break-all;">${button.url}</a></p>
</td></tr>`
        : '<tr><td style="background:#ffffff;padding:0 36px 20px;" class="vz-pad">&nbsp;</td></tr>';

    return `<!DOCTYPE html>
<html lang="es" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(heading)}</title>
<style>
@media only screen and (max-width:620px){.vz-pad{padding-left:22px !important;padding-right:22px !important}.vz-h1{font-size:21px !important}}
a{color:${color}}
</style>
</head>
<body style="margin:0;padding:0;background:#eef2f7;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(preheader)}&#8199;&#65279;&#847;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef2f7;">
<tr><td align="center" style="padding:32px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;width:100%;">
<tr><td bgcolor="${color}" style="background:${color};border-radius:16px 16px 0 0;padding:26px 36px;" class="vz-pad">${logo}</td></tr>
<tr><td style="background:#ffffff;padding:34px 36px 8px;" class="vz-pad">
<h1 class="vz-h1" style="margin:0 0 18px;font-family:${FONT};font-size:24px;line-height:1.3;font-weight:800;color:#0f172a;">${escapeHtml(heading)}</h1>
${bodyHtml}
</td></tr>
${buttonHtml}
<tr><td style="background:#f8fafc;border-top:1px solid #e2e8f0;border-radius:0 0 16px 16px;padding:22px 36px;" align="center" class="vz-pad">
<p style="margin:0 0 6px;font-family:${FONT};font-size:14px;font-weight:700;color:#0f172a;">${name}</p>
${contact ? `<p style="margin:0 0 10px;font-family:${FONT};font-size:13px;line-height:1.6;">${contact}</p>` : ''}
<p style="margin:0;font-family:${FONT};font-size:12px;line-height:1.6;color:#94a3b8;">${footerNote ? `${escapeHtml(footerNote)}<br>` : ''}Este es un mensaje automático, por favor no lo respondas.</p>
</td></tr>
<tr><td align="center" style="padding:16px 12px 0;font-family:${FONT};font-size:11px;color:#94a3b8;">© ${year} ${name}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

// ===================================================================
// VELOCITY (las plantillas que lee Traccar)
// ===================================================================
// El texto literal se copia tal cual, pero "#" y "$" (que Velocity
// interpretaría) se cambian por variables con ese carácter, definidas en
// VELOCITY_PREAMBLE. Así lo que escriba el administrador nunca rompe la
// plantilla de Traccar.
const VELOCITY_PREAMBLE = "#set($vzD = '$')\n#set($vzH = '#')\n";
const velocityLiteral = (text) =>
    String(text ?? '')
        .replace(/\\/g, '\u2216')
        .replace(/[#$]/g, (c) => (c === '#' ? '${vzH}' : '${vzD}'));

// Convierte "literal + expr + literal" en Velocity.
const joinVelocity = (mixed) =>
    String(mixed)
        .split(/([\s\S]*?)/)
        .map((part) => (part.startsWith(EXPR_OPEN) ? part.slice(1, -1) : velocityLiteral(part)))
        .join('');

const expr = (code) => `${EXPR_OPEN}${code}${EXPR_CLOSE}`;

/**
 * Texto plano → Velocity.  map: { variable: { value: 'expresión', cond: 'condición' } }
 * Variables desconocidas quedan vacías.
 */
function toVelocityText(template, map) {
    const { text, slots } = expand(template, {}, { velocity: true });
    const mixed = finalize(text, slots, (s) => {
        const spec = map[s.name];
        if (s.type === 'var') return spec ? expr(spec.value) : '';
        if (s.type === 'if') {
            const cond = spec?.cond || (spec ? 'true' : 'false');
            return expr(s.inverted ? `#if(!(${cond}))` : `#if(${cond})`);
        }
        return expr('#{end}');
    });
    return joinVelocity(mixed);
}

// Texto de una sola línea para #set($x = '...') (comillas simples: sin interpretar).
const velocitySingle = (text) => `'${String(text ?? '').replace(/'/g, '’').replace(/[\r\n]+/g, ' ')}'`;

module.exports = {
    expand,
    renderPlain,
    renderTelegram,
    emailBody,
    emailPlain,
    emailLayout,
    normalizeColor,
    isLight,
    toVelocityText,
    velocityLiteral,
    VELOCITY_PREAMBLE,
    velocitySingle,
    joinVelocity,
    expr,
    has,
};
