// ─── RANKING ELO ──────────────────────────────────────────────────────────────
// Se calcula siempre desde /historial (no se guarda): cambiar la configuración
// en /config/elo recalcula todo el ranking automáticamente.
//
// - Dos rankings separados: singles y dobles.
// - Solo cuentan partidos con jugadores de la base en ambos lados (ids_a / ids_b).
// - Dobles: rating individual; la pareja vale el promedio de sus dos jugadores
//   y ambos ganan/pierden según su propio K.
// - Cada categoría puede tener un ELO base (categorias/{id}/nivel_elo) que define
//   el punto de partida de sus jugadores. La categoría NO multiplica puntos.

export const ELO_DEFAULT = {
  inicial: 1500,       // rating de un jugador nuevo
  k: 20,               // K normal
  k_nuevo: 40,         // K mientras el jugador tiene pocos partidos (se mueve más rápido)
  umbral_nuevo: 10,    // cantidad de partidos con K nuevo
  cuenta_retiros: true,
  desde: ''            // yyyy-mm-dd: ignorar partidos anteriores ('' = todos)
};

export function configElo(cfg) {
  const c = { ...ELO_DEFAULT, ...(cfg || {}) };
  ['inicial', 'k', 'k_nuevo', 'umbral_nuevo'].forEach(k => { c[k] = Number(c[k]) || ELO_DEFAULT[k]; });
  return c;
}

export function esperado(rPropio, rRival) {
  return 1 / (1 + Math.pow(10, (rRival - rPropio) / 400));
}

function fechaDe(p) {
  if (p.fecha) return p.fecha;
  if (!p.timestamp) return '';
  const d = new Date(p.timestamp);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Modalidad del partido: la de la categoría o, si no hay, según cantidad de jugadores
export function modalidadDe(p) {
  const na = Object.keys(p.ids_a || {}).length, nb = Object.keys(p.ids_b || {}).length;
  if (!na || !nb || na !== nb || na > 2) return null;   // no cuenta para ranking
  const inferida = na === 1 ? 'singles' : 'dobles';
  if (p.modalidad && p.modalidad !== inferida) return null; // datos inconsistentes
  return inferida;
}

// ELO base de una categoría (null si no tiene)
function baseDe(categorias, catId) {
  const n = Number(categorias?.[catId]?.nivel_elo);
  return catId && Number.isFinite(n) && n > 0 ? n : null;
}

// historial: { id: partido } | [partido]
// opts.categorias: mapa de /categorias (para el ELO base por categoría)
// → { singles, dobles, deltas, iniciales, participacion }
//   singles/dobles: { jugadorId: { rating, pj, pg, ultimo, inicial } }
//   deltas:         { historialId: { jugadorId: delta } }
//   participacion:  { singles|dobles: { catId: Set(jugadorId) } }
//
// Rating inicial de cada jugador = ELO base de su "categoría habitual"
// (la categoría con base donde más partidos jugó; empate → la de base más baja).
// Así, jugar un partido suelto en una categoría superior no infla el punto de partida.
export function calcularElo(historial, cfgRaw, opts = {}) {
  const cfg = configElo(cfgRaw);
  const categorias = opts.categorias || {};
  const lista = (Array.isArray(historial) ? historial.map((p, i) => [String(i), p]) : Object.entries(historial || {}))
    .filter(([, p]) => p && (p.ganador === 'a' || p.ganador === 'b'))
    .filter(([, p]) => modalidadDe(p))
    .filter(([, p]) => !(p.retiro && !cfg.cuenta_retiros))
    .filter(([, p]) => !(cfg.desde && fechaDe(p) < cfg.desde))
    .sort(([, x], [, y]) => (x.timestamp || 0) - (y.timestamp || 0));

  // Pasada previa: partidos por jugador y categoría (por modalidad) + participación
  const conteo = { singles: {}, dobles: {} };
  const participacion = { singles: {}, dobles: {} };
  for (const [, p] of lista) {
    const mod = modalidadDe(p);
    const jugadores = [...Object.keys(p.ids_a), ...Object.keys(p.ids_b)];
    if (p.categoria_id) {
      const set = (participacion[mod][p.categoria_id] ??= new Set());
      jugadores.forEach(j => set.add(j));
    }
    if (baseDe(categorias, p.categoria_id) === null) continue;
    jugadores.forEach(j => {
      const c = (conteo[mod][j] ??= {});
      c[p.categoria_id] = (c[p.categoria_id] || 0) + 1;
    });
  }
  const iniciales = { singles: {}, dobles: {} };
  for (const mod of ['singles', 'dobles']) {
    for (const [j, cats] of Object.entries(conteo[mod])) {
      const [mejor] = Object.entries(cats).sort(([ca, na], [cb, nb]) =>
        nb - na || baseDe(categorias, ca) - baseDe(categorias, cb));
      iniciales[mod][j] = baseDe(categorias, mejor[0]);
    }
  }

  const tablas = { singles: {}, dobles: {} };
  const deltas = {};

  for (const [id, p] of lista) {
    const mod = modalidadDe(p);
    const tabla = tablas[mod];
    const jug = jid => (tabla[jid] ??= (() => {
      const inicial = iniciales[mod][jid] ?? cfg.inicial;
      return { rating: inicial, inicial, pj: 0, pg: 0, ultimo: 0 };
    })());
    const ladoA = Object.keys(p.ids_a), ladoB = Object.keys(p.ids_b);
    const prom = ids => ids.reduce((s, j) => s + jug(j).rating, 0) / ids.length;
    const rA = prom(ladoA), rB = prom(ladoB);
    const eA = esperado(rA, rB);
    const sA = p.ganador === 'a' ? 1 : 0;

    deltas[id] = {};
    const aplicar = (ids, s, e) => ids.forEach(j => {
      const t = jug(j);
      const k = t.pj < cfg.umbral_nuevo ? cfg.k_nuevo : cfg.k;
      const d = k * (s - e);
      t.rating += d;
      t.pj += 1;
      if (s === 1) t.pg += 1;
      t.ultimo = Math.max(t.ultimo, p.timestamp || 0);
      deltas[id][j] = Math.round(d * 10) / 10;
    });
    aplicar(ladoA, sA, eA);
    aplicar(ladoB, 1 - sA, 1 - eA);
  }
  return { ...tablas, deltas, iniciales, participacion };
}

// Tabla ordenada para mostrar
export function rankingOrdenado(tabla) {
  return Object.entries(tabla || {})
    .map(([id, t]) => ({ id, ...t, rating: Math.round(t.rating) }))
    .sort((a, b) => b.rating - a.rating || b.pg - a.pg || a.pj - b.pj);
}
