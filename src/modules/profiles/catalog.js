// ===================================================================
// CATÁLOGO DE GPS (protocolos configurados en tu traccar.xml)
// ===================================================================
// Para cada alerta recomendada dice cómo la consigue Traccar con ese equipo:
//   native  → el protocolo ya la entrega con el nombre estándar
//   rule    → la agregamos con un Atributo calculado (ver RULES)
//   config  → depende de cómo esté configurado el equipo
//   partial → solo algunos modelos/firmwares la reportan
//   none    → el equipo no la reporta
// Velocidad y geocercas las calcula Traccar con la posición: sirven en todos.
//
// "native"/"partial" son lo esperado según los decodificadores de Traccar;
// la pantalla de diagnóstico muestra lo que REALMENTE llega de tus equipos
// para confirmarlo (alarmas vistas, si llega "ignition", etc.).
// ===================================================================

const ALERTS = ['ignition', 'powerCut', 'sos', 'tampering'];

const PROTOCOLS = {
    gps103: { label: 'GPS103 / TK103 / Coban', ignition: 'native', powerCut: 'native', sos: 'native', tampering: 'none' },
    gl200: { label: 'Queclink (GL200, GV300…)', ignition: 'native', powerCut: 'native', sos: 'native', tampering: 'partial' },
    suntech: { label: 'Suntech', ignition: 'native', powerCut: 'native', sos: 'native', tampering: 'partial' },
    jt600: { label: 'JT600 / Jointech', ignition: 'partial', powerCut: 'partial', sos: 'partial', tampering: 'none' },
    jt808: { label: 'JT808 (equipos chinos)', ignition: 'native', powerCut: 'native', sos: 'native', tampering: 'partial' },
    meitrack: { label: 'Meitrack', ignition: 'partial', powerCut: 'native', sos: 'native', tampering: 'partial' },
    gt06: { label: 'GT06 / Concox', ignition: 'native', powerCut: 'native', sos: 'native', tampering: 'partial' },
    teltonika: {
        label: 'Teltonika (FMB, FMC…)',
        ignition: 'native',
        powerCut: 'rule',
        sos: 'config',
        tampering: 'none',
        notes: {
            powerCut: 'Teltonika manda el desconecte como io252 (Unplug detection). La regla lo convierte en "Batería desconectada". Activa "Unplug detection" en el configurador del equipo.',
            sos: 'El botón de pánico se configura en el equipo (entrada DIN como evento de alarma).',
        },
    },
    topflytech: { label: 'TopFlyTech', ignition: 'native', powerCut: 'native', sos: 'native', tampering: 'partial' },
    h02: {
        label: 'H02 (Boxtrack, Cantrack, Sinotrack)',
        ignition: 'native',
        powerCut: 'native',
        sos: 'native',
        tampering: 'none',
        notes: {
            ignition: 'El encendido llega en el estado del equipo (cable ACC conectado).',
            powerCut: 'Algunos modelos lo envían solo con el cable de batería del vehículo bien instalado.',
        },
    },
    osmand: { label: 'OsmAnd / Traccar Client (celular)', ignition: 'none', powerCut: 'none', sos: 'partial', tampering: 'none' },
    t800x: { label: 'T800x', ignition: 'native', powerCut: 'native', sos: 'native', tampering: 'partial' },
    at2000: { label: 'AT2000', ignition: 'partial', powerCut: 'partial', sos: 'partial', tampering: 'none' },
    dualcam: { label: 'Teltonika DualCam (cámara)', ignition: 'none', powerCut: 'none', sos: 'none', tampering: 'none', notes: { all: 'Cámara: las alertas llegan por el GPS al que está conectada.' } },
    jt1078: { label: 'JT1078 (video)', ignition: 'none', powerCut: 'none', sos: 'none', tampering: 'none', notes: { all: 'Protocolo de video: las alertas llegan por JT808.' } },
};

// Reglas (Atributos calculados de Traccar). Si el equipo ya trae una alarma,
// se respeta; solo se completa lo que falta.
const RULES = {
    'teltonika-powercut': {
        protocols: ['teltonika'],
        alert: 'powerCut',
        description: '[Velozatech] Teltonika: batería desconectada (io252)',
        attribute: 'alarm',
        type: 'string',
        // «??» y no «!= null»: Traccar 6.16 da error si la posición no trae «alarm» o «io252»
        // («variable 'alarm' is undefined») y la regla nunca avisaba.
        expression: 'alarm ?? ((io252 ?? 0) == 1 ? "powerCut" : null)',
    },
};

module.exports = { ALERTS, PROTOCOLS, RULES };
