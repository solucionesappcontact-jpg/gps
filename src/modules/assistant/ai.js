const Anthropic = require('@anthropic-ai/sdk');
const settings = require('./settings');

// ===================================================================
// IA DEL ASISTENTE (opcional): entiende lo que escribe el cliente en
// lenguaje natural y responde Soporte con la base de soluciones.
// La IA NUNCA ejecuta nada: devuelve «acción + datos» y el bot pide
// confirmación con botones, igual que sin IA. Si no hay clave, se agotó el
// tope del mes o falla, el bot sigue con botones (modo sin IA).
// ===================================================================

const ACTIONS = ['menu', 'support', 'lock', 'unlock', 'door', 'reports', 'gps', 'share', 'human', 'chat'];
// Iguales a los del bot (bot.js): si no coinciden, el bot no entiende el período.
const PERIODS = ['today', 'yesterday', 'thisWeek', 'lastWeek', 'thisMonth', 'lastMonth'];
const REPORTS = ['trips', 'stops', 'summary', 'events', 'geofences', 'route', 'fuel'];
const FORMATS = ['pdf', 'excel'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

let clientFor = null;
const client = () => {
    const key = settings.apiKey();
    if (!clientFor || clientFor.key !== key) clientFor = { key, api: new Anthropic({ apiKey: key }) };
    return clientFor.api;
};

const systemPrompt = ({ platform, botName, user, devices, articles, today }) => [
    `Eres «${botName}», el asistente virtual de la plataforma de rastreo GPS «${platform}». Hablas en español (Ecuador), con tono cercano y breve.`,
    `El usuario se llama ${user.name || 'cliente'}. Sus vehículos: ${devices.map((d) => `«${d.name}» (id ${d.id})`).join(', ') || 'ninguno'}.`,
    'Tu trabajo es entender qué quiere y elegir UNA acción con la herramienta choose_action. Nunca inventes datos ni ejecutes nada: la plataforma pedirá confirmación.',
    'Acciones: lock (bloquear motor), unlock (desbloquear), door (abrir puertas), reports (sacar un reporte), gps (el vehículo no reporta / actualizar posición), share (compartir ubicación), support (duda o problema que se resuelve con la base de soluciones), human (quiere hablar con una persona), menu (saludo o no se entiende), chat (comentario general que solo necesita una respuesta corta).',
    'Si menciona un vehículo, pon su id en deviceId (si solo tiene uno, úsalo). Si dice «todos», «toda la flota» o «cada vehículo», pon allDevices=true.',
    `REPORTES: el sistema arma el archivo PDF o Excel y se lo entrega en el chat para descargar; tú solo eliges los datos. Hoy es ${today}. Tipos: trips (viajes/recorridos), stops (paradas), summary (resumen: kilómetros, velocidad máxima, horas de motor), events (eventos y alarmas), geofences (entradas y salidas de geocercas), route (posiciones punto por punto), fuel (combustible). Períodos: today, yesterday, thisWeek (desde el lunes), lastWeek, thisMonth (desde el día 1), lastMonth. Si da fechas exactas o «los últimos N días», deja period en null y pon dateFrom y dateTo (AAAA-MM-DD, máximo 31 días, nunca después de hoy). format: excel si pide Excel u hoja de cálculo, pdf si pide PDF; si no lo dice, null. Si el mensaje completa un pedido de reporte anterior (por ejemplo solo dice «de ayer» o el nombre de un vehículo), usa action=reports con lo nuevo.`,
    'Para support, responde en «reply» con la solución resumida (máximo 6 líneas, pasos numerados si aplica) basándote SOLO en la base de soluciones de abajo; si no está ahí, dilo y sugiere hablar con una persona. Para chat, «reply» es tu respuesta corta. Para las demás acciones deja «reply» con una frase corta de confirmación de lo que entendiste.',
    '',
    'BASE DE SOLUCIONES:',
    ...articles.map((a) => `### ${a.title}\n${a.body}`),
].join('\n');

const TOOL = {
    name: 'choose_action',
    description: 'Elige la acción que corresponde a lo que escribió el usuario.',
    strict: true,
    input_schema: {
        type: 'object',
        properties: {
            action: { type: 'string', enum: ACTIONS },
            deviceId: { type: ['integer', 'null'] },
            allDevices: { type: 'boolean' },
            report: { type: ['string', 'null'], enum: [...REPORTS, null] },
            period: { type: ['string', 'null'], enum: [...PERIODS, null] },
            dateFrom: { type: ['string', 'null'], description: 'AAAA-MM-DD' },
            dateTo: { type: ['string', 'null'], description: 'AAAA-MM-DD' },
            format: { type: ['string', 'null'], enum: [...FORMATS, null] },
            reply: { type: 'string' },
        },
        required: ['action', 'deviceId', 'allDevices', 'report', 'period', 'dateFrom', 'dateTo', 'format', 'reply'],
        additionalProperties: false,
    },
};

// Devuelve { action, deviceId, allDevices, report, period, dateFrom, dateTo, format, reply }
// o null si la IA no está disponible / falló.
async function interpret({ text, history = [], platform, botName, user, devices, articles, today = new Date().toISOString().slice(0, 10) }) {
    if (!settings.aiAvailable()) return null;
    const model = settings.get().ai.model;
    try {
        const response = await client().messages.create({
            model,
            max_tokens: 700,
            system: systemPrompt({ platform, botName, user, devices, articles, today }),
            output_config: { effort: 'low' },
            tools: [TOOL],
            tool_choice: { type: 'auto' },
            messages: [
                ...history.slice(-6).map((m) => ({ role: m.mine ? 'user' : 'assistant', content: String(m.body || '').slice(0, 600) })),
                { role: 'user', content: `${String(text).slice(0, 1000)}\n\n(Usa la herramienta choose_action.)` },
            ],
        });
        const usage = response.usage || {};
        settings.addUsage(model, Number(usage.input_tokens) || 0, Number(usage.output_tokens) || 0);
        if (response.stop_reason === 'refusal') return null;
        const call = response.content.find((b) => b.type === 'tool_use' && b.name === 'choose_action');
        if (call && call.input && ACTIONS.includes(call.input.action)) {
            const i = call.input;
            return {
                action: i.action,
                deviceId: Number.isInteger(i.deviceId) ? i.deviceId : null,
                allDevices: i.allDevices === true,
                report: REPORTS.includes(i.report) ? i.report : null,
                period: PERIODS.includes(i.period) ? i.period : null,
                dateFrom: DATE_RE.test(String(i.dateFrom || '')) ? i.dateFrom : null,
                dateTo: DATE_RE.test(String(i.dateTo || '')) ? i.dateTo : null,
                format: FORMATS.includes(i.format) ? i.format : null,
                reply: String(i.reply || '').trim().slice(0, 1500),
            };
        }
        const textBlock = response.content.find((b) => b.type === 'text');
        return textBlock ? { action: 'chat', deviceId: null, allDevices: false, report: null, period: null, dateFrom: null, dateTo: null, format: null, reply: textBlock.text.trim().slice(0, 1500) } : null;
    } catch (error) {
        if (error instanceof Anthropic.AuthenticationError) console.error('[ASISTENTE] Clave de API no válida');
        else if (error instanceof Anthropic.RateLimitError) console.error('[ASISTENTE] Límite de la API alcanzado, sigo con botones');
        else console.error('[ASISTENTE] IA no disponible:', error.message);
        return null;
    }
}

// Comprueba la clave con una llamada mínima (Configuración → Asistente → Probar).
async function test() {
    const model = settings.get().ai.model;
    const response = await client().messages.create({
        model,
        max_tokens: 30,
        output_config: { effort: 'low' },
        messages: [{ role: 'user', content: 'Responde solo: OK' }],
    });
    const usage = response.usage || {};
    settings.addUsage(model, Number(usage.input_tokens) || 0, Number(usage.output_tokens) || 0);
    const text = response.content.find((b) => b.type === 'text')?.text || '';
    return { ok: true, model, reply: text.trim().slice(0, 60) };
}

module.exports = { interpret, test, ACTIONS, PERIODS, REPORTS, FORMATS };
