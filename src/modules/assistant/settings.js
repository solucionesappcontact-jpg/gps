const db = require('../../database/database');
const { HttpError } = require('../../utils/http');
const { DEFAULT_ARTICLES } = require('./knowledge');

// ===================================================================
// AJUSTES DEL ASISTENTE (Configuración → Asistente, solo administrador)
// ===================================================================
// Se guardan en la tabla settings (clave assistant.settings). La clave de
// la IA se guarda aquí mismo, nunca en el código, y nunca se devuelve
// completa (solo los últimos 4 caracteres).
// ===================================================================

const KEY = 'assistant.settings';
const USAGE_KEY = 'assistant.usage';

// Modelos disponibles y su precio por millón de tokens (entrada / salida), en USD.
const MODELS = [
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5 (el más económico)', input: 0.1, output: 0.5 },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5 (más natural)', input: 2, output: 10 },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5 (el más capaz)', input: 4, output: 20 },
];

const OPTIONS = ['support', 'lock', 'unlock', 'door', 'reports', 'gps', 'share', 'human'];

const DEFAULTS = {
    enabled: true,
    name: 'Asistente',
    welcome: '¡Hola, {user}! 👋 Soy {name}, el asistente virtual de {platform}. ¿Qué deseas hacer hoy?',
    options: Object.fromEntries(OPTIONS.map((o) => [o, true])),
    staleMinutes: 30,
    articles: DEFAULT_ARTICLES,
    ai: { enabled: false, model: 'claude-haiku-5-5', monthlyCap: 10, apiKey: '' },
};

const q = {
    get: db.prepare('SELECT value FROM settings WHERE key = ?'),
    save: db.prepare(`
        INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `),
};

const parse = (text, fallback) => {
    try {
        return text ? JSON.parse(text) : fallback;
    } catch {
        return fallback;
    }
};

let cache = null;

function get() {
    if (cache) return cache;
    const stored = parse(q.get.get(KEY)?.value, {});
    cache = {
        ...DEFAULTS,
        ...stored,
        options: { ...DEFAULTS.options, ...(stored.options || {}) },
        ai: { ...DEFAULTS.ai, ...(stored.ai || {}) },
        articles: Array.isArray(stored.articles) && stored.articles.length ? stored.articles : DEFAULT_ARTICLES,
    };
    return cache;
}

// Clave del entorno (ANTHROPIC_API_KEY). Se ignora la de ejemplo del
// .env.example («…ejemplo-reemplazar»), que quedó en instalaciones viejas.
const envKey = () => {
    const key = String(process.env.ANTHROPIC_API_KEY || '').trim();
    return /ejemplo|reemplazar/i.test(key) ? '' : key;
};

// Clave de la IA: la guardada o, si no hay, la del entorno.
const apiKey = () => String(get().ai.apiKey || envKey()).trim();
const maskKey = (key) => (key ? `••••${key.slice(-4)}` : '');
const modelOf = (id) => MODELS.find((m) => m.id === id) || MODELS[0];

// Nombre de la marca principal (Configuración → Servidor → Marca).
function brandName() {
    try {
        // eslint-disable-next-line global-require
        const name = require('../branding/service').effective(null)?.appName;
        if (name && String(name).trim()) return String(name).trim();
    } catch {
        // la marca aún no está disponible
    }
    return 'la plataforma';
}

// Lo que ve el administrador (sin la clave completa).
function view() {
    const s = get();
    const key = apiKey();
    return {
        ...s,
        ai: { ...s.ai, apiKey: undefined, apiKeyMasked: maskKey(key), hasKey: Boolean(key), fromEnv: !s.ai.apiKey && Boolean(envKey()) },
        models: MODELS,
        usage: usage(),
        platform: brandName(),
    };
}

const cleanText = (value, max, fallback = '') => {
    const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
    return (text || fallback).slice(0, max);
};

function save(body = {}) {
    const previous = get();
    const next = {
        enabled: body.enabled !== false,
        name: cleanText(body.name, 40, DEFAULTS.name),
        welcome: cleanText(body.welcome, 400, DEFAULTS.welcome),
        options: Object.fromEntries(OPTIONS.map((o) => [o, body.options?.[o] !== false])),
        staleMinutes: Math.min(1440, Math.max(5, Number(body.staleMinutes) || DEFAULTS.staleMinutes)),
        articles: Array.isArray(body.articles)
            ? body.articles
                .map((a, i) => ({
                    id: cleanText(a?.id, 40, `tema-${i + 1}`).toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
                    title: cleanText(a?.title, 120),
                    keywords: Array.isArray(a?.keywords)
                        ? a.keywords.map((k) => cleanText(k, 40).toLowerCase()).filter(Boolean).slice(0, 20)
                        : cleanText(a?.keywords, 400).split(',').map((k) => k.trim().toLowerCase()).filter(Boolean).slice(0, 20),
                    body: cleanText(a?.body, 4000),
                }))
                .filter((a) => a.title && a.body)
                .slice(0, 60)
            : previous.articles,
        ai: {
            enabled: body.ai?.enabled === true,
            model: modelOf(body.ai?.model).id,
            monthlyCap: Math.max(0, Number(body.ai?.monthlyCap) || 0),
            // La clave solo cambia si mandan una nueva; vacío + clearKey la borra.
            apiKey: body.ai?.clearKey ? '' : body.ai?.apiKey ? cleanText(body.ai.apiKey, 300) : previous.ai.apiKey,
        },
    };
    if (next.ai.enabled && !next.ai.apiKey && !envKey()) {
        throw new HttpError(400, 'Para encender la IA pega la clave de API de Anthropic');
    }
    q.save.run(KEY, JSON.stringify(next));
    cache = null;
    return view();
}

// ---------- Consumo de la IA (por mes) ----------
const monthKey = () => new Date().toISOString().slice(0, 7);

function usage() {
    const all = parse(q.get.get(USAGE_KEY)?.value, {});
    const month = all[monthKey()] || { calls: 0, input: 0, output: 0, cost: 0 };
    return { month: monthKey(), ...month, history: all };
}

function addUsage(model, inputTokens, outputTokens) {
    const price = modelOf(model);
    const cost = (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
    const all = parse(q.get.get(USAGE_KEY)?.value, {});
    const m = all[monthKey()] || { calls: 0, input: 0, output: 0, cost: 0 };
    all[monthKey()] = { calls: m.calls + 1, input: m.input + inputTokens, output: m.output + outputTokens, cost: Math.round((m.cost + cost) * 1e6) / 1e6 };
    // Se guardan solo los últimos 12 meses.
    Object.keys(all).sort().slice(0, -12).forEach((k) => delete all[k]);
    q.save.run(USAGE_KEY, JSON.stringify(all));
}

// ¿Se puede llamar a la IA ahora? (encendida, con clave y dentro del tope del mes)
function aiAvailable() {
    const s = get();
    if (!s.ai.enabled || !apiKey()) return false;
    if (s.ai.monthlyCap > 0 && usage().cost >= s.ai.monthlyCap) return false;
    return true;
}

module.exports = { get, view, save, apiKey, usage, addUsage, aiAvailable, MODELS, OPTIONS, DEFAULTS, _reset: () => { cache = null; } };
