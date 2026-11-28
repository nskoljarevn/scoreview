import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getDatabase, ref, set, get, onValue, update, remove, push }
  from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";
import { nombreRonda, partidosJugables, updatesResultado, renderCuadro, inyectarCss,
         partidosProgramados, fechaCorta, textoProgramacion, votable, contarVotos }
  from "/cuadros.js";
import { getAuth, signInAnonymously, onAuthStateChanged }
  from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { calcularElo, rankingOrdenado } from "/elo.js";
import { nombreCompleto, asignarEtiquetas } from "/jugadores.js";

// ─── FIREBASE ────────────────────────────────────────────────────────────────
const firebaseConfig = {
  apiKey:            "AIzaSyB-W42UCKe0smu8hvquOmVl4fGdtBgBiWY",
  authDomain:        "scoreview-bfd7a.firebaseapp.com",
  databaseURL:       "https://scoreview-bfd7a-default-rtdb.firebaseio.com/",
  projectId:         "scoreview-bfd7a",
  storageBucket:     "scoreview-bfd7a.firebasestorage.app",
  messagingSenderId: "535821883948",
  appId:             "1:535821883948:web:da1d271013dfacee4bcf89"
};
const app = initializeApp(firebaseConfig);
const db  = getDatabase(app);

// ─── PINES ────────────────────────────────────────────────────────────────────
// PIN para acceder a la vista de árbitro (iniciar partidos)
const ARBITRO_PIN = "0000";   // ← cambiá por el PIN de árbitros del club
// PIN de administrador para borrar historial / nuevo día
const ADMIN_PIN   = "1234";   // ← cambiá por el PIN de admin del club

// ─── ESTADO LOCAL ─────────────────────────────────────────────────────────────
let state = {
  canchaId:        "",
  formato:         "",
  nombreA:         "",
  nombreB:         "",
  dia:             "",
  fase:            "",
  categoriaId:     "",
  campeonatoId:    "",
  cuadroPartido:   "",   // clave "R2-1" si el partido es del cuadro
  idsA:          {},   // { jugadorId: true } de /jugadores (vacío si texto libre)
  idsB:            {},
  historialPuntos: [],
  historialSets:   [],
};
let sirviendo = 'a';

// Cache del historial completo para los filtros
let historialCache = [];

// Catálogo de categorías { id: { nombre, modalidad, orden, activa } }
let categoriasCache = {};

// Catálogo de campeonatos { id: { nombre, estado, categorias, formato_partido, ... } }
let campeonatosCache = {};

// Estado del modo árbitro
let modoArbitro = false;
let canchaPendienteRetomar = '';
let configCanchaPendiente = null;

// ─── HELPERS ──────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);

function marcadorInicial() {
  return {
    sets_a: 0,
    sets_b: 0,
    juegos_a: 0,
    juegos_b: 0,
    puntos_a: "0",
    puntos_b: "0",
    sets_jugados: [],
    sacando: 'a'
  };
}
function esTiebreak(m, formato) {
  if (formato === '1_set_9') return m.juegos_a === 8 && m.juegos_b === 8;
  return m.juegos_a === 6 && m.juegos_b === 6;
}
function actualizarIndicadorSaque(sacando) {
  $('serve-a').style.display = sacando === 'a' ? 'block' : 'none';
  $('serve-b').style.display = sacando === 'b' ? 'block' : 'none';
}
function sumarServicio(m) {
  const actual = (m && (m.sacando === 'a' || m.sacando === 'b')) ? m.sacando : sirviendo;
  const siguiente = actual === 'a' ? 'b' : 'a';
  sirviendo = siguiente;
  if (m) m.sacando = siguiente;
  actualizarIndicadorSaque(siguiente);
}
function nombreConSaque(nombre, jugador, sacando) {
  const indicador = sacando === jugador ? '<span class="c-serve-indicator" title="Saca">🎾</span>' : '';
  return `${nombre} ${indicador}`;
}

function columnasSetsPorFormato(formato) {
  if (formato === '1_set_9') return 0;
  return 3;
}

function renderSetsEnLinea(m, jugador, totalColumnas) {
  const setsJugados = Array.isArray(m.sets_jugados) ? m.sets_jugados : [];
  if (totalColumnas <= 0) return '';
  let html = '';

  for (let i = 0; i < totalColumnas; i++) {
    const set = setsJugados[i];
    if (set) {
      const valor = jugador === 'a' ? set.a : set.b;
      html += `<span class="c-set-chip played" title="Set ${i + 1}">${valor}</span>`;
    } else {
      html += `<span class="c-set-chip pending" title="Set ${i + 1} por jugar">-</span>`;
    }
  }

  return html;
}

function resumenParcialesSets(m) {
  const setsJugados = Array.isArray(m.sets_jugados) ? m.sets_jugados : [];
  const previos = setsJugados.map((s, i) => `S${i + 1} ${s.a}-${s.b}`).join(' | ');

  if (previos) return previos;

  // Fallback para partidos en curso iniciados antes de tener sets_jugados.
  if ((m.sets_a + m.sets_b) > 0) return 'SETS CERRADOS SIN DETALLE';

  return 'SIN SETS CERRADOS';
}

function normalizarSetsJugados(m) {
  const desdeMarcador = Array.isArray(m?.sets_jugados) ? m.sets_jugados : [];
  const desdeState = Array.isArray(state.historialSets) ? state.historialSets : [];
  const base = desdeMarcador.length >= desdeState.length ? desdeMarcador : desdeState;
  m.sets_jugados = [...base];
  state.historialSets = [...m.sets_jugados];
}

function asegurarSaqueMarcador(m) {
  if (!m) return;
  if (m.sacando !== 'a' && m.sacando !== 'b') m.sacando = 'a';
  sirviendo = m.sacando;
  actualizarIndicadorSaque(m.sacando);
}

function limpiarIndicadorSaque() {
  $('serve-a').style.display = 'none';
  $('serve-b').style.display = 'none';
}
function renderSetBubbles(setsA, setsB, formato) {
  const max = formato === '5_sets' ? 5 : (formato === '3_sets' ? 3 : 1);
  ['a','b'].forEach(p => {
    const el = $(`sets-${p}-bubbles`);
    el.innerHTML = '';
    const val = p === 'a' ? setsA : setsB;
    for (let i = 0; i < max; i++) {
      const b = document.createElement('div');
      b.className = 'set-bubble' + (i < val ? '' : ' empty');
      b.textContent = i < val ? '✓' : '';
      el.appendChild(b);
    }
  });
}
// Fecha local en formato yyyy-mm-dd (para agrupar y filtrar resultados)
function fechaISO(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// Fecha de un partido del historial (los antiguos no tienen 'fecha')
function fechaPartido(p) {
  return p.fecha || (p.timestamp ? fechaISO(p.timestamp) : '');
}
function fechaLegible(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}
function nombreCategoria(p) {
  return categoriasCache[p.categoria_id]?.nombre || p.categoria || '';
}
function nombreCampeonato(p) {
  return campeonatosCache[p.campeonato_id]?.nombre || p.campeonato || '';
}

// ─── CAMPEONATOS ──────────────────────────────────────────────────────────────
let campeonatosIniciado = false;
function iniciarCampeonatos() {
  if (campeonatosIniciado) return;
  campeonatosIniciado = true;
  onValue(ref(db, 'campeonatos'), snap => {
    campeonatosCache = snap.val() || {};
    renderSelectCampeonato();
    actualizarBadgeTorneo();
    if (vistaCuadrosIniciada) renderSelectsVistaCuadros();
    renderProgramacion();
    renderSelectsVotos();
    actualizarFiltros();
    aplicarFiltros();
  });
}

function campeonatosOrdenados() {
  return Object.entries(campeonatosCache)
    .map(([id, c]) => ({ id, ...c }))
    .sort((a, b) => String(b.fecha_inicio || '').localeCompare(String(a.fecha_inicio || ''))
      || String(a.nombre).localeCompare(String(b.nombre), 'es'));
}

// En el setup solo se ofrecen los campeonatos "en curso"
function renderSelectCampeonato() {
  const sel = $('select-campeonato');
  if (!sel) return;
  const actual = sel.value;
  sel.innerHTML = '<option value="">Partido libre (sin campeonato)</option>' +
    campeonatosOrdenados()
      .filter(c => c.estado === 'en_curso')
      .map(c => `<option value="${c.id}">${c.nombre}</option>`)
      .join('');
  sel.value = campeonatosCache[actual]?.estado === 'en_curso' ? actual : '';
  renderSelectCategoria();
}

// Al elegir campeonato: limitar categorías a las suyas y sugerir su formato
function alCambiarCampeonato() {
  const camp = campeonatosCache[$('select-campeonato').value];
  if (camp?.formato_partido) $('select-formato').value = camp.formato_partido;
  renderSelectCategoria();
}

// ─── CUADRO EN EL SETUP DEL ÁRBITRO ───────────────────────────────────────────
let cuadroSetup = null;        // cuadro de la categoría/campeonato elegidos
let cuadroSetupPath = '';
let cuadroSetupUnsub = null;

function escucharCuadroSetup() {
  const camp = $('select-campeonato')?.value, cat = $('select-categoria')?.value;
  const path = camp && cat ? `cuadros/${camp}/${cat}` : '';
  if (path === cuadroSetupPath) return;
  if (cuadroSetupUnsub) { cuadroSetupUnsub(); cuadroSetupUnsub = null; }
  cuadroSetupPath = path;
  cuadroSetup = null;
  renderSelectCuadroPartido();
  if (path) cuadroSetupUnsub = onValue(ref(db, path), snap => {
    cuadroSetup = snap.val();
    renderSelectCuadroPartido();
  });
}

function renderSelectCuadroPartido() {
  const campo = $('campo-cuadro'), sel = $('select-cuadro-partido');
  if (!campo) return;
  const jugables = cuadroSetup ? partidosJugables(cuadroSetup) : [];
  campo.style.display = cuadroSetup?.partidos ? 'block' : 'none';
  const actual = sel.value;
  sel.innerHTML = '<option value="">Fuera del cuadro (cargar jugadores a mano)</option>' +
    jugables.map(m => {
      const enJuego = m.estado === 'en_juego' ? ` · EN JUEGO ${String(m.cancha || '').replace('_', ' ').toUpperCase()}` : '';
      const prog = textoProgramacion(m);
      return `<option value="${m.key}">${prog ? prog + ' · ' : ''}${nombreRonda(cuadroSetup.tamano, m.ronda)} · ${m.a.nombre} vs ${m.b.nombre}${enJuego}</option>`;
    }).join('');
  sel.value = jugables.some(m => m.key === actual) ? actual : '';
  aplicarPartidoCuadro();
}

// Al elegir un partido del cuadro, se completan y bloquean los nombres
function aplicarPartidoCuadro() {
  const m = cuadroSetup?.partidos?.[$('select-cuadro-partido').value];
  const inputs = ['nombre-a', 'nombre-a2', 'nombre-b', 'nombre-b2'].map(id => $(id));
  if (m) {
    const [a1, a2] = m.a.nombre.split(' / ');
    const [b1, b2] = m.b.nombre.split(' / ');
    $('nombre-a').value = a1 || ''; $('nombre-a2').value = a2 || '';
    $('nombre-b').value = b1 || ''; $('nombre-b2').value = b2 || '';
    inputs.forEach(i => { i.disabled = true; });
    ['a', 'b'].forEach(lado => {
      const ok = Object.keys(m[lado].ids || {}).length > 0;
      $('hint-' + lado).textContent = ok ? '✓ DEL CUADRO · EN BASE' : 'DEL CUADRO · TEXTO LIBRE';
      $('hint-' + lado).className = 'jugador-hint' + (ok ? ' ok' : '');
    });
    actualizarOpcionesSaque();
  } else if (inputs[0].disabled) {
    inputs.forEach(i => { i.disabled = false; i.value = ''; });
    ['a', 'b'].forEach(actualizarHint);
  }
}

// ─── VISTA RANKING (ELO) ──────────────────────────────────────────────────────
let rankingIniciado = false;
let rankingModalidad = 'singles';
let configEloCache = null;

function iniciarRanking() {
  iniciarMonitor();       // trae /historial a historialCache
  iniciarCategorias();
  iniciarJugadores();
  if (!rankingIniciado) {
    rankingIniciado = true;
    onValue(ref(db, 'config/elo'), snap => { configEloCache = snap.val(); renderRanking(); });
    document.querySelectorAll('.rk-mod').forEach(b => b.addEventListener('click', () => {
      rankingModalidad = b.dataset.mod;
      document.querySelectorAll('.rk-mod').forEach(x => x.classList.toggle('active', x === b));
      renderSelectRankingCat();
      renderRanking();
    }));
    $('ranking-sel-cat').addEventListener('change', renderRanking);
  }
  renderSelectRankingCat();
  renderRanking();
}

// Categorías de la modalidad elegida (para ver el ELO solo con partidos de esa categoría)
function renderSelectRankingCat() {
  const sel = $('ranking-sel-cat');
  if (!sel) return;
  const actual = sel.value;
  const cats = categoriasOrdenadas().filter(c => (c.modalidad || 'singles') === rankingModalidad);
  sel.innerHTML = '<option value="">Todas las categorías</option>' +
    cats.map(c => `<option value="${c.id}">${c.nombre}</option>`).join('');
  if (cats.some(c => c.id === actual)) sel.value = actual;
}

function renderRanking() {
  if (!rankingIniciado || !$('view-ranking').classList.contains('active')) return;
  const cat = $('ranking-sel-cat').value;
  // ELO general de la modalidad; con categoría elegida solo se muestran sus jugadores
  const res = calcularElo(historialCache, configEloCache, { categorias: categoriasCache });
  const enCat = cat ? (res.participacion[rankingModalidad][cat] || new Set()) : null;
  const filas = rankingOrdenado(res[rankingModalidad]).filter(f => !enCat || enCat.has(f.id));
  const cont = $('ranking-tabla');
  const mod = rankingModalidad === 'dobles' ? 'dobles' : 'singles';
  $('ranking-nota').textContent = cat
    ? `ELO general de ${mod} · jugadores que jugaron en ${categoriasCache[cat]?.nombre || 'esta categoría'}`
    : `ELO general de ${mod} · solo partidos con jugadores de la base en ambos lados`;
  if (!filas.length) {
    cont.innerHTML = '<div class="lista-vacia">AÚN NO HAY PARTIDOS QUE CUENTEN PARA ESTE RANKING</div>';
    return;
  }
  const porId = Object.fromEntries(jugadoresCache.map(j => [j.id, j]));
  const escH = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  cont.innerHTML = `<table class="rk-tabla">
    <thead><tr>
      <th class="izq">#</th><th class="izq">JUGADOR</th><th>ELO</th><th>PJ</th><th>PG</th><th class="rk-col-pct">%</th>
    </tr></thead>
    <tbody>${filas.map((f, i) => {
      const j = porId[f.id];
      const nombre = j ? nombreCompleto(j) : '(jugador eliminado)';
      return `<tr class="${i < 3 ? 'rk-top' : ''}">
        <td class="izq rk-pos">${i + 1}</td>
        <td class="izq"><div class="rk-nombre">${escH(nombre)}</div>${j?.club ? `<div class="rk-club">${escH(j.club)}</div>` : ''}</td>
        <td class="rk-rating">${f.rating}</td>
        <td>${f.pj}</td>
        <td>${f.pg}</td>
        <td class="rk-col-pct">${Math.round(100 * f.pg / f.pj)}%</td>
      </tr>`;
    }).join('')}</tbody>
  </table>`;
}

// ─── VISTA PÚBLICA DE CUADROS ─────────────────────────────────────────────────
let vistaCuadrosIniciada = false;
let vistaCuadroUnsub = null;
let vistaCuadroPath = '';

function iniciarVistaCuadros() {
  inyectarCss();
  iniciarCategorias();
  iniciarCampeonatos();
  renderSelectsVistaCuadros();
  if (vistaCuadrosIniciada) return;
  vistaCuadrosIniciada = true;
  $('cuadro-sel-camp').addEventListener('change', renderSelectsVistaCuadros);
  $('cuadro-sel-cat').addEventListener('change', escucharVistaCuadro);
}

function renderSelectsVistaCuadros() {
  const selCamp = $('cuadro-sel-camp'), selCat = $('cuadro-sel-cat');
  if (!selCamp) return;
  const camps = campeonatosOrdenados().filter(c => c.estado !== 'borrador');
  const actualCamp = selCamp.value;
  selCamp.innerHTML = camps.length
    ? camps.map(c => `<option value="${c.id}">${c.nombre}${c.estado === 'finalizado' ? ' (finalizado)' : ''}</option>`).join('')
    : '<option value="">Sin campeonatos</option>';
  if (camps.some(c => c.id === actualCamp)) selCamp.value = actualCamp;

  const camp = campeonatosCache[selCamp.value];
  const cats = categoriasOrdenadas().filter(c => camp?.categorias?.[c.id]);
  const actualCat = selCat.value;
  selCat.innerHTML = cats.length
    ? cats.map(c => `<option value="${c.id}">${c.nombre}</option>`).join('')
    : '<option value="">Sin categorías</option>';
  if (cats.some(c => c.id === actualCat)) selCat.value = actualCat;
  escucharVistaCuadro();
}

function escucharVistaCuadro() {
  const camp = $('cuadro-sel-camp').value, cat = $('cuadro-sel-cat').value;
  const path = camp && cat ? `cuadros/${camp}/${cat}` : '';
  if (path === vistaCuadroPath) return;
  if (vistaCuadroUnsub) { vistaCuadroUnsub(); vistaCuadroUnsub = null; }
  vistaCuadroPath = path;
  if (!path) { $('cuadro-vista').innerHTML = '<div class="lista-vacia">ELEGÍ UN CAMPEONATO</div>'; return; }
  vistaCuadroUnsub = onValue(ref(db, path), snap => {
    $('cuadro-vista').innerHTML = renderCuadro(snap.val());
  });
}

// ─── VISTA PÚBLICA DE PROGRAMACIÓN ────────────────────────────────────────────
// Lista los partidos de cuadros con fecha asignada, agrupados por día.
let programacionIniciada = false;
let cuadrosCache = {};

function iniciarProgramacion() {
  iniciarCategorias();
  iniciarCampeonatos();
  if (!programacionIniciada) {
    programacionIniciada = true;
    onValue(ref(db, 'cuadros'), snap => { cuadrosCache = snap.val() || {}; renderProgramacion(); });
    $('prog-sel-camp').addEventListener('change', renderProgramacion);
    $('prog-sel-fecha').addEventListener('change', renderProgramacion);
  }
  renderProgramacion();
}

function renderProgramacion() {
  if (!programacionIniciada) return;
  const escH = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Selector de campeonato (sin borradores)
  const selCamp = $('prog-sel-camp');
  const camps = campeonatosOrdenados().filter(c => c.estado !== 'borrador');
  const actual = selCamp.value;
  selCamp.innerHTML = '<option value="">Todos los campeonatos</option>' +
    camps.map(c => `<option value="${c.id}">${escH(c.nombre)}${c.estado === 'finalizado' ? ' (finalizado)' : ''}</option>`).join('');
  if (camps.some(c => c.id === actual)) selCamp.value = actual;

  const campFiltro = selCamp.value;
  const soloProximos = $('prog-sel-fecha').value === 'proximos';
  const hoy = fechaISO();

  const items = [];
  Object.entries(cuadrosCache).forEach(([campId, porCat]) => {
    const camp = campeonatosCache[campId];
    if (!camp || camp.estado === 'borrador') return;
    if (campFiltro && campId !== campFiltro) return;
    Object.entries(porCat || {}).forEach(([catId, cuadro]) => {
      partidosProgramados(cuadro).forEach(m => {
        if (soloProximos && m.fecha < hoy) return;
        items.push({ ...m, camp, cat: categoriasCache[catId], tamano: cuadro.tamano });
      });
    });
  });
  items.sort((x, y) => (x.fecha + (x.hora || '99:99')).localeCompare(y.fecha + (y.hora || '99:99'))
    || String(x.cat?.nombre || '').localeCompare(String(y.cat?.nombre || ''), 'es'));

  const cont = $('prog-lista');
  if (!items.length) {
    cont.innerHTML = `<div class="lista-vacia">${soloProximos ? 'NO HAY PARTIDOS PROGRAMADOS PRÓXIMAMENTE' : 'NO HAY PARTIDOS PROGRAMADOS'}</div>`;
    return;
  }
  const lado = l => l?.nombre ? escH(l.nombre) : '<i>Por definir</i>';
  let html = '', diaActual = '';
  items.forEach(m => {
    if (m.fecha !== diaActual) {
      diaActual = m.fecha;
      html += `<div class="prog-dia">${fechaCorta(m.fecha)}${m.fecha === hoy ? '<small>HOY</small>' : ''}</div>`;
    }
    let estado = '';
    if (m.estado === 'en_juego') estado = `<div class="prog-estado vivo">● EN JUEGO${m.cancha ? ' · ' + escH(m.cancha.replace('_', ' ').toUpperCase()) : ''}</div>`;
    else if (m.estado === 'terminado') estado = `<div class="prog-estado">FINALIZADO</div>`;
    const meta = [campFiltro ? '' : m.camp.nombre, m.cat?.nombre, nombreRonda(m.tamano, m.ronda)].filter(Boolean).map(escH).join(' · ');
    html += `<div class="prog-item ${escH(m.estado || '')}">
      <div class="prog-hora">${escH(m.hora || '—')}</div>
      <div><div class="prog-meta">${meta}</div><div class="prog-vs">${lado(m.a)}<span class="x">vs</span>${lado(m.b)}</div></div>
      ${estado}
    </div>`;
  });
  cont.innerHTML = html;
}

// ─── VISTA PÚBLICA DE VOTACIÓN (pronósticos) ──────────────────────────────────
// Cada navegador vota con un uid de Firebase Anonymous Auth: las reglas guardan un
// voto por uid y partido en /votos/{camp}/{cat}/{key}/{uid}, así que no se duplica.
// El voto se puede cambiar mientras el partido esté "pendiente".
let votosIniciado = false;
let votosUid = null;
let votosAuthError = '';
let votosCampPath = '';
let votosUnsubs = [];
let votosCuadros = {};   // { catId: cuadro } del campeonato elegido
let votosData = {};      // { catId: { key: { uid: "a"|"b" } } }
let votosMsg = '';

function iniciarVotos() {
  iniciarCategorias();
  iniciarCampeonatos();
  if (!votosIniciado) {
    votosIniciado = true;
    // Login anónimo diferido: solo quien entra a esta pestaña crea un usuario anónimo
    const auth = getAuth(app);
    onAuthStateChanged(auth, u => { votosUid = u?.uid || null; renderVotos(); });
    signInAnonymously(auth).catch(err => {
      console.error('signInAnonymously', err);
      const motivos = {
        'auth/operation-not-allowed': 'falta activar el acceso anónimo en Firebase',
        'auth/network-request-failed': 'sin conexión con Firebase; revisa internet o el bloqueador de anuncios',
        'auth/web-storage-unsupported': 'el navegador bloquea el almacenamiento (modo privado o bloqueo de cookies)',
        'auth/internal-error': 'error interno; prueba con otro navegador',
      };
      votosAuthError = `VOTACIÓN NO DISPONIBLE: ${motivos[err.code] || 'error al identificar el dispositivo'} (${err.code || err.message})`;
      renderVotos();
    });
    $('votos-sel-camp').addEventListener('change', () => { votosMsg = ''; escucharVotos(); });
    $('votos-sel-cat').addEventListener('change', () => { votosMsg = ''; renderVotos(); });
    $('votos-lista').addEventListener('click', e => {
      const btn = e.target.closest('button[data-voto]');
      if (btn && !btn.disabled) votar(btn.dataset.cat, btn.dataset.key, btn.dataset.voto);
    });
  }
  renderSelectsVotos();
}

function renderSelectsVotos() {
  if (!votosIniciado) return;
  const escH = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const selCamp = $('votos-sel-camp'), selCat = $('votos-sel-cat');
  const camps = campeonatosOrdenados().filter(c => c.estado === 'en_curso');
  const actualCamp = selCamp.value;
  selCamp.innerHTML = camps.length
    ? camps.map(c => `<option value="${c.id}">${escH(c.nombre)}</option>`).join('')
    : '<option value="">Sin campeonatos en curso</option>';
  if (camps.some(c => c.id === actualCamp)) selCamp.value = actualCamp;

  const camp = campeonatosCache[selCamp.value];
  const cats = categoriasOrdenadas().filter(c => camp?.categorias?.[c.id]);
  const actualCat = selCat.value;
  selCat.innerHTML = '<option value="">Todas las categorías</option>' +
    cats.map(c => `<option value="${c.id}">${escH(c.nombre)}</option>`).join('');
  if (cats.some(c => c.id === actualCat)) selCat.value = actualCat;
  escucharVotos();
}

function escucharVotos() {
  const camp = $('votos-sel-camp').value;
  if (camp === votosCampPath) { renderVotos(); return; }
  votosUnsubs.forEach(u => u());
  votosUnsubs = [];
  votosCampPath = camp;
  votosCuadros = {}; votosData = {};
  if (camp) {
    votosUnsubs.push(onValue(ref(db, `cuadros/${camp}`), snap => { votosCuadros = snap.val() || {}; renderVotos(); }));
    votosUnsubs.push(onValue(ref(db, `votos/${camp}`), snap => { votosData = snap.val() || {}; renderVotos(); }));
  }
  renderVotos();
}

async function votar(catId, key, lado) {
  if (!votosUid || !votosCampPath) return;
  const r = ref(db, `votos/${votosCampPath}/${catId}/${key}/${votosUid}`);
  const actual = votosData?.[catId]?.[key]?.[votosUid];
  try {
    if (actual === lado) await remove(r);      // tocar el mismo lado retira el voto
    else await set(r, lado);
    votosMsg = '';
  } catch (err) {
    console.error('votar', err);
    const m = votosCuadros?.[catId]?.partidos?.[key];
    const denegado = String(err.code || err.message).toUpperCase().includes('PERMISSION');
    if (denegado && m && !votable(m)) votosMsg = 'LA VOTACIÓN DE ESTE PARTIDO YA CERRÓ';
    else if (denegado) votosMsg = 'FIREBASE RECHAZÓ EL VOTO: revisa que la fecha y hora del teléfono sean automáticas y recarga la página';
    else votosMsg = `NO SE PUDO GUARDAR EL VOTO (${err.code || err.message})`;
    renderVotos();
  }
}

function renderVotos() {
  if (!votosIniciado) return;
  const escH = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const cont = $('votos-lista');
  if (!votosCampPath) { cont.innerHTML = '<div class="lista-vacia">NO HAY CAMPEONATOS EN CURSO</div>'; return; }

  const catFiltro = $('votos-sel-cat').value;
  const abiertos = [], jugados = [];
  categoriasOrdenadas().forEach(cat => {
    if (catFiltro && cat.id !== catFiltro) return;
    const cuadro = votosCuadros[cat.id];
    if (!cuadro?.partidos) return;
    const extra = m => ({ ...m, catId: cat.id, cat, tamano: cuadro.tamano, votos: votosData?.[cat.id]?.[m.key] });
    partidosJugables(cuadro).forEach(m => abiertos.push(extra(m)));
    Object.entries(cuadro.partidos)
      .map(([key, m]) => extra({ key, ...m }))
      .filter(m => m.estado === 'terminado' && m.walkover !== 'bye' && contarVotos(m.votos).total)
      .forEach(m => jugados.push(m));
  });
  // Ordenar los abiertos por programación entre categorías (partidosJugables ya ordena dentro de cada una)
  const prog = m => m.fecha ? m.fecha + ' ' + (m.hora || '99:99') : '~';
  abiertos.sort((x, y) => prog(x).localeCompare(prog(y)) || x.ronda - y.ronda);
  jugados.sort((x, y) => y.ronda - x.ronda || x.pos - y.pos);

  const tarjeta = m => {
    const c = contarVotos(m.votos);
    const mio = votosUid ? m.votos?.[votosUid] : null;
    const abierto = votable(m) && votosUid && !votosAuthError;
    const verPct = c.total > 0;
    // Pronóstico del público: el lado con más votos
    let pron = '';
    if (!c.total) pron = '<div class="voto-pron vacio">SIN VOTOS AÚN · SÉ EL PRIMERO EN PRONOSTICAR</div>';
    else if (c.a === c.b) pron = `<div class="voto-pron">PRONÓSTICO: EMPATE TÉCNICO · 50% / 50%</div>`;
    else {
      const fav = c.a > c.b ? 'a' : 'b', pctFav = fav === 'a' ? c.pctA : c.pctB;
      const acierto = m.ganador ? (m.ganador === fav ? ' · <span class="ok">✔ ACERTÓ</span>' : ' · <span class="ko">✘ FALLÓ</span>') : '';
      pron = `<div class="voto-pron">PRONÓSTICO: <b>${escH(m[fav].nombre)}</b> · ${pctFav}%${acierto}</div>`;
    }
    const meta = [m.cat?.nombre, nombreRonda(m.tamano, m.ronda), textoProgramacion(m) && '📅 ' + textoProgramacion(m)]
      .filter(Boolean).map(escH).join(' · ');
    let estado = '';
    if (m.estado === 'en_juego') estado = `<span class="vivo">VOTACIÓN CERRADA · ● EN JUEGO</span>`;
    else if (m.estado === 'terminado') estado = 'FINALIZADO';
    else if (!mio && abierto) estado = 'TOCA A QUIEN CREES QUE GANA';
    else if (mio) estado = 'TU VOTO · TOCA DE NUEVO PARA QUITARLO';
    const lado = l => {
      const pct = l === 'a' ? c.pctA : c.pctB, n = c[l];
      const cls = [mio === l ? 'elegido' : '', m.ganador === l ? 'gano' : ''].join(' ');
      return `<button class="voto-btn ${cls}" data-cat="${escH(m.catId)}" data-key="${escH(m.key)}" data-voto="${l}" ${abierto ? '' : 'disabled'}>
        <span class="voto-nombre">${m.ganador === l ? '✔ ' : ''}${escH(m[l].nombre)}</span>
        ${verPct ? `<span class="voto-barra"><span style="width:${pct}%"></span></span>
          <span class="voto-pct">${pct}% · ${n} ${n === 1 ? 'voto' : 'votos'}</span>` : ''}
      </button>`;
    };
    return `<div class="voto-item ${escH(m.estado || '')}">
      <div class="prog-meta">${meta}</div>
      ${pron}
      <div class="voto-lados">${lado('a')}<span class="voto-vs">vs</span>${lado('b')}</div>
      <div class="voto-pie"><span>${estado}</span><span>${c.total} ${c.total === 1 ? 'VOTO' : 'VOTOS'}</span></div>
    </div>`;
  };

  let html = '';
  if (votosAuthError) html += `<div class="voto-aviso">${escH(votosAuthError)}</div>`;
  else if (!votosUid) html += `<div class="voto-aviso">CONECTANDO PARA PODER VOTAR… si este aviso no desaparece, el navegador está bloqueando a Firebase</div>`;
  else if (votosMsg) html += `<div class="voto-aviso">${escH(votosMsg)}</div>`;
  html += abiertos.length
    ? abiertos.map(tarjeta).join('')
    : '<div class="lista-vacia">NO HAY PARTIDOS POR JUGAR CON AMBOS JUGADORES DEFINIDOS</div>';
  if (jugados.length) {
    const aciertos = jugados.reduce((s, m) => s + (contarVotos(m.votos)[m.ganador] || 0), 0);
    const total = jugados.reduce((s, m) => s + contarVotos(m.votos).total, 0);
    const abiertoDet = $('votos-jugados')?.open ? 'open' : '';
    html += `<details class="voto-jugados" id="votos-jugados" ${abiertoDet}>
      <summary>YA JUGADOS · ${jugados.length} · ${Math.round(aciertos * 100 / total)}% DE ACIERTOS</summary>
      ${jugados.map(tarjeta).join('')}
    </details>`;
  }
  cont.innerHTML = html;
}

// ─── CATEGORÍAS ───────────────────────────────────────────────────────────────
let categoriasIniciado = false;
function iniciarCategorias() {
  if (categoriasIniciado) return;
  categoriasIniciado = true;
  onValue(ref(db, 'categorias'), snap => {
    categoriasCache = snap.val() || {};
    renderSelectCategoria();
    refrescarEtiquetasJugadores();
    if (rankingIniciado) { renderSelectRankingCat(); renderRanking(); }
    if (vistaCuadrosIniciada) renderSelectsVistaCuadros();
    renderProgramacion();
    renderSelectsVotos();
    actualizarFiltros();
    aplicarFiltros();
  });
}

function categoriasOrdenadas() {
  return Object.entries(categoriasCache)
    .map(([id, c]) => ({ id, ...c }))
    .sort((a, b) => (a.orden ?? 999) - (b.orden ?? 999)
      || String(a.nombre).localeCompare(String(b.nombre), 'es'));
}

function renderSelectCategoria() {
  const sel = $('select-categoria');
  if (!sel) return;
  const actual = sel.value;
  // Si hay campeonato elegido y tiene categorías, solo se muestran esas
  const camp = campeonatosCache[$('select-campeonato')?.value];
  const delCamp = camp?.categorias ? camp.categorias : null;
  const opciones = categoriasOrdenadas()
    .filter(c => delCamp ? delCamp[c.id] : c.activa !== false);
  sel.innerHTML = '<option value="">Sin categoría</option>' +
    opciones
      .map(c => `<option value="${c.id}">${c.nombre}${c.modalidad === 'dobles' ? ' (dobles)' : ''}</option>`)
      .join('');
  if (opciones.some(c => c.id === actual)) sel.value = actual;
  else if (delCamp && opciones.length === 1) sel.value = opciones[0].id;
  actualizarModalidadSetup();
  escucharCuadroSetup();
}

// ─── JUGADORES (autocompletado en el setup) ──────────────────────────────────
let jugadoresCache = [];   // [{ id, nombre, apellidos, club, etiqueta }]
let jugadoresIniciado = false;

function normTxt(s) {
  return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

function iniciarJugadores() {
  if (jugadoresIniciado) return;
  jugadoresIniciado = true;

  onValue(ref(db, 'jugadores'), snap => {
    const data = snap.val() || {};
    const lista = Object.entries(data).map(([id, j]) => ({
      id, nombre: j.nombre || '', apellidos: j.apellidos || '', club: j.club || '',
      categoria_id: j.categoria_id || ''
    }));
    lista.sort((a, b) => normTxt(a.apellidos).localeCompare(normTxt(b.apellidos), 'es')
      || normTxt(a.nombre).localeCompare(normTxt(b.nombre), 'es'));
    jugadoresCache = lista;
    refrescarEtiquetasJugadores();
    renderRanking();
  });

  ['nombre-a', 'nombre-a2', 'nombre-b', 'nombre-b2'].forEach(id =>
    $(id).addEventListener('input', () => actualizarHint(id.includes('-a') ? 'a' : 'b')));
  $('select-categoria').addEventListener('change', () => { actualizarModalidadSetup(); escucharCuadroSetup(); });
  $('select-campeonato').addEventListener('change', () => { alCambiarCampeonato(); escucharCuadroSetup(); });
  $('select-cuadro-partido').addEventListener('change', aplicarPartidoCuadro);
}

// Etiquetas únicas del autocompletado (dependen también de las categorías, para desempatar)
function refrescarEtiquetasJugadores() {
  if (!jugadoresCache.length) return;
  asignarEtiquetas(jugadoresCache, id => categoriasCache[id]?.nombre || '');
  const escA = s => String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  $('dl-jugadores').innerHTML = jugadoresCache
    .map(j => `<option value="${escA(j.etiqueta)}">${escA(j.club)}</option>`)
    .join('');
  ['a', 'b'].forEach(actualizarHint);
}

// Devuelve el jugador de la base si el texto coincide exactamente con su etiqueta
function resolverJugador(texto) {
  const t = normTxt(texto);
  if (!t) return null;
  return jugadoresCache.find(j => normTxt(j.etiqueta) === t) || null;
}

function esDoblesSetup() {
  return categoriasCache[$('select-categoria')?.value]?.modalidad === 'dobles';
}

function inputsLado(lado) {
  const ids = esDoblesSetup() ? [`nombre-${lado}`, `nombre-${lado}2`] : [`nombre-${lado}`];
  return ids.map(id => $(id));
}

// Etiquetas del selector "Saca primero" con los nombres cargados
function actualizarOpcionesSaque() {
  ['a', 'b'].forEach(lado => {
    const el = $('saque-label-' + lado);
    if (!el) return;
    const nombres = inputsLado(lado).map(i => i.value.trim()).filter(Boolean);
    const porDefecto = (esDoblesSetup() ? 'Pareja ' : 'Jugador ') + lado.toUpperCase();
    el.textContent = '🎾 ' + (nombres.length ? nombres.join(' / ') : porDefecto);
  });
}

function saqueInicialSetup() {
  return $('saque-inicial-b')?.checked ? 'b' : 'a';
}

function actualizarHint(lado) {
  actualizarOpcionesSaque();
  const el = $('hint-' + lado);
  if (!el) return;
  const textos = inputsLado(lado).map(i => i.value.trim()).filter(Boolean);
  if (textos.length === 0) { el.textContent = ''; el.className = 'jugador-hint'; return; }
  const enBase = textos.filter(t => resolverJugador(t)).length;
  if (enBase === textos.length) {
    el.textContent = '✓ EN BASE DE JUGADORES';
    el.className = 'jugador-hint ok';
  } else {
    el.textContent = 'TEXTO LIBRE · NO SUMA RANKING';
    el.className = 'jugador-hint';
  }
}

function actualizarModalidadSetup() {
  const dobles = esDoblesSetup();
  ['a', 'b'].forEach(lado => {
    const pareja = $(`nombre-${lado}2`);
    if (!pareja) return;
    pareja.style.display = dobles ? 'block' : 'none';
    $(`label-lado-${lado}`).textContent = (dobles ? 'Pareja ' : 'Jugador ') + lado.toUpperCase();
    actualizarHint(lado);
  });
}

// Lee un lado del formulario → { nombre: "Juan Pérez / Pedro Soto", ids: { id: true } }
function leerLado(lado, porDefecto) {
  const nombres = [];
  const ids = {};
  let repetido = false;
  inputsLado(lado).forEach(input => {
    const texto = input.value.trim();
    if (!texto) return;
    const j = resolverJugador(texto);
    if (j) {
      if (ids[j.id]) repetido = true;
      ids[j.id] = true;
      nombres.push(nombreCompleto(j));
    } else nombres.push(texto);
  });
  return { nombre: nombres.join(' / ') || porDefecto, ids, repetido };
}

// Etiqueta corta para los botones del árbitro: "JUAN" o "JUAN / PEDRO"
function etiquetaCorta(nombre) {
  return String(nombre || '').split(' / ').map(n => n.split(' ')[0]).join(' / ').toUpperCase();
}

function horaActual() {
  return new Date().toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' });
}

// ─── NAVEGACIÓN ───────────────────────────────────────────────────────────────
window.switchView = function(vista, btn) {
  if (vista === 'arbitro') {
    // Nunca entrar directo a árbitro sin PIN válido.
    window.pedirPinArbitro();
    return;
  }

  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  $('view-' + vista).classList.add('active');
  if (btn) btn.classList.add('active');
  if (vista === 'monitor') iniciarMonitor();
  if (vista === 'cuadros') iniciarVistaCuadros();
  if (vista === 'programacion') iniciarProgramacion();
  if (vista === 'votos') iniciarVotos();
  if (vista === 'ranking') iniciarRanking();
};

function activarVistaMonitor() {
  modoArbitro = false;
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  $('view-monitor').classList.add('active');
  document.querySelectorAll('.tab-btn').forEach(b => {
    if (b.textContent.trim() === 'MONITOR') b.classList.add('active');
  });
  iniciarMonitor();
}

// ─── SELECTOR DE CANCHA ───────────────────────────────────────────────────────
// Estado de las canchas en tiempo real (para el selector)
let estadoCanchas = {};
let selectorIniciado = false;

function iniciarSelectorCancha() {
  // Mostrar selector, ocultar setup y match
  $('cancha-selector').style.display = 'block';
  $('setup-panel').style.display     = 'none';
  $('match-panel').style.display     = 'none';

  if (selectorIniciado) return;
  selectorIniciado = true;
  iniciarCategorias();
  iniciarCampeonatos();
  iniciarJugadores();

  // Escuchar estado de cada cancha en tiempo real
  CANCHAS.forEach(id => {
    onValue(ref(db, `canchas/${id}/config`), snap => {
      const cfg = snap.val();
      estadoCanchas[id] = cfg;
      actualizarBotonCancha(id, cfg);
    });
  });
}

function actualizarBotonCancha(canchaId, cfg) {
  const btn      = $('btn-sel-' + canchaId);
  const estadoEl = $('sel-estado-' + canchaId);
  const playersEl = $('sel-players-' + canchaId);
  if (!btn) return;

  const activo = cfg?.partido_activo;
  const esMiCancha = state.canchaId === canchaId;

  btn.className = 'btn-cancha ' + (activo ? (esMiCancha ? 'mi-cancha' : 'ocupada') : 'libre');
  // Se deja habilitado para permitir desbloqueo forzado con PIN.
  btn.disabled  = false;

  if (activo) {
    estadoEl.textContent  = esMiCancha ? 'MI PARTIDO' : 'EN JUEGO · TOCAR PARA DESBLOQUEAR';
    playersEl.textContent = cfg.nombre_a && cfg.nombre_b ? `${cfg.nombre_a} vs ${cfg.nombre_b}` : '';
  } else {
    estadoEl.textContent  = 'LIBRE';
    playersEl.textContent = '';
  }
}

window.seleccionarCancha = function(canchaId) {
  const cfg    = estadoCanchas[canchaId];
  const activo = cfg?.partido_activo;

  // Estamos en modo árbitro (vista de selección de cancha)
  if (modoArbitro) {
    // Si hay partido activo
    if (activo) {
      // Mostrar diálogo de retomar o crear nuevo
      mostrarDialogoRetomar(canchaId, cfg);
      return;
    }
    // Cancha libre → mostrar formulario
    state.canchaId = canchaId;
    $('cancha-selector').style.display  = 'none';
    $('setup-panel').style.display      = 'block';
    $('setup-cancha-titulo').textContent = canchaId.replace('_', ' ').toUpperCase();
    $('aviso-ocupada').style.display    = 'none';
    $('select-cancha').value = canchaId;
    return;
  }

  // Código original para cuando NO estamos en modo árbitro (admin, etc.)
  // Si hay partido activo y es de OTRO árbitro → permitir desbloqueo con PIN admin
  if (activo && state.canchaId !== canchaId) {
    const confirmar = confirm(
      `${canchaId.replace('_', ' ').toUpperCase()} ya está en juego.\n\n` +
      'Si quedó tomada por otro árbitro, podés desbloquearla con PIN de administrador.'
    );
    if (!confirmar) return;
    pedirPinDesbloqueoCancha(canchaId);
    return;
  }

  // Si hay partido activo y es ESTE árbitro → reconectar
  if (activo && state.canchaId === canchaId) {
    reconectarPartido(canchaId, cfg);
    return;
  }

  // Si hay partido activo pero este árbitro no tiene cancha asignada
  // (otro árbitro ocupa esta cancha) → bloqueado
  if (activo) return;

  // Cancha libre → mostrar formulario
  state.canchaId = canchaId;
  $('cancha-selector').style.display  = 'none';
  $('setup-panel').style.display      = 'block';
  $('setup-cancha-titulo').textContent = canchaId.replace('_', ' ').toUpperCase();
  $('aviso-ocupada').style.display    = 'none';

  // Pre-seleccionar la cancha en el select oculto (por compatibilidad)
  $('select-cancha').value = canchaId;
};

async function desbloquearCancha(canchaId) {
  if (!canchaId) return;
  try {
    await update(ref(db, `canchas/${canchaId}`), {
      config: {
        nombre_a: '',
        nombre_b: '',
        formato: '3_sets',
        partido_activo: false,
        dia: '',
        fase: ''
      },
      marcador: marcadorInicial()
    });
    state.canchaId = '';
    alert(`${canchaId.replace('_', ' ').toUpperCase()} desbloqueada. Ya podés iniciar un nuevo partido.`);
  } catch (e) {
    alert('No se pudo desbloquear la cancha: ' + e.message);
  }
}

// Reconectar árbitro a su partido en curso
async function reconectarPartido(canchaId, cfg) {
  const snap = await get(ref(db, `canchas/${canchaId}/marcador`));
  const m    = snap.val();
  if (!m) return;

  // Restaurar state
  state.canchaId = canchaId;
  state.formato  = cfg.formato;
  state.nombreA  = cfg.nombre_a;
  state.nombreB  = cfg.nombre_b;
  state.dia      = cfg.dia  || '';
  state.fase     = cfg.fase || '';
  state.categoriaId = cfg.categoria_id || '';
  state.campeonatoId = cfg.campeonato_id || '';
  state.cuadroPartido = cfg.cuadro_partido || '';
  state.idsA = cfg.ids_a || {};
  state.idsB = cfg.ids_b || {};
  state.historialSets   = Array.isArray(m.sets_jugados) ? [...m.sets_jugados] : [];
  state.historialPuntos = [];
  sirviendo = m.sacando === 'b' ? 'b' : 'a';

  // Mostrar match panel
  $('cancha-selector').style.display      = 'none';
  $('setup-panel').style.display          = 'none';
  $('match-panel').style.display          = 'flex';
  $('match-panel').style.flexDirection    = 'column';
  $('badge-cancha').textContent           = canchaId.replace('_', ' ').toUpperCase();
  $('badge-fase').textContent             = cfg.fase || '';
  $('btn-label-a').textContent            = etiquetaCorta(cfg.nombre_a);
  $('btn-label-b').textContent            = etiquetaCorta(cfg.nombre_b);
  $('name-display-a').textContent         = cfg.nombre_a.toUpperCase();
  $('name-display-b').textContent         = cfg.nombre_b.toUpperCase();
  actualizarIndicadorSaque(sirviendo);

  conectarRealtimePartido();
}

window.volverSelectorCancha = function() {
  state.canchaId = '';
  $('setup-panel').style.display    = 'none';
  $('cancha-selector').style.display = 'block';
};

// ─── PIN ──────────────────────────────────────────────────────────────────────
let pinCallback  = null;   // función a ejecutar si el PIN es correcto
let pinCorrecto  = null;   // qué PIN se debe verificar en este diálogo
let canchaPendienteDesbloqueo = '';
let pinOrigen = null;      // arbitro | admin | desbloqueo

window.pedirPinArbitro = function() {
  if ($('pin-overlay').classList.contains('show') && pinOrigen === 'arbitro') return;
  pinOrigen = 'arbitro';
  pinCorrecto = ARBITRO_PIN;
  pinCallback = () => {
    // Acceso concedido: mostrar selector de canchas
    modoArbitro = true;
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.getElementById('view-arbitro').classList.add('active');
    // Marcar el tab árbitro como activo
    document.querySelectorAll('.tab-btn').forEach(b => {
      if (b.textContent.trim() === 'ÁRBITRO') b.classList.add('active');
    });
    iniciarSelectorCancha();
  };
  $('pin-card-titulo').textContent  = '🎾 ÁRBITROS';
  $('pin-card-subtitulo').textContent = 'INGRESA EL PIN DE ÁRBITRO';
  abrirPin();
};

window.pedirPinNuevoDia = function() {
  pinOrigen = 'admin';
  pinCorrecto = ADMIN_PIN;
  pinCallback = ejecutarNuevoDia;
  $('pin-card-titulo').textContent    = '🔒 ACCESO RESTRINGIDO';
  $('pin-card-subtitulo').textContent = 'INGRESA EL PIN DE ADMINISTRADOR';
  abrirPin();
};

window.irAdminHistorial = function() {
  window.location.href = 'admin.html';
};

function pedirPinDesbloqueoCancha(canchaId) {
  pinOrigen = 'desbloqueo';
  canchaPendienteDesbloqueo = canchaId;
  pinCorrecto = ADMIN_PIN;
  pinCallback = async () => {
    await desbloquearCancha(canchaPendienteDesbloqueo);
    canchaPendienteDesbloqueo = '';
  };
  $('pin-card-titulo').textContent    = '🔓 DESBLOQUEAR CANCHA';
  $('pin-card-subtitulo').textContent = `${canchaId.replace('_', ' ').toUpperCase()} · PIN DE ADMINISTRADOR`;
  abrirPin();
}

function abrirPin() {
  $('pin-input').value = '';
  $('pin-error').style.display = 'none';
  $('pin-overlay').classList.add('show');
  setTimeout(() => $('pin-input').focus(), 100);
}

window.cerrarPin = function() {
  $('pin-overlay').classList.remove('show');
  if (pinOrigen === 'arbitro') activarVistaMonitor();
  pinCallback = null;
  pinCorrecto = null;
  canchaPendienteDesbloqueo = '';
  pinOrigen = null;
};

window.verificarPin = function() {
  const ingresado = $('pin-input').value.trim();
  if (ingresado === pinCorrecto) {
    $('pin-overlay').classList.remove('show');
    if (pinCallback) { pinCallback(); pinCallback = null; pinCorrecto = null; pinOrigen = null; }
  } else {
    $('pin-error').style.display = 'block';
    $('pin-input').value = '';
    $('pin-input').focus();
  }
};

// ─── RETOMAR PARTIDO DIALOG ───────────────────────────────────────────────────
function mostrarDialogoRetomar(canchaId, cfg) {
  canchaPendienteRetomar = canchaId;
  configCanchaPendiente = cfg;
  
  // Mostrar información del partido en curso
  const infoEl = $('retomar-match-info');
  infoEl.innerHTML = `${cfg.nombre_a} vs ${cfg.nombre_b}`;
  
  $('retomar-overlay').classList.add('show');
}

window.cerrarRetomar = function() {
  $('retomar-overlay').classList.remove('show');
  canchaPendienteRetomar = '';
  configCanchaPendiente = null;
};

window.confirmarRetomar = async function(opcion) {
  if (opcion === 'continuar') {
    // Retomar el partido anterior
    $('retomar-overlay').classList.remove('show');
    reconectarPartido(canchaPendienteRetomar, configCanchaPendiente);
  } else if (opcion === 'nuevo') {
    // Crear un nuevo partido (desbloquear y mostrar setup)
    $('retomar-overlay').classList.remove('show');
    try {
      // Desbloquear la cancha primero
      await update(ref(db, `canchas/${canchaPendienteRetomar}`), {
        config: {
          nombre_a: '',
          nombre_b: '',
          formato: '3_sets',
          partido_activo: false,
          dia: '',
          fase: ''
        },
        marcador: marcadorInicial()
      });
      // Ahora mostrar setup para nuevo partido
      state.canchaId = canchaPendienteRetomar;
      $('cancha-selector').style.display  = 'none';
      $('setup-panel').style.display      = 'block';
      $('setup-cancha-titulo').textContent = canchaPendienteRetomar.replace('_', ' ').toUpperCase();
      $('aviso-ocupada').style.display    = 'none';
      $('select-cancha').value = canchaPendienteRetomar;
    } catch (e) {
      alert('Error al desbloquear la cancha: ' + e.message);
    }
    canchaPendienteRetomar = '';
    configCanchaPendiente = null;
  }
};

// ─── NUEVO DÍA ────────────────────────────────────────────────────────────────
// El historial ya no se borra: queda guardado (para campeonatos y ranking).
// "Nuevo día" solo libera las canchas; Resultados muestra por defecto los de hoy.
function ejecutarNuevoDia() {
  if (!confirm("¿Confirmar NUEVO DÍA?\nSe liberarán todas las canchas. El historial se conserva.")) return;
  CANCHAS.forEach(id => update(ref(db, `canchas/${id}/config`), { partido_activo: false }));
}

// ─── INICIAR PARTIDO ──────────────────────────────────────────────────────────
window.iniciarPartido = async function() {
  const cancha  = state.canchaId;  // ya definido por seleccionarCancha()
  const dobles  = esDoblesSetup();
  const ladoA   = leerLado('a', dobles ? "Pareja A" : "Jugador A");
  const ladoB   = leerLado('b', dobles ? "Pareja B" : "Jugador B");
  const repetido = ladoA.repetido || ladoB.repetido || Object.keys(ladoA.ids).some(id => ladoB.ids[id]);
  if (repetido) {
    alert('Un mismo jugador no puede aparecer dos veces en el partido.');
    return;
  }
  const formato = $('select-formato').value;
  // Día y fase ya no se eligen a mano: la fase sale del cuadro (si aplica)
  const dia     = '';
  let   fase    = '';
  const categoriaId = $('select-categoria').value;
  const campeonatoId = $('select-campeonato').value;

  // Partido del cuadro: jugadores y fase vienen del cuadro
  const cuadroKey = cuadroSetup?.partidos?.[$('select-cuadro-partido').value] ? $('select-cuadro-partido').value : '';
  if (cuadroKey) {
    const mc = cuadroSetup.partidos[cuadroKey];
    Object.assign(ladoA, { nombre: mc.a.nombre, ids: mc.a.ids || {} });
    Object.assign(ladoB, { nombre: mc.b.nombre, ids: mc.b.ids || {} });
    fase = nombreRonda(cuadroSetup.tamano, mc.ronda);
  }
  const nomA = ladoA.nombre;
  const nomB = ladoB.nombre;

  Object.assign(state, {
    canchaId: cancha, formato, nombreA: nomA, nombreB: nomB,
    dia, fase, categoriaId, campeonatoId, cuadroPartido: cuadroKey,
    idsA: ladoA.ids, idsB: ladoB.ids,
    historialPuntos: [], historialSets: []
  });
  sirviendo = saqueInicialSetup();

  try {
    const upd = {};
    upd[`canchas/${cancha}/config`] = {
      nombre_a: nomA, nombre_b: nomB, formato, partido_activo: true, dia, fase, categoria_id: categoriaId,
      campeonato_id: campeonatoId, cuadro_partido: cuadroKey, ids_a: ladoA.ids, ids_b: ladoB.ids
    };
    upd[`canchas/${cancha}/marcador`] = { ...marcadorInicial(), sacando: sirviendo };
    if (cuadroKey) {
      const base = `cuadros/${campeonatoId}/${categoriaId}/partidos/${cuadroKey}`;
      upd[`${base}/estado`] = 'en_juego';
      upd[`${base}/cancha`] = cancha;
    }
    await update(ref(db), upd);

    $('setup-panel').style.display       = 'none';
    $('cancha-selector').style.display   = 'none';
    $('match-panel').style.display       = 'flex';
    $('match-panel').style.flexDirection = 'column';
    $('badge-cancha').textContent        = cancha.replace('_', ' ').toUpperCase();
    $('badge-fase').textContent          = fase;
    $('btn-label-a').textContent         = etiquetaCorta(nomA);
    $('btn-label-b').textContent         = etiquetaCorta(nomB);
    $('name-display-a').textContent      = nomA.toUpperCase();
    $('name-display-b').textContent      = nomB.toUpperCase();
    limpiarIndicadorSaque();

    conectarRealtimePartido();
  } catch (e) { alert("Error de conexión: " + e.message); }
};

// ─── LISTENER REALTIME (árbitro) ─────────────────────────────────────────────
function conectarRealtimePartido() {
  onValue(ref(db, `canchas/${state.canchaId}/marcador`), snap => {
    const m = snap.val();
    if (!m) return;
    asegurarSaqueMarcador(m);
    normalizarSetsJugados(m);
    $('point-a').textContent    = m.puntos_a;
    $('point-b').textContent    = m.puntos_b;
    $('games-a').textContent    = m.juegos_a;
    $('games-b').textContent    = m.juegos_b;
    $('badge-tb').style.display = esTiebreak(m, state.formato) ? 'block' : 'none';
    renderSetBubbles(m.sets_a, m.sets_b, state.formato);
  });
}

// ─── LÓGICA DE PUNTOS ────────────────────────────────────────────────────────
window.sumarPunto = async function(jugador) {
  const rM   = ref(db, `canchas/${state.canchaId}/marcador`);
  const snap = await get(rM);
  let m = snap.val();
  if (!m) return;
  normalizarSetsJugados(m);
  state.historialPuntos.push(JSON.stringify(m));
  esTiebreak(m, state.formato) ? procesarTiebreak(jugador, m) : procesarJuegoNormal(jugador, m);
  await set(rM, m);
};

function procesarJuegoNormal(jugador, m) {
  const SEQ   = { "0": "15", "15": "30", "30": "40" };
  const yo    = jugador === 'a' ? 'puntos_a' : 'puntos_b';
  const rival = jugador === 'a' ? 'puntos_b' : 'puntos_a';
  const pYo = m[yo], pRival = m[rival];
  if      (pYo === "40" && pRival !== "40" && pRival !== "AD") finalizarJuego(jugador, m);
  else if (pYo === "40" && pRival === "40")  m[yo]    = "AD";
  else if (pYo === "AD")                     finalizarJuego(jugador, m);
  else if (pYo === "40" && pRival === "AD")  m[rival] = "40";
  else                                        m[yo]    = SEQ[pYo] ?? "0";
}

function procesarTiebreak(jugador, m) {
  let pA = parseInt(m.puntos_a), pB = parseInt(m.puntos_b);
  jugador === 'a' ? pA++ : pB++;
  m.puntos_a = pA.toString(); m.puntos_b = pB.toString();
  if ((pA >= 7 || pB >= 7) && Math.abs(pA - pB) >= 2) finalizarJuego(jugador, m);
}

function finalizarJuego(jugador, m) {
  const parcial = {
    a: m.juegos_a + (jugador === 'a' ? 1 : 0),
    b: m.juegos_b + (jugador === 'b' ? 1 : 0)
  };
  m.puntos_a = "0"; m.puntos_b = "0";
  jugador === 'a' ? m.juegos_a++ : m.juegos_b++;
  sumarServicio(m);

  if (ganoSet(m, state.formato)) {
    normalizarSetsJugados(m);
    // Asegurar que sets_jugados es un array
    if (!Array.isArray(m.sets_jugados)) m.sets_jugados = [];
    // Registrar el set ganado - siempre agregar (no checar duplicados)
    m.sets_jugados.push(parcial);
    state.historialSets = [...m.sets_jugados];
    jugador === 'a' ? m.sets_a++ : m.sets_b++;
    m.juegos_a = 0; m.juegos_b = 0;
    const obj = state.formato === '5_sets' ? 3 : (state.formato === '3_sets' ? 2 : 1);
    if (m.sets_a >= obj || m.sets_b >= obj) {
      // Validación final: asegurar que todos los sets se registraron
      if (!Array.isArray(m.sets_jugados)) m.sets_jugados = [];
      setTimeout(() => mostrarFinal(m, jugador, false), 200);
    }
  }
}

function ganoSet(m, formato) {
  const { juegos_a: jA, juegos_b: jB } = m;

  if (formato === '1_set_9') {
    // A 9 juegos: normalmente diferencia de 2, salvo 8-8 con tie-break (9-8).
    if ((jA === 9 && jB === 8) || (jB === 9 && jA === 8)) return true;
    if (jA >= 9 && jA - jB >= 2) return true;
    if (jB >= 9 && jB - jA >= 2) return true;
    return false;
  }

  if (jA >= 6 && jA - jB >= 2) return true;
  if (jB >= 6 && jB - jA >= 2) return true;
  if (jA === 7 || jB === 7) return true;
  return false;
}

// ─── MOSTRAR FINAL ────────────────────────────────────────────────────────────
function mostrarFinal(m, winJugador, retiro, retiraNombre = '') {
  const nA = state.nombreA, nB = state.nombreB;
  // Usar siempre m.sets_jugados que es la fuente de verdad
  // Si por algún motivo está vacío, usar el backup del state
  let setsFinal = Array.isArray(m?.sets_jugados) ? m.sets_jugados : [];
  if (setsFinal.length === 0 && Array.isArray(state.historialSets)) {
    setsFinal = state.historialSets;
  }
  $('final-titulo').textContent = `GANADOR: ${(winJugador === 'a' ? nA : nB).toUpperCase()}`;

  const resultado = $('final-resultado');
  resultado.innerHTML = '';
  const crearFila = (nombre, esGanador, esRetirado) => {
    const fila = document.createElement('div');
    fila.className = 'final-row' + (esGanador ? ' winner' : '');
    const nd = document.createElement('div');
    nd.className = 'final-name' + (esGanador ? ' winner' : '');
    nd.textContent = nombre + (esRetirado ? ' (retirado)' : '');
    const sd = document.createElement('div');
    sd.className = 'final-sets-row';
    setsFinal.forEach(s => {
      const ganoEste = esGanador
        ? (winJugador === 'a' ? s.a > s.b : s.b > s.a)
        : (winJugador === 'a' ? s.a < s.b : s.b < s.a);
      const puntaje = (esGanador === (winJugador === 'a')) ? s.a : s.b;
      const sp = document.createElement('div');
      sp.className = 'final-set-score ' + (ganoEste ? 'won' : 'lost');
      sp.textContent = puntaje;
      sd.appendChild(sp);
    });
    fila.appendChild(nd); fila.appendChild(sd);
    return fila;
  };
  resultado.appendChild(crearFila(nA, winJugador === 'a', retiro && retiraNombre === nA));
  resultado.appendChild(crearFila(nB, winJugador === 'b', retiro && retiraNombre === nB));
  $('final-overlay').classList.add('show');
  update(ref(db, `canchas/${state.canchaId}/config`), { partido_activo: false });
  guardarEnHistorial(winJugador, retiro, retiraNombre, setsFinal);
}

async function guardarEnHistorial(winJugador, retiro, retiraNombre, setsJugados) {
  const cat = categoriasCache[state.categoriaId];
  const camp = campeonatosCache[state.campeonatoId];
  const histKey = push(ref(db, 'historial')).key;
  const upd = {};

  // Si es partido del cuadro: marcar resultado y avanzar al ganador (mismo update atómico)
  if (state.cuadroPartido && state.campeonatoId && state.categoriaId) {
    const base = `cuadros/${state.campeonatoId}/${state.categoriaId}`;
    try {
      const cuadro = (await get(ref(db, base))).val();
      if (cuadro?.partidos?.[state.cuadroPartido]) {
        Object.assign(upd, updatesResultado(base, cuadro, state.cuadroPartido, winJugador, {
          sets: setsJugados, retiro: !!retiro, historial_id: histKey, cancha: state.canchaId
        }));
      }
    } catch (e) { console.error('No se pudo actualizar el cuadro', e); }
  }

  upd[`historial/${histKey}`] = {
    cuadro_partido: state.cuadroPartido || '',
    fecha:        fechaISO(),
    campeonato_id: camp ? state.campeonatoId : '',
    campeonato:    camp ? camp.nombre : '',       // desnormalizado para mostrar
    categoria_id: cat ? state.categoriaId : '',
    categoria:    cat ? cat.nombre : '',          // desnormalizado para mostrar
    modalidad:    cat ? (cat.modalidad || 'singles') : '',
    ids_a:        state.idsA || {},             // vacío = texto libre (no suma ranking)
    ids_b:        state.idsB || {},
    cancha:    state.canchaId,
    nombre_a:  state.nombreA,
    nombre_b:  state.nombreB,
    ganador:   winJugador,
    sets:      setsJugados,
    retiro,
    retira:    retiraNombre || '',
    hora:      horaActual(),
    dia:       state.dia,
    fase:      state.fase,
    timestamp: Date.now()
  };
  await update(ref(db), upd);
}

// ─── NUEVO PARTIDO ────────────────────────────────────────────────────────────
window.nuevoPartido = function() {
  $('final-overlay').classList.remove('show');
  $('match-panel').style.display     = 'none';
  $('setup-panel').style.display     = 'none';
  state.canchaId = '';
  // Volver al selector de canchas
  $('cancha-selector').style.display = 'block';
};

// ─── DESHACER ─────────────────────────────────────────────────────────────────
window.deshacerPunto = function() {
  if (state.historialPuntos.length === 0) return;
  set(ref(db, `canchas/${state.canchaId}/marcador`), JSON.parse(state.historialPuntos.pop()));
};

// ─── RETIRO ───────────────────────────────────────────────────────────────────
window.abrirDialogoRetiro = function() {
  $('retiro-nombre-a').textContent = state.nombreA;
  $('retiro-nombre-b').textContent = state.nombreB;
  $('retiro-overlay').classList.add('show');
};
window.cerrarDialogoRetiro = function() {
  $('retiro-overlay').classList.remove('show');
};
window.confirmarRetiro = function(jugadorRetirado) {
  $('retiro-overlay').classList.remove('show');
  const retiraNombre = jugadorRetirado === 'a' ? state.nombreA : state.nombreB;
  const ganador      = jugadorRetirado === 'a' ? 'b' : 'a';
  get(ref(db, `canchas/${state.canchaId}/marcador`)).then(snap => {
    mostrarFinal(snap.val(), ganador, true, retiraNombre);
  });
};

// ─── MONITOR ─────────────────────────────────────────────────────────────────
const CANCHAS = ['cancha_1','cancha_2','cancha_3','cancha_4'];
let monitorIniciado = false;

function iniciarMonitor() {
  if (monitorIniciado) return;
  monitorIniciado = true;
  iniciarCategorias();
  iniciarCampeonatos();
  CANCHAS.forEach(id => onValue(ref(db, `canchas/${id}`), snap => actualizarTarjeta(id, snap.val())));
  onValue(ref(db, 'historial'), snap => {
    const data = snap.val();
    historialCache = data ? Object.values(data).sort((a, b) => b.timestamp - a.timestamp) : [];
    actualizarFiltros();
    aplicarFiltros();
    renderRanking();
  });
}

// Recuadro del monitor: campeonato(s) con partidos EN JUEGO ahora; oculto si no hay
const configMonitor = {};
function actualizarBadgeTorneo() {
  const badge = $('torneo-badge');
  if (!badge) return;
  const activos = Object.values(configMonitor).filter(c => c?.partido_activo && c.campeonato_id);
  const nombres = [...new Set(activos.map(c => campeonatosCache[c.campeonato_id]?.nombre).filter(Boolean))];
  if (!nombres.length) { badge.style.display = 'none'; return; }
  badge.style.display = '';
  $('badge-dia-monitor').textContent  = 'CAMPEONATO EN JUEGO';
  $('badge-fase-monitor').textContent = nombres.join(' · ');
}

function actualizarTarjeta(canchaId, data) {
  const scoreEl  = $('score-'  + canchaId);
  const libreEl  = $('libre-'  + canchaId);
  const footerEl = $('footer-' + canchaId);
  const statusEl = $('status-' + canchaId);
  const activo   = data?.config?.partido_activo;

  statusEl.textContent = activo ? 'EN JUEGO' : 'LIBRE';
  statusEl.className   = 'c-status ' + (activo ? 'activo' : 'libre');

  configMonitor[canchaId] = data?.config || null;
  actualizarBadgeTorneo();

  if (!activo || !data?.marcador) {
    scoreEl.style.display  = 'none';
    libreEl.style.display  = 'block';
    footerEl.style.display = 'none';
    return;
  }

  const m = data.marcador, cf = data.config;
  const tb = esTiebreak(m, cf.formato);
  const setsJugados = Array.isArray(m.sets_jugados) ? m.sets_jugados : [];
  const sacando = m.sacando === 'b' ? 'b' : 'a';
  const baseColumnas = columnasSetsPorFormato(cf.formato);
  const totalColumnas = Math.min(baseColumnas, setsJugados.length);
  const headersSets = Array.from({ length: totalColumnas }, (_, i) => `<div class="c-head">${i + 1}</div>`).join('');

  libreEl.style.display  = 'none';
  scoreEl.style.display  = 'grid';
  footerEl.style.display = 'flex';
  const colsSets = totalColumnas > 0 ? ` repeat(${totalColumnas}, auto)` : '';
  scoreEl.style.gridTemplateColumns = `minmax(0, 1fr) auto auto${colsSets}`;

  scoreEl.innerHTML = `
    <div class="c-head c-head-empty"></div>
    <div class="c-head">PTS</div>
    <div class="c-head">J</div>
    ${headersSets}

    <div class="c-player-name">${nombreConSaque(cf.nombre_a, 'a', sacando)}</div>
    <div class="c-punto">${m.puntos_a}</div>
    <div class="c-juegos c-juegos-box">${m.juegos_a}</div>
    ${renderSetsEnLinea(m, 'a', totalColumnas)}

    <div class="c-player-name">${nombreConSaque(cf.nombre_b, 'b', sacando)}</div>
    <div class="c-punto">${m.puntos_b}</div>
    <div class="c-juegos c-juegos-box">${m.juegos_b}</div>
    ${renderSetsEnLinea(m, 'b', totalColumnas)}
  `;
  footerEl.innerHTML = `
    <span class="footer-set">SETS ${m.sets_a} – ${m.sets_b}</span>
    <span class="footer-sets-played"><strong>PARCIALES:</strong> ${resumenParcialesSets(m)}</span>
    ${tb ? '<span class="footer-tb">TIE-BREAK</span>' : ''}
  `;
}

// ─── FILTROS DEL HISTORIAL ────────────────────────────────────────────────────
function actualizarFiltros() {
  // Fechas disponibles (más recientes primero)
  const selFecha = $('filtro-fecha');
  const curFecha = selFecha.value;
  const hoy = fechaISO();
  const fechas = [...new Set(historialCache.map(fechaPartido).filter(f => f && f !== hoy))].sort().reverse();
  selFecha.innerHTML = '<option value="hoy">Hoy</option><option value="">Todas las fechas</option>' +
    fechas.map(f => `<option value="${f}">${fechaLegible(f)}</option>`).join('');
  selFecha.value = [...selFecha.options].some(o => o.value === curFecha) ? curFecha : 'hoy';

  // Campeonatos: los del catálogo + los que aparecen en el historial
  const selCamp = $('filtro-campeonato');
  const curCamp = selCamp.value;
  const camps = new Map(campeonatosOrdenados().map(c => [c.id, c.nombre]));
  historialCache.forEach(p => {
    if (p.campeonato_id && !camps.has(p.campeonato_id)) camps.set(p.campeonato_id, p.campeonato || 'Campeonato eliminado');
  });
  selCamp.innerHTML = '<option value="">Todos los campeonatos</option><option value="_sin">Partidos libres</option>' +
    [...camps].map(([id, n]) => `<option value="${id}">${n}</option>`).join('');
  selCamp.value = [...selCamp.options].some(o => o.value === curCamp) ? curCamp : '';

  // Categorías: las del catálogo + las que aparecen en el historial
  const selCat = $('filtro-categoria');
  const curCat = selCat.value;
  const cats = new Map(categoriasOrdenadas().map(c => [c.id, c.nombre]));
  historialCache.forEach(p => {
    if (p.categoria_id && !cats.has(p.categoria_id)) cats.set(p.categoria_id, p.categoria || 'Categoría eliminada');
  });
  selCat.innerHTML = '<option value="">Todas las categorías</option><option value="_sin">Sin categoría</option>' +
    [...cats].map(([id, n]) => `<option value="${id}">${n}</option>`).join('');
  selCat.value = [...selCat.options].some(o => o.value === curCat) ? curCat : '';

  const fases = [...new Set(historialCache.map(p => p.fase).filter(Boolean))];
  const orden = ['Fase de Grupos','Octavos de Final','Cuartos de Final','Semifinal','Final'];
  fases.sort((a, b) => orden.indexOf(a) - orden.indexOf(b));

  const selFase = $('filtro-fase');
  const curFase = selFase.value;
  selFase.innerHTML = '<option value="">Todas las fases</option>' + fases.map(f => `<option value="${f}" ${f === curFase ? 'selected' : ''}>${f}</option>`).join('');
}

function aplicarFiltros() {
  const fase = $('filtro-fase').value;
  const fechaSel = $('filtro-fecha').value;
  const fecha = fechaSel === 'hoy' ? fechaISO() : fechaSel;
  const cat = $('filtro-categoria').value;
  const camp = $('filtro-campeonato').value;
  const filtrado = historialCache.filter(p =>
    (!fase  || p.fase === fase) &&
    (!camp  || (camp === '_sin' ? !p.campeonato_id : p.campeonato_id === camp)) &&
    (!fecha || fechaPartido(p) === fecha) &&
    (!cat   || (cat === '_sin' ? !p.categoria_id : p.categoria_id === cat))
  );
  renderHistorial(filtrado);
}
window.aplicarFiltros = aplicarFiltros;

window.limpiarFiltros = function() {
  $('filtro-fase').value = '';
  $('filtro-fecha').value = '';
  $('filtro-categoria').value = '';
  $('filtro-campeonato').value = '';
  renderHistorial(historialCache);
};

// Al elegir un campeonato en Resultados, mostrar todas sus fechas (no solo "Hoy")
window.cambiarFiltroCampeonato = function() {
  if ($('filtro-campeonato').value && $('filtro-fecha').value === 'hoy') $('filtro-fecha').value = '';
  aplicarFiltros();
};

// ─── RENDER HISTORIAL ─────────────────────────────────────────────────────────
function renderHistorial(partidos) {
  const lista = $('historial-lista');
  const count = $('historial-count');

  if (!partidos || partidos.length === 0) {
    lista.innerHTML = '<div id="historial-vacio">AÚN NO HAY PARTIDOS FINALIZADOS</div>';
    count.textContent = '';
    return;
  }

  count.textContent = `${partidos.length} partido${partidos.length !== 1 ? 's' : ''}`;
  lista.innerHTML = '';

  partidos.forEach(p => {
    const nA = p.nombre_a, nB = p.nombre_b;
    const ganA = p.ganador === 'a', ganB = p.ganador === 'b';
    const sets = p.sets || [];
    const cancha = p.cancha.replace('_', ' ').toUpperCase();
    const setsRowA = sets.map(s => `<div class="h-set ${s.a > s.b ? 'won' : 'lost'}">${s.a}</div>`).join('');
    const setsRowB = sets.map(s => `<div class="h-set ${s.b > s.a ? 'won' : 'lost'}">${s.b}</div>`).join('');
    const retiroTagA = (p.retiro && p.retira === nA) ? '<span class="h-retiro-tag">RET</span>' : '';
    const retiroTagB = (p.retiro && p.retira === nB) ? '<span class="h-retiro-tag">RET</span>' : '';

    const item = document.createElement('div');
    item.className = 'historial-item';
    item.innerHTML = `
      <div class="h-meta">
        <span class="h-cancha">${cancha}</span>
        <span class="h-fase">${[nombreCampeonato(p), nombreCategoria(p), p.fase].filter(Boolean).join(' · ')}</span>
        <span class="h-hora">${fechaPartido(p) !== fechaISO() ? fechaLegible(fechaPartido(p)) + ' ' : ''}${p.hora}</span>
      </div>
      <div class="h-jugadores">
        <div class="h-jugador-row ${ganA ? 'ganador' : 'perdedor'}">
          ${ganA ? '<span class="h-crown">🏆</span>' : ''} ${nA} ${retiroTagA}
        </div>
        <div class="h-jugador-row ${ganB ? 'ganador' : 'perdedor'}">
          ${ganB ? '<span class="h-crown">🏆</span>' : ''} ${nB} ${retiroTagB}
        </div>
      </div>
      <div class="h-scores">
        <div class="h-sets-row">${setsRowA}</div>
        <div class="h-sets-row">${setsRowB}</div>
      </div>
    `;
    lista.appendChild(item);
  });
}

// ─── INIT ─────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  // Iniciar monitor (vista por defecto)
  iniciarMonitor();

  // Bindear tabs por JS para evitar problemas con type="module" en móviles
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', function() {
      // switchView pide el PIN si la vista es "arbitro"
      window.switchView(this.dataset.vista || 'monitor', this);
    });
  });

  // Bindear botones críticos por JS como respaldo
  const btnIniciar = document.getElementById('btn-iniciar');
  if (btnIniciar) btnIniciar.addEventListener('click', () => window.iniciarPartido());

  const btnNuevoDia = document.getElementById('btn-nuevo-dia-setup');
  if (btnNuevoDia) btnNuevoDia.addEventListener('click', () => window.irAdminHistorial());
});