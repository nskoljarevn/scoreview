// ─── CUADROS DE ELIMINACIÓN DIRECTA ──────────────────────────────────────────
// Módulo compartido por la app (script.js) y el admin (admin/cuadros.html).
//
// Esquema en RTDB:  /cuadros/{campId}/{catId}
//   tamano:   8 | 16 | 32 ...      (potencia de 2)
//   generado: <ts>
//   partidos: {
//     "R1-1": { ronda, pos, a: Lado, b: Lado, estado, ganador, sets, retiro, historial_id, cancha,
//               fecha: "yyyy-mm-dd", hora: "HH:MM" }      ← fecha/hora opcionales (programación)
//   }
//   Lado = { nombre, ids: { jugadorId: true } }  |  { bye: true }  |  ausente (aún por definir)
//   estado = "pendiente" | "en_juego" | "terminado"
//
// El cuadro se modela por posición: el ganador de R{r}-{p} pasa a R{r+1}-{ceil(p/2)},
// al lado "a" si p es impar y al "b" si es par.

import { nombreCompleto, normJ } from './jugadores.js';

export const clave = (ronda, pos) => `R${ronda}-${pos}`;

export function totalRondas(tamano) {
  return Math.round(Math.log2(tamano));
}

// Nombre de la ronda según cuántos partidos tiene
export function nombreRonda(tamano, ronda) {
  const partidos = tamano / Math.pow(2, ronda);
  if (partidos === 1) return 'Final';
  if (partidos === 2) return 'Semifinal';
  if (partidos === 4) return 'Cuartos de Final';
  if (partidos === 8) return 'Octavos de Final';
  return `${partidos * 2}avos de Final`;
}

export function siguiente(ronda, pos) {
  return { ronda: ronda + 1, pos: Math.ceil(pos / 2), lado: pos % 2 === 1 ? 'a' : 'b' };
}

export function tamanoPara(n) {
  let t = 2;
  while (t < n) t *= 2;
  return t;
}

// Reparte BYEs para que ningún partido de 1ª ronda quede BYE vs BYE.
// Mantiene el orden relativo de los inscritos; los BYEs quedan espaciados en la llave.
// entradas: [Lado] (sin BYEs)  →  [Lado | {bye:true}] de largo `tamano`
export function repartirByes(entradas, tamano) {
  const pares = tamano / 2;
  const byes = tamano - entradas.length;
  if (byes < 0) throw new Error('Hay más inscritos que lugares en el cuadro');
  if (byes > pares) throw new Error('Demasiados BYEs: usá un cuadro más chico');
  const conBye = new Set();
  for (let i = 0; i < byes; i++) conBye.add(Math.floor(i * pares / byes));
  const slots = [];
  let k = 0;
  for (let p = 0; p < pares; p++) {
    slots.push(entradas[k++]);
    slots.push(conBye.has(p) ? { bye: true } : entradas[k++]);
  }
  return slots;
}

// Genera el mapa de partidos a partir de los slots (largo = tamano, en orden de la llave).
// Los partidos con BYE se resuelven y el inscrito avanza automáticamente.
export function generarPartidos(slots, tamano) {
  if (slots.length !== tamano) throw new Error(`Se esperaban ${tamano} lugares y hay ${slots.length}`);
  const rondas = totalRondas(tamano);
  const partidos = {};
  for (let r = 1; r <= rondas; r++) {
    const n = tamano / Math.pow(2, r);
    for (let p = 1; p <= n; p++) partidos[clave(r, p)] = { ronda: r, pos: p, estado: 'pendiente' };
  }
  for (let p = 1; p <= tamano / 2; p++) {
    const a = slots[2 * p - 2], b = slots[2 * p - 1];
    if (a?.bye && b?.bye) throw new Error(`El partido ${p} de 1ª ronda quedó BYE vs BYE`);
    const m = partidos[clave(1, p)];
    m.a = a; m.b = b;
  }
  // Resolver BYEs de 1ª ronda
  for (let p = 1; p <= tamano / 2; p++) {
    const m = partidos[clave(1, p)];
    if (m.a?.bye || m.b?.bye) {
      m.ganador = m.a?.bye ? 'b' : 'a';
      m.estado = 'terminado';
      m.walkover = 'bye';
      colocarEnSiguiente(partidos, m, tamano);
    }
  }
  return partidos;
}

function colocarEnSiguiente(partidos, m, tamano) {
  if (m.ronda >= totalRondas(tamano)) return;
  const s = siguiente(m.ronda, m.pos);
  partidos[clave(s.ronda, s.pos)][s.lado] = m[m.ganador];
}

// Paths para un update() multi-path al terminar un partido del cuadro.
// base = "cuadros/{campId}/{catId}"
export function updatesResultado(base, cuadro, key, ganador, extra = {}) {
  const m = cuadro.partidos[key];
  const upd = {};
  upd[`${base}/partidos/${key}/ganador`] = ganador;
  upd[`${base}/partidos/${key}/estado`] = 'terminado';
  Object.entries(extra).forEach(([k, v]) => { upd[`${base}/partidos/${key}/${k}`] = v; });
  if (m.ronda < totalRondas(cuadro.tamano)) {
    const s = siguiente(m.ronda, m.pos);
    upd[`${base}/partidos/${clave(s.ronda, s.pos)}/${s.lado}`] = m[ganador];
  } else {
    upd[`${base}/campeon`] = m[ganador];
  }
  return upd;
}

// Paths para DESHACER un partido del cuadro: vuelve a "pendiente" sin resultado y saca
// al ganador de la ronda siguiente (o el campeón si era la final). Sirve también para
// liberar un partido que quedó "en_juego". Lanza error si la ronda siguiente ya se jugó.
export function updatesDeshacer(base, cuadro, key) {
  const m = cuadro.partidos[key];
  if (!m) throw new Error(`No existe el partido ${key}`);
  if (m.walkover === 'bye') throw new Error('Un BYE no se puede deshacer');
  if (m.estado === 'terminado' && !esCorregible(cuadro, key)) {
    throw new Error(`No se puede deshacer ${key}: el partido siguiente ya se jugó o está en juego. Deshacé ese primero.`);
  }
  const p = `${base}/partidos/${key}`;
  const upd = {
    [`${p}/estado`]: 'pendiente',
    [`${p}/ganador`]: null, [`${p}/sets`]: null, [`${p}/retiro`]: null,
    [`${p}/walkover`]: null, [`${p}/historial_id`]: null, [`${p}/cancha`]: null,
  };
  if (m.estado === 'terminado') {
    if (m.ronda < totalRondas(cuadro.tamano)) {
      const s = siguiente(m.ronda, m.pos);
      upd[`${base}/partidos/${clave(s.ronda, s.pos)}/${s.lado}`] = null;
      // El partido siguiente pierde un lado: sus votos ya no valen (podría ganar el otro)
      upd[`${votosBase(base)}/${clave(s.ronda, s.pos)}`] = null;
    } else {
      upd[`${base}/campeon`] = null;
    }
  }
  return upd;
}

// ¿Se puede corregir este partido? (solo si el siguiente aún no se jugó)
export function esCorregible(cuadro, key) {
  const m = cuadro.partidos[key];
  if (m.ronda >= totalRondas(cuadro.tamano)) return true;
  const s = siguiente(m.ronda, m.pos);
  const sig = cuadro.partidos[clave(s.ronda, s.pos)];
  return sig.estado === 'pendiente';
}

// ─── JUGADORES DEL CUADRO (nombres y reemplazos) ─────────────────────────────
// El cuadro guarda una COPIA del nombre de cada lado ({ nombre, ids }). Si el jugador se
// edita en /jugadores, hay que recalcular esos nombres con updatesSincronizarNombres().

// Partido del que viene el lado `lado` de R{ronda}-{pos} (null en 1ª ronda)
export function partidoOrigen(ronda, pos, lado) {
  return ronda > 1 ? clave(ronda - 1, lado === 'a' ? 2 * pos - 1 : 2 * pos) : null;
}

// ¿Se puede reemplazar el jugador de este lado? Solo en partidos pendientes, y solo si el
// lado es de 1ª ronda o llegó por un BYE (un ganador real no se reemplaza).
export function ladoEditable(cuadro, key, lado) {
  const m = cuadro?.partidos?.[key];
  if (!m || m.walkover === 'bye' || (m.estado || 'pendiente') !== 'pendiente') return false;
  if (!m[lado] || m[lado].bye) return false;
  const origen = partidoOrigen(m.ronda, m.pos, lado);
  return !origen || cuadro.partidos[origen]?.walkover === 'bye';
}

// Paths para reemplazar el jugador de un lado. Si el lado llegó por BYE, también se
// reemplaza en el partido de 1ª ronda para que la llave quede coherente.
export function updatesReemplazarLado(base, cuadro, key, lado, nuevo) {
  if (!ladoEditable(cuadro, key, lado)) throw new Error(`No se puede cambiar el lado ${lado.toUpperCase()} de ${key}`);
  const m = cuadro.partidos[key];
  const upd = { [`${base}/partidos/${key}/${lado}`]: nuevo, [`${votosBase(base)}/${key}`]: null };
  const origen = partidoOrigen(m.ronda, m.pos, lado);
  if (origen) {
    const o = cuadro.partidos[origen];
    upd[`${base}/partidos/${origen}/${o.ganador}`] = nuevo;
  }
  return upd;
}

// Recalcula los nombres de todos los lados (y del campeón) desde el catálogo de jugadores.
//   porId:  { jugadorId: jugador }
//   buscar: (texto) → jugador | null   (opcional) para VINCULAR lados de texto libre que
//           coinciden con un jugador de la base; sin él, los de texto libre no se tocan.
// → { upd, cambios: ['R1-3 A: Pérez → Juan Pérez', ...] }
export function updatesSincronizarNombres(base, cuadro, porId, buscar = null) {
  const upd = {}, cambios = [];
  const revisar = (path, l, etiqueta) => {
    if (!l || l.bye) return;
    const ids = Object.keys(l.ids || {});
    if (ids.length) {
      if (ids.some(id => !porId[id])) return;              // jugador eliminado: se deja como está
      const viejo = String(l.nombre || '').split(' / ').map(normJ);
      const pos = id => { const i = viejo.indexOf(normJ(nombreCompleto(porId[id]))); return i < 0 ? 99 : i; };
      const nombre = ids.sort((x, y) => pos(x) - pos(y)).map(id => nombreCompleto(porId[id])).join(' / ');
      if (nombre && nombre !== l.nombre) {
        upd[`${path}/nombre`] = nombre;
        cambios.push(`${etiqueta}: ${l.nombre} → ${nombre}`);
      }
    } else if (buscar && l.nombre) {
      const js = String(l.nombre).split(' / ').map(t => buscar(t.trim()));
      if (js.every(Boolean) && new Set(js.map(j => j.id)).size === js.length) {
        const nombre = js.map(nombreCompleto).join(' / ');
        upd[`${path}/ids`] = Object.fromEntries(js.map(j => [j.id, true]));
        if (nombre !== l.nombre) upd[`${path}/nombre`] = nombre;
        cambios.push(`${etiqueta}: ${l.nombre} → vinculado a la base`);
      }
    }
  };
  Object.entries(cuadro?.partidos || {}).forEach(([key, m]) => {
    revisar(`${base}/partidos/${key}/a`, m.a, `${key} A`);
    revisar(`${base}/partidos/${key}/b`, m.b, `${key} B`);
  });
  revisar(`${base}/campeon`, cuadro?.campeon, 'Campeón');
  return { upd, cambios };
}

// Partidos que el árbitro puede tomar: ambos lados definidos (no BYE) y no terminados.
// Orden: programados por fecha y hora (sin hora al final del día); luego los sin fecha,
// por ronda y posición.
export function partidosJugables(cuadro) {
  if (!cuadro?.partidos) return [];
  const prog = m => m.fecha ? m.fecha + ' ' + (m.hora || '99:99') : '~';   // '~' > dígitos: sin fecha al final
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return Object.entries(cuadro.partidos)
    .map(([key, m]) => ({ key, ...m }))
    .filter(m => m.estado !== 'terminado' && m.a?.nombre && m.b?.nombre)
    .sort((x, y) => cmp(prog(x), prog(y)) || x.ronda - y.ronda || x.pos - y.pos);
}

// ─── VOTOS (pronósticos del público) ─────────────────────────────────────────
// Esquema: /votos/{campId}/{catId}/{key}/{uid}: "a" | "b"   (uid de Firebase Anonymous Auth)
// Un voto por uid y partido; se puede cambiar mientras el partido esté "pendiente".

// "cuadros/{camp}/{cat}" → "votos/{camp}/{cat}"
export const votosBase = base => base.replace(/^cuadros\//, 'votos/');

// ¿Se puede votar este partido? (mismo criterio que database.rules.json)
export function votable(m) {
  return (m?.estado || 'pendiente') === 'pendiente' && m.walkover !== 'bye'
    && !!m.a?.nombre && !!m.b?.nombre;
}

// { uid: "a"|"b" } → { a, b, total, pctA, pctB }
export function contarVotos(votosPartido) {
  const vals = Object.values(votosPartido || {});
  const a = vals.filter(v => v === 'a').length, b = vals.filter(v => v === 'b').length;
  const total = a + b;
  const pctA = total ? Math.round(a * 100 / total) : 0;
  return { a, b, total, pctA, pctB: total ? 100 - pctA : 0 };
}

// ─── PROGRAMACIÓN (fecha/hora) ────────────────────────────────────────────────
const DIAS = ['DOM', 'LUN', 'MAR', 'MIÉ', 'JUE', 'VIE', 'SÁB'];

// "yyyy-mm-dd" → "SÁB 22/11"
export function fechaCorta(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  const dia = DIAS[new Date(y, m - 1, d).getDay()];
  return `${dia} ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`;
}

// Texto corto de programación de un partido: "SÁB 22/11 · 10:30" (o solo una de las partes)
export function textoProgramacion(m) {
  return [fechaCorta(m?.fecha), m?.hora].filter(Boolean).join(' · ');
}

// Partidos de un cuadro que tienen fecha (sin BYEs), ordenados por fecha y hora
export function partidosProgramados(cuadro) {
  if (!cuadro?.partidos) return [];
  return Object.entries(cuadro.partidos)
    .map(([key, m]) => ({ key, ...m }))
    .filter(m => m.fecha && m.walkover !== 'bye')
    .sort((x, y) => (x.fecha + (x.hora || '99:99')).localeCompare(y.fecha + (y.hora || '99:99')));
}

// ─── RENDER ───────────────────────────────────────────────────────────────────
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const CUADRO_CSS = `
.cuadro-scroll { overflow-x: auto; padding-bottom: 8px; -webkit-overflow-scrolling: touch; }
.cuadro { display: flex; gap: 18px; min-width: min-content; }
.cuadro-ronda { display: flex; flex-direction: column; min-width: 210px; }
.cuadro-ronda-titulo {
  font-family: 'IBM Plex Mono', monospace; font-size: 0.66rem; font-weight: 700;
  letter-spacing: 2px; color: var(--muted); text-transform: uppercase;
  text-align: center; margin-bottom: 8px;
}
.cuadro-ronda-partidos { display: flex; flex-direction: column; justify-content: space-around; flex: 1; gap: 10px; }
.cuadro-partido {
  background: var(--surface); border: 2px solid var(--border); border-radius: 10px;
  overflow: hidden; font-size: 0.86rem;
}
.cuadro-partido.en_juego { border-color: var(--green); }
.cuadro-lado {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 7px 10px; min-height: 34px;
}
.cuadro-lado + .cuadro-lado { border-top: 1px solid var(--border); }
.cuadro-lado.gano { font-weight: 700; background: var(--green-bg); }
.cuadro-lado.perdio { color: var(--muted); }
.cuadro-lado.vacio, .cuadro-lado.bye { color: var(--muted); font-style: italic; }
.cuadro-nombre { overflow-wrap: anywhere; }
.cuadro-sets { display: flex; gap: 4px; font-family: 'IBM Plex Mono', monospace; font-weight: 700; flex-shrink: 0; }
.cuadro-pie {
  display: flex; justify-content: space-between; gap: 6px; padding: 4px 10px;
  background: var(--surface2); font-family: 'IBM Plex Mono', monospace;
  font-size: 0.6rem; font-weight: 700; letter-spacing: 1px; color: var(--text2);
}
.cuadro-pie .vivo { color: var(--green); }
.cuadro-prog {
  padding: 4px 10px; border-bottom: 1px solid var(--border); background: var(--blue-bg, #e8eefa);
  color: var(--blue, #1a4fa0); font-family: 'IBM Plex Mono', monospace;
  font-size: 0.62rem; font-weight: 700; letter-spacing: 1px;
}
.cuadro-acciones { display: flex; flex-wrap: wrap; gap: 4px; padding: 6px 10px; border-top: 1px solid var(--border); }
.cuadro-acciones button {
  flex: 1; padding: 5px 4px; border-radius: 6px; border: 2px solid var(--blue); background: transparent;
  color: var(--blue); font-family: 'IBM Plex Mono', monospace; font-size: 0.6rem; font-weight: 700; cursor: pointer;
}
.cuadro-campeon {
  margin: 0 0 14px; padding: 10px 14px; border-radius: 10px; background: var(--yellow-bg);
  color: var(--yellow); font-family: 'Bebas Neue', sans-serif; font-size: 1.3rem; letter-spacing: 2px;
}
`;

export function inyectarCss() {
  if (document.getElementById('cuadro-css')) return;
  const st = document.createElement('style');
  st.id = 'cuadro-css';
  st.textContent = CUADRO_CSS;
  document.head.appendChild(st);
}

function htmlLado(m, lado) {
  const l = m[lado];
  if (!l) return `<div class="cuadro-lado vacio"><span class="cuadro-nombre">Por definir</span></div>`;
  if (l.bye) return `<div class="cuadro-lado bye"><span class="cuadro-nombre">BYE</span></div>`;
  const cls = m.ganador ? (m.ganador === lado ? 'gano' : 'perdio') : '';
  const sets = (m.sets || []).map(s => `<span>${lado === 'a' ? s.a : s.b}</span>`).join('');
  const ret = m.retiro && m.ganador !== lado ? ' <small>(ret.)</small>' : '';
  const wo = m.walkover === 'wo' && m.ganador !== lado ? ' <small>(W.O.)</small>' : '';
  return `<div class="cuadro-lado ${cls}">
    <span class="cuadro-nombre">${m.ganador === lado ? '🏆 ' : ''}${esc(l.nombre)}${ret}${wo}</span>
    <span class="cuadro-sets">${sets}</span>
  </div>`;
}

// opts.acciones(key, m) → HTML extra debajo de cada partido (para el admin)
export function renderCuadro(cuadro, opts = {}) {
  if (!cuadro?.partidos) return '<div class="lista-vacia">ESTE CUADRO AÚN NO FUE GENERADO</div>';
  const rondas = totalRondas(cuadro.tamano);
  let html = '';
  if (cuadro.campeon?.nombre) html += `<div class="cuadro-campeon">🏆 CAMPEÓN: ${esc(cuadro.campeon.nombre)}</div>`;
  html += '<div class="cuadro-scroll"><div class="cuadro">';
  for (let r = 1; r <= rondas; r++) {
    const n = cuadro.tamano / Math.pow(2, r);
    html += `<div class="cuadro-ronda"><div class="cuadro-ronda-titulo">${nombreRonda(cuadro.tamano, r)}</div><div class="cuadro-ronda-partidos">`;
    for (let p = 1; p <= n; p++) {
      const key = clave(r, p);
      const m = cuadro.partidos[key] || {};
      // En 1ª ronda los partidos con BYE se muestran igual, para ver la llave completa
      const estado = m.estado === 'en_juego'
        ? `<span class="vivo">● EN JUEGO ${m.cancha ? esc(m.cancha.replace('_', ' ').toUpperCase()) : ''}</span>`
        : (m.estado === 'terminado' ? (m.walkover === 'bye' ? 'BYE' : 'FINAL') : '');
      const prog = m.walkover !== 'bye' ? textoProgramacion(m) : '';
      html += `<div class="cuadro-partido ${esc(m.estado || '')}">
        ${prog ? `<div class="cuadro-prog">📅 ${esc(prog)}</div>` : ''}
        ${htmlLado(m, 'a')}${htmlLado(m, 'b')}
        <div class="cuadro-pie"><span>${key}</span>${estado}</div>
        ${opts.acciones ? opts.acciones(key, m) : ''}
      </div>`;
    }
    html += '</div></div>';
  }
  html += '</div></div>';
  return html;
}
