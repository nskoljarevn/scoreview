// Administración de reservas de un club: agenda de bloques por cancha y día,
// y configuración del club (horario, duración de bloque, canchas).
//
// Modelo en Realtime Database (todo bajo /reservas):
//   clubes/{club}                      nombre, color, config{apertura,cierre,duracionMin,zonaHoraria}, canchas{id:{nombre,orden,activa}}
//   admins/{club}/{uid}: true          quién administra el club (se asigna por consola/CLI)
//   superadmins/{uid}: true            administra todos los clubes (se asigna por consola/CLI)
//   bloques/{club}/{cancha}/{fecha}/{HHmm}   público: tipo, titulo, serie, grupo, base, actualizado, actualizadoPor
//   detalle/{club}/{cancha}/{fecha}/{HHmm}   solo admins: nombre, telefono, email (titular), notas,
//                                            jugadores: [{ nombre, telefono? }] (hasta 3 más)
//   clientes/{club}/{claveCliente}           solo admins: nombre, telefono, email, actualizado
//                                            (se actualiza al guardar reservas; autocompleta el nombre)
//
// Concurrencia: cada escritura de un bloque manda `base` = `actualizado` que tenía
// cuando se abrió (0 si estaba libre). Las reglas rechazan la escritura si alguien
// lo modificó entremedio, así dos admins no pueden pisarse ni tomar el mismo bloque.
//
// Varios bloques a la vez: se seleccionan celdas libres (de cualquier cancha y hora)
// y se guardan en un solo update multi-ruta, que es atómico: si un bloque ya se
// ocupó, no se guarda ninguno. Los bloques tomados juntos comparten `grupo`, y al
// editarlos o liberarlos se actúa sobre todo el grupo del día.
import { db, auth, RAIZ, EMULADOR } from "./firebase.js";
import { ref, get, onValue, update, push, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";
import { onAuthStateChanged, signInWithEmailAndPassword, signOut, sendPasswordResetEmail }
  from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { TIPOS, esc, slotsDelDia, fechaISO, sumarDias, fechaLarga,
         canchasOrdenadas, clubDesdeUrl, slug, aMin, claveCliente, normTxt } from "./util.js";

const $ = id => document.getElementById(id);
const CLUB = clubDesdeUrl();

let club = null;              // datos de /reservas/clubes/{CLUB}
let fecha = fechaISO(new Date());
let bloques = {};             // { canchaId: { HHmm: bloque } } del día visible
let detalles = {};            // { canchaId: { HHmm: detalle } }
let desuscribir = [];         // listeners del día visible
let clientes = {};            // { claveCliente: { nombre, telefono, email } } directorio del club
let desuscribirClientes = null;
let editando = null;          // { items: [{ cancha, clave, inicio, fin, bloque, detalle }], existente }
const seleccion = new Map();  // "cancha|clave" -> { cancha, clave, inicio, fin } celdas libres elegidas

// ─── Pantallas ───────────────────────────────────────────────────────────
const PANTALLAS = ["pantalla-cargando", "pantalla-mensaje", "pantalla-login", "vista-agenda", "vista-clientes", "vista-club"];
function mostrar(id) {
  for (const p of PANTALLAS) $(p).classList.toggle("oculto", p !== id);
  const dentro = id.startsWith("vista-");
  $("tabs").classList.toggle("oculto", !dentro);
  for (const t of document.querySelectorAll(".tab"))
    t.setAttribute("aria-selected", String(`vista-${t.dataset.vista}` === id));
}
function mensaje(html) {
  $("mensaje-contenido").innerHTML = html;
  mostrar("pantalla-mensaje");
}
function aplicarColor(color) {
  if (color) document.documentElement.style.setProperty("--acento", color);
}

// ─── Arranque ────────────────────────────────────────────────────────────
if (!CLUB) {
  mensaje(`<h1>Falta el club</h1><p>Entra con la dirección del club, por ejemplo <code>/bluepadel/admin</code>.</p>`);
} else {
  const snap = await get(ref(db, `${RAIZ}/clubes/${CLUB}`)).catch(() => null);
  club = snap?.val();
  if (!club) {
    mensaje(`<h1>Club no encontrado</h1><p>No existe un club con el identificador <code>${esc(CLUB)}</code>.</p>`);
  } else {
    document.title = `${club.nombre} · Reservas`;
    $("club-nombre").textContent = club.nombre;
    aplicarColor(club.color);
    onAuthStateChanged(auth, alCambiarSesion);
    // Mantener la config del club al día (otro admin puede editarla)
    onValue(ref(db, `${RAIZ}/clubes/${CLUB}`), s => {
      if (!s.exists()) return;
      club = s.val();
      $("club-nombre").textContent = club.nombre;
      aplicarColor(club.color);
      if (!$("vista-agenda").classList.contains("oculto")) suscribirDia();
    });
  }
}

async function esAdmin(uid) {
  const [a, s] = await Promise.all([
    get(ref(db, `${RAIZ}/admins/${CLUB}/${uid}`)).catch(() => null),
    get(ref(db, `${RAIZ}/superadmins/${uid}`)).catch(() => null),
  ]);
  return a?.val() === true || s?.val() === true;
}

async function alCambiarSesion(user) {
  limpiarSuscripciones();
  desuscribirClientes?.(); desuscribirClientes = null;
  clientes = {}; renderClientes();
  $("btn-salir").classList.toggle("oculto", !user);
  $("usuario").textContent = user?.email ?? "";
  if (!user) { mostrar("pantalla-login"); $("in-email").focus(); return; }

  mostrar("pantalla-cargando");
  if (!(await esAdmin(user.uid))) {
    mensaje(`<h1>Sin permiso</h1>
      <p>La cuenta <b>${esc(user.email)}</b> no administra <b>${esc(club.nombre)}</b>.</p>
      <p>Para darle acceso, el encargado de la plataforma debe registrar este identificador:</p>
      <p><code>${esc(user.uid)}</code></p>`);
    return;
  }
  // Directorio de clientes del club (para autocompletar). Va aparte de los listeners del
  // día, que se reinician al cambiar de fecha.
  desuscribirClientes = onValue(ref(db, `${RAIZ}/clientes/${CLUB}`),
    s => { clientes = s.val() || {}; renderClientes(); },
    err => console.warn("[reservas] no se pudo leer clientes:", err.message));
  mostrar("vista-agenda");
  irA(fecha);
}

// ─── Clientes (autocompletar) ────────────────────────────────────────────
function renderClientes() {
  const lista = Object.values(clientes).sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
  $("dl-clientes").innerHTML = lista.map(c => {
    const extra = [c.telefono, c.email].filter(Boolean).join(" · ");
    return `<option value="${esc(c.nombre)}"${extra ? ` label="${esc(extra)}"` : ""}></option>`;
  }).join("");
  renderTablaClientes();
}

// Tabla de la pestaña Clientes, filtrada por el buscador (nombre, teléfono o correo).
function renderTablaClientes() {
  const q = normTxt($("buscar-clientes").value);
  const todos = Object.entries(clientes).map(([clave, c]) => ({ ...c, clave }))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
  const lista = q ? todos.filter(c => normTxt(`${c.nombre} ${c.telefono ?? ""} ${c.email ?? ""}`).includes(q)) : todos;
  $("clientes-total").textContent = q
    ? `${lista.length} de ${todos.length}`
    : `${todos.length} cliente${todos.length === 1 ? "" : "s"}`;
  const fechaCorta = ms => ms ? new Date(ms).toLocaleDateString("es-CL", { day: "numeric", month: "short", year: "numeric" }) : "";
  $("tbody-clientes").innerHTML = lista.map(c => `
    <tr>
      <td>${esc(c.nombre)}</td>
      <td>${c.telefono ? `<a href="tel:${esc(c.telefono.replace(/[^\d+]/g, ""))}">${esc(c.telefono)}</a>` : ""}</td>
      <td>${c.email ? `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a>` : ""}</td>
      <td class="fecha">${fechaCorta(c.actualizado)}</td>
      <td><button class="btn chico" type="button" data-editar="${esc(c.clave)}" aria-label="Editar ${esc(c.nombre)}">Editar</button></td>
    </tr>`).join("")
    || `<tr><td colspan="5" class="vacio">${todos.length ? "Ningún cliente coincide con la búsqueda."
         : "Todavía no hay clientes. Se agregan al guardar reservas con nombre, o con “Armar desde reservas anteriores”."}</td></tr>`;
}
$("buscar-clientes").addEventListener("input", renderTablaClientes);

// ─── Editar / eliminar cliente ───────────────────────────────────────────
let clienteEditando = null;   // clave del cliente abierto en el diálogo

$("tbody-clientes").addEventListener("click", e => {
  const clave = e.target.closest("[data-editar]")?.dataset.editar;
  if (clave && clientes[clave]) abrirCliente(clave);
});

function abrirCliente(clave) {
  clienteEditando = clave;
  const c = clientes[clave];
  $("cli-nombre").value   = c.nombre ?? "";
  $("cli-telefono").value = c.telefono ?? "";
  $("cli-email").value    = c.email ?? "";
  $("msg-cliente").textContent = "";
  $("dlg-cliente").showModal();
  $("cli-nombre").focus();
}
function cerrarCliente() { $("dlg-cliente").close(); clienteEditando = null; }
$("btn-cli-cancelar").addEventListener("click", cerrarCliente);

// Guardar. Si se cambia el nombre, el cliente cambia de clave: se escribe la nueva y se borra
// la anterior en una sola escritura. Si el nuevo nombre ya existe, se ofrece unirlos
// (los datos del formulario mandan; lo vacío se completa con lo del otro).
$("form-cliente").addEventListener("submit", async e => {
  e.preventDefault();
  const vieja = clienteEditando;
  if (!vieja) return;
  const nombre = $("cli-nombre").value.trim().replace(/\s+/g, " ");
  const nueva = claveCliente(nombre);
  if (!nueva) { $("msg-cliente").textContent = "El nombre debe tener al menos una letra o número."; return; }

  const otro = nueva !== vieja ? clientes[nueva] : null;
  if (otro && !confirm(`Ya existe el cliente “${otro.nombre}”. ¿Unir ambos en uno solo?`)) return;

  const c = { nombre, actualizado: serverTimestamp() };
  const telefono = $("cli-telefono").value.trim() || otro?.telefono;
  const email = $("cli-email").value.trim() || otro?.email;
  if (telefono) c.telefono = telefono;
  if (email) c.email = email;

  const updates = { [`${RAIZ}/clientes/${CLUB}/${nueva}`]: c };
  if (nueva !== vieja) updates[`${RAIZ}/clientes/${CLUB}/${vieja}`] = null;
  $("btn-cli-guardar").disabled = true;
  try {
    await update(ref(db), updates);
    cerrarCliente();
  } catch (err) {
    $("msg-cliente").textContent = `No se pudo guardar: ${err.message}`;
  } finally {
    $("btn-cli-guardar").disabled = false;
  }
});

$("btn-cli-eliminar").addEventListener("click", async () => {
  const clave = clienteEditando;
  if (!clave) return;
  if (!confirm(`¿Eliminar a “${clientes[clave]?.nombre ?? clave}” del directorio? Sus reservas no se modifican.`)) return;
  try {
    await update(ref(db), { [`${RAIZ}/clientes/${CLUB}/${clave}`]: null });
    cerrarCliente();
  } catch (err) {
    $("msg-cliente").textContent = `No se pudo eliminar: ${err.message}`;
  }
});

// Jugadores 2 a 4 de la reserva (el 1 es el titular: ed-nombre/ed-telefono/ed-email).
// Se guardan en detalle.jugadores como [{ nombre, telefono? }], hasta 3.
const MAX_OTROS = 3;
$("ed-jugadores").innerHTML = Array.from({ length: MAX_OTROS }, (_, i) => `
  <div class="fila2">
    <label class="campo">Jugador ${i + 2}
      <input type="text" id="ed-j${i}-nombre" maxlength="80" autocomplete="off" list="dl-clientes" placeholder="Nombre"></label>
    <label class="campo">Teléfono
      <input type="tel" id="ed-j${i}-telefono" maxlength="30" autocomplete="off"></label>
  </div>`).join("");

// Al escribir o elegir un nombre conocido, completa teléfono (y correo) si están vacíos.
function autocompletar(idNombre, idTel, idEmail) {
  $(idNombre).addEventListener("input", () => {
    const c = clientes[claveCliente($(idNombre).value)];
    if (!c) return;
    if (!$(idTel).value.trim() && c.telefono) $(idTel).value = c.telefono;
    if (idEmail && !$(idEmail).value.trim() && c.email) $(idEmail).value = c.email;
  });
}
autocompletar("ed-nombre", "ed-telefono", "ed-email");
for (let i = 0; i < MAX_OTROS; i++) autocompletar(`ed-j${i}-nombre`, `ed-j${i}-telefono`);

// Todos los jugadores con nombre de un detalle (titular + otros).
const jugadoresDe = d => [
  ...(d?.nombre ? [{ nombre: d.nombre, telefono: d.telefono, email: d.email }] : []),
  ...(Array.isArray(d?.jugadores) ? d.jugadores : Object.values(d?.jugadores ?? {})).filter(j => j?.nombre),
];

// Rutas y datos de los clientes a guardar junto con la reserva (uno por jugador con nombre).
// Si el formulario trae teléfono o correo vacíos, se conservan los ya guardados.
function updatesCliente(detalle) {
  const updates = {};
  for (const j of jugadoresDe(detalle)) {
    const clave = claveCliente(j.nombre);
    if (!clave) continue;
    const previo = clientes[clave] ?? {};
    const c = { nombre: j.nombre, actualizado: serverTimestamp() };
    const telefono = j.telefono || previo.telefono;
    const email = j.email || previo.email;
    if (telefono) c.telefono = telefono;
    if (email) c.email = email;
    updates[`${RAIZ}/clientes/${CLUB}/${clave}`] = c;
  }
  return updates;
}

// ─── Login ───────────────────────────────────────────────────────────────
$("form-login").addEventListener("submit", async e => {
  e.preventDefault();
  $("msg-login").textContent = "";
  try {
    await signInWithEmailAndPassword(auth, $("in-email").value.trim(), $("in-pass").value);
    $("in-pass").value = "";
  } catch (err) {
    $("msg-login").textContent =
      ["auth/invalid-credential", "auth/wrong-password", "auth/user-not-found"].includes(err.code)
        ? "Correo o contraseña incorrectos."
        : err.code === "auth/too-many-requests"
          ? "Demasiados intentos. Espera unos minutos."
          : `No se pudo ingresar (${err.code ?? err.message}).`;
  }
});
$("btn-olvide").addEventListener("click", async () => {
  const email = $("in-email").value.trim();
  if (!email) { $("msg-login").textContent = "Escribe tu correo primero."; return; }
  try {
    await sendPasswordResetEmail(auth, email);
    $("msg-login").textContent = "Si la cuenta existe, te llegará un correo para restablecer la contraseña.";
  } catch { $("msg-login").textContent = "No se pudo enviar el correo."; }
});
$("btn-salir").addEventListener("click", () => signOut(auth));

// ─── Tabs ────────────────────────────────────────────────────────────────
for (const t of document.querySelectorAll(".tab")) {
  t.addEventListener("click", () => {
    if (t.dataset.vista === "club") { renderConfig(); mostrar("vista-club"); }
    else if (t.dataset.vista === "clientes") { renderTablaClientes(); mostrar("vista-clientes"); }
    else { mostrar("vista-agenda"); renderGrilla(); }
  });
}

// ─── Agenda: navegación de fechas ────────────────────────────────────────
function irA(nueva) {
  fecha = nueva;
  seleccion.clear();
  $("in-fecha").value = fecha;
  $("titulo-fecha").textContent = fechaLarga(fecha);
  suscribirDia();
}
$("btn-ant").addEventListener("click", () => irA(sumarDias(fecha, -1)));
$("btn-sig").addEventListener("click", () => irA(sumarDias(fecha, 1)));
$("btn-hoy").addEventListener("click", () => irA(fechaISO(new Date())));
$("in-fecha").addEventListener("change", e => { if (e.target.value) irA(e.target.value); });

function limpiarSuscripciones() {
  desuscribir.forEach(f => f());
  desuscribir = [];
}

function suscribirDia() {
  limpiarSuscripciones();
  bloques = {}; detalles = {};
  renderGrilla();
  for (const c of canchasOrdenadas(club.canchas)) {
    desuscribir.push(onValue(ref(db, `${RAIZ}/bloques/${CLUB}/${c.id}/${fecha}`), s => {
      bloques[c.id] = s.val() || {};
      renderGrilla();
    }));
    desuscribir.push(onValue(ref(db, `${RAIZ}/detalle/${CLUB}/${c.id}/${fecha}`), s => {
      detalles[c.id] = s.val() || {};
      renderGrilla();
    }, () => {}));
  }
}

// ─── Agenda: grilla ──────────────────────────────────────────────────────
function renderLeyenda() {
  $("leyenda").innerHTML = Object.entries(TIPOS)
    .map(([k, t]) => `<span style="--c: var(--t-${k})">${t.etiqueta}</span>`).join("");
}
renderLeyenda();

function renderGrilla() {
  if (!club) return;
  const canchas = canchasOrdenadas(club.canchas);
  const grilla = $("grilla");
  if (!canchas.length) {
    grilla.style.gridTemplateColumns = "1fr";
    grilla.innerHTML = `<div class="vacio">Este club no tiene canchas activas. Agrégalas en la pestaña <b>Club</b>.</div>`;
    return;
  }
  const claves = new Set();
  for (const c of canchas) Object.keys(bloques[c.id] || {}).forEach(k => claves.add(k));
  const slots = slotsDelDia(club.config, claves);

  grilla.style.gridTemplateColumns = `auto repeat(${canchas.length}, minmax(var(--col-min), 1fr))`;
  let html = `<div class="cab"></div>` + canchas.map(c => `<div class="cab">${esc(c.nombre)}</div>`).join("");
  const grupoAnterior = {};   // canchaId -> grupo del slot de arriba, para unir visualmente
  slots.forEach((s, i) => {
    const siguiente = slots[i + 1];
    html += `<div class="hora${s.fueraDeGrilla ? " fuera" : ""}" title="${s.fueraDeGrilla ? "Fuera de la grilla actual" : ""}">
      ${s.inicio}<small>${s.fin}</small></div>`;
    for (const c of canchas) {
      const b = bloques[c.id]?.[s.clave];
      const d = detalles[c.id]?.[s.clave];
      const attrs = `data-cancha="${esc(c.id)}" data-clave="${s.clave}" data-inicio="${s.inicio}" data-fin="${s.fin}"`;
      const continua = !!b?.grupo && grupoAnterior[c.id] === b.grupo;
      const sigue = !!b?.grupo && !!siguiente && bloques[c.id]?.[siguiente.clave]?.grupo === b.grupo;
      grupoAnterior[c.id] = b?.grupo ?? null;
      if (!b) {
        const sel = seleccion.has(`${c.id}|${s.clave}`);
        html += `<div class="celda"><button class="${sel ? "sel" : ""}" ${attrs} aria-pressed="${sel}"
          aria-label="${esc(c.nombre)} ${s.inicio} libre"><span class="libre">${sel ? "✓ Elegido" : "Libre"}</span></button></div>`;
      } else {
        const t = TIPOS[b.tipo] ?? { etiqueta: b.tipo };
        html += `<div class="celda${continua ? " cont" : ""}${sigue ? " sigue" : ""}"><button class="ocupado" ${attrs} style="--c: var(--t-${b.tipo}); --cbg: var(--t-${b.tipo}-bg)"
          aria-label="${esc(c.nombre)} ${s.inicio} ${esc(t.etiqueta)}${d ? esc(jugadoresDe(d).map(j => `, ${j.nombre}`).join("")) : ""}"
          ${d && jugadoresDe(d).length ? `title="${esc(jugadoresDe(d).map(j => j.nombre).join("\n"))}"` : ""}>
          ${continua ? "" : `<span class="tipo">${esc(t.etiqueta)}</span>
          ${b.titulo ? `<span class="titulo">${esc(b.titulo)}</span>` : ""}
          ${jugadoresDe(d).map((j, k) => `<span class="quien${k === 0 ? " titular" : ""}">${esc(j.nombre)}</span>`).join("")}
          ${b.serie ? `<span class="serie">↻ semanal</span>` : ""}`}
        </button></div>`;
      }
    }
  });
  grilla.innerHTML = html;
  renderBarraSeleccion();
}

$("grilla").addEventListener("click", e => {
  const btn = e.target.closest("button[data-cancha]");
  if (!btn) return;
  const { cancha, clave, inicio, fin } = btn.dataset;
  const bloque = bloques[cancha]?.[clave];
  if (!bloque) {
    // Celda libre: se agrega o quita de la selección
    const k = `${cancha}|${clave}`;
    if (seleccion.has(k)) seleccion.delete(k);
    else seleccion.set(k, { cancha, clave, inicio, fin });
    renderGrilla();
    return;
  }
  // Celda ocupada: se edita el bloque, o todo su grupo si lo tiene
  const items = [];
  if (bloque.grupo) {
    const slotsPorClave = Object.fromEntries(slotsDelDia(club.config, todasLasClaves()).map(s => [s.clave, s]));
    for (const [cId, delDia] of Object.entries(bloques)) {
      for (const [k, b] of Object.entries(delDia)) {
        if (b.grupo !== bloque.grupo) continue;
        const s = slotsPorClave[k];
        items.push({ cancha: cId, clave: k, inicio: s.inicio, fin: s.fin, bloque: b, detalle: detalles[cId]?.[k] ?? null });
      }
    }
  } else {
    items.push({ cancha, clave, inicio, fin, bloque, detalle: detalles[cancha]?.[clave] ?? null });
  }
  abrirEditor({ items, existente: true });
});

function todasLasClaves() {
  const claves = new Set();
  for (const delDia of Object.values(bloques)) Object.keys(delDia).forEach(k => claves.add(k));
  return claves;
}

// ─── Selección de varios bloques ─────────────────────────────────────────
const ordenItems = (a, b) =>
  (club.canchas?.[a.cancha]?.orden ?? 999) - (club.canchas?.[b.cancha]?.orden ?? 999) ||
  a.cancha.localeCompare(b.cancha) || a.clave.localeCompare(b.clave);

// "Cancha 1 · 08:00–09:30, Cancha 2 · 10:00–10:30": une los bloques seguidos de cada cancha
function resumenItems(items) {
  const partes = [];
  let actual = null;
  for (const it of [...items].sort(ordenItems)) {
    if (actual && actual.cancha === it.cancha && actual.fin === it.inicio) { actual.fin = it.fin; continue; }
    actual = { cancha: it.cancha, inicio: it.inicio, fin: it.fin };
    partes.push(actual);
  }
  return partes.map(p => `${club.canchas?.[p.cancha]?.nombre ?? p.cancha} · ${p.inicio}–${p.fin}`).join(", ");
}

function duracionTexto(items) {
  const min = items.reduce((t, it) => t + aMin(it.fin) - aMin(it.inicio), 0);
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
}

function renderBarraSeleccion() {
  const n = seleccion.size;
  $("barra-sel").classList.toggle("oculto", !n);
  if (!n) return;
  const items = [...seleccion.values()];
  $("sel-texto").innerHTML = `<b>${n} bloque${n > 1 ? "s" : ""}</b> · ${duracionTexto(items)}<small>${esc(resumenItems(items))}</small>`;
}

$("btn-sel-limpiar").addEventListener("click", () => { seleccion.clear(); renderGrilla(); });
$("btn-sel-reservar").addEventListener("click", () => {
  if (!seleccion.size) return;
  const items = [...seleccion.values()].sort(ordenItems).map(it => ({ ...it, bloque: null, detalle: null }));
  abrirEditor({ items, existente: false });
});

// ─── Editor de bloque ────────────────────────────────────────────────────
$("ed-tipos").innerHTML = Object.entries(TIPOS).map(([k, t]) =>
  `<label style="--c: var(--t-${k}); --cbg: var(--t-${k}-bg)">
     <input type="radio" name="ed-tipo" value="${k}"> ${t.etiqueta}</label>`).join("");

const tipoElegido = () => document.querySelector('input[name="ed-tipo"]:checked')?.value;
function actualizarVisibilidadDetalle() {
  $("ed-detalle").classList.toggle("oculto", !TIPOS[tipoElegido()]?.detalle);
}
document.querySelectorAll('input[name="ed-tipo"]').forEach(r => r.addEventListener("change", actualizarVisibilidadDetalle));
$("ed-repetir-chk").addEventListener("change", e => $("ed-repetir-n-wrap").classList.toggle("oculto", !e.target.checked));

function abrirEditor(info) {
  editando = info;
  const { items, existente } = info;
  // El formulario se llena con el primer bloque; en un grupo todos comparten los datos.
  const { bloque, detalle } = items[0];
  const n = items.length;
  $("ed-titulo").textContent = existente
    ? (n > 1 ? `Editar reserva (${n} bloques)` : "Editar bloque")
    : (n > 1 ? `Nueva reserva (${n} bloques)` : "Nuevo bloque");
  $("ed-sub").textContent = `${fechaLarga(fecha)} · ${duracionTexto(items)} — ${resumenItems(items)}`;

  const tipo = bloque?.tipo ?? "reserva";
  document.querySelectorAll('input[name="ed-tipo"]').forEach(r => { r.checked = r.value === tipo; });
  $("ed-texto").value    = bloque?.titulo ?? "";
  $("ed-nombre").value   = detalle?.nombre ?? "";
  $("ed-telefono").value = detalle?.telefono ?? "";
  $("ed-email").value    = detalle?.email ?? "";
  $("ed-notas").value    = detalle?.notas ?? "";
  const otros = jugadoresDe(detalle ? { jugadores: detalle.jugadores } : null);
  for (let i = 0; i < MAX_OTROS; i++) {
    $(`ed-j${i}-nombre`).value   = otros[i]?.nombre ?? "";
    $(`ed-j${i}-telefono`).value = otros[i]?.telefono ?? "";
  }
  $("ed-repetir-chk").checked = false;
  $("ed-repetir-n-wrap").classList.add("oculto");
  $("ed-repetir").classList.toggle("oculto", existente);
  $("btn-liberar").classList.toggle("oculto", !existente);
  $("btn-liberar").textContent = n > 1 ? `Liberar ${n} bloques` : "Liberar";
  $("btn-liberar-serie").classList.toggle("oculto", !bloque?.serie);
  $("btn-liberar-serie").textContent = n > 1 ? "Liberar serie completa" : "Liberar serie";
  $("msg-bloque").textContent = "";
  actualizarVisibilidadDetalle();
  $("dlg-bloque").showModal();
  $("ed-texto").focus();
}

function cerrarEditor() { $("dlg-bloque").close(); editando = null; }
$("btn-cancelar").addEventListener("click", cerrarEditor);

const rutaBloque  = (cancha, f, clave) => `${RAIZ}/bloques/${CLUB}/${cancha}/${f}/${clave}`;
const rutaDetalle = (cancha, f, clave) => `${RAIZ}/detalle/${CLUB}/${cancha}/${f}/${clave}`;

function datosFormulario() {
  const tipo = tipoElegido();
  const bloque = { tipo };
  const titulo = $("ed-texto").value.trim();
  if (titulo) bloque.titulo = titulo;

  let detalle = null;
  if (TIPOS[tipo]?.detalle) {
    const d = {
      nombre:   $("ed-nombre").value.trim(),
      telefono: $("ed-telefono").value.trim(),
      email:    $("ed-email").value.trim(),
      notas:    $("ed-notas").value.trim(),
    };
    for (const k of Object.keys(d)) if (!d[k]) delete d[k];
    const otros = [];
    for (let i = 0; i < MAX_OTROS; i++) {
      const nombre = $(`ed-j${i}-nombre`).value.trim();
      const telefono = $(`ed-j${i}-telefono`).value.trim();
      if (nombre) otros.push(telefono ? { nombre, telefono } : { nombre });
    }
    if (otros.length) d.jugadores = otros;
    if (Object.keys(d).length) detalle = d;
  }
  return { bloque, detalle };
}

function updatesBloque(cancha, f, clave, bloque, detalle, base) {
  const uid = auth.currentUser.uid;
  return {
    [rutaBloque(cancha, f, clave)]: { ...bloque, base, actualizado: serverTimestamp(), actualizadoPor: uid },
    [rutaDetalle(cancha, f, clave)]: detalle,   // null borra el detalle (p.ej. al pasar a mantención)
  };
}

const esConflicto = err => /permission/i.test(err?.code ?? err?.message ?? "");

const nuevaClave = () => push(ref(db, `${RAIZ}/bloques/${CLUB}`)).key;

// Updates de todos los bloques de `items` en la fecha `f`, en un solo objeto (escritura atómica).
// `conBase`: usar la versión abierta de cada bloque (edición) o 0 (bloques nuevos).
function updatesItems(items, f, bloque, detalle, conBase) {
  const updates = {};
  for (const it of items) {
    Object.assign(updates, updatesBloque(it.cancha, f, it.clave, bloque, detalle, conBase ? (it.bloque?.actualizado ?? 0) : 0));
  }
  // El cliente va en la misma escritura atómica: si la reserva choca, tampoco se toca.
  return Object.assign(updates, updatesCliente(detalle));
}

$("form-bloque").addEventListener("submit", async e => {
  e.preventDefault();
  if (!editando) return;
  const { items, existente } = editando;
  const previo = items[0].bloque;
  const { bloque, detalle } = datosFormulario();
  if (!bloque.tipo) { $("msg-bloque").textContent = "Elige un tipo de bloque."; return; }

  const repetir = !existente && $("ed-repetir-chk").checked;
  const semanas = repetir ? Math.min(26, Math.max(1, parseInt($("ed-repetir-n").value, 10) || 0)) : 0;
  if (semanas) bloque.serie = nuevaClave();
  else if (previo?.serie) bloque.serie = previo.serie;
  // Varios bloques tomados juntos quedan unidos por `grupo` (uno distinto por semana)
  const conGrupo = items.length > 1;
  if (existente && previo?.grupo) bloque.grupo = previo.grupo;
  else if (conGrupo) bloque.grupo = nuevaClave();

  $("btn-guardar").disabled = true;
  $("msg-bloque").textContent = "";
  try {
    // Día visible: todos los bloques en una sola escritura atómica
    try {
      await update(ref(db), updatesItems(items, fecha, bloque, detalle, existente));
    } catch (err) {
      $("msg-bloque").textContent = !esConflicto(err)
        ? `No se pudo guardar: ${err.message}`
        : existente
          ? "Otro administrador modificó esta reserva recién. Ciérrala y vuelve a abrirla para ver la versión actual."
          : items.length > 1
            ? "Uno de los bloques elegidos ya fue tomado por otro administrador. No se guardó ninguno; revisa la grilla y vuelve a elegir."
            : "Este bloque ya fue tomado por otro administrador.";
      return;
    }
    // Repeticiones semanales: cada semana se crea completa solo si todos sus bloques están libres
    const ocupadas = [];
    for (let i = 1; i <= semanas; i++) {
      const f = sumarDias(fecha, 7 * i);
      const b = conGrupo ? { ...bloque, grupo: nuevaClave() } : bloque;
      try { await update(ref(db), updatesItems(items, f, b, detalle, false)); }
      catch (err) { if (esConflicto(err)) ocupadas.push(f); else throw err; }
    }
    if (ocupadas.length) {
      alertaSuave(`Se guardó, pero ${ocupadas.length} semana(s) tenían bloques ocupados y no se tocaron: ${ocupadas.map(fechaLarga).join(", ")}.`);
    }
    if (!existente) seleccion.clear();
    cerrarEditor();
    renderGrilla();
  } catch (err) {
    $("msg-bloque").textContent = `No se pudo guardar: ${err.message}`;
  } finally {
    $("btn-guardar").disabled = false;
  }
});

$("btn-liberar").addEventListener("click", async () => {
  if (!editando) return;
  const updates = {};
  for (const { cancha, clave } of editando.items) {
    updates[rutaBloque(cancha, fecha, clave)] = null;
    updates[rutaDetalle(cancha, fecha, clave)] = null;
  }
  try { await update(ref(db), updates); cerrarEditor(); }
  catch (err) { $("msg-bloque").textContent = `No se pudo liberar: ${err.message}`; }
});

$("btn-liberar-serie").addEventListener("click", async () => {
  const serie = editando?.items[0].bloque?.serie;
  if (!serie) return;
  if (!confirm("¿Liberar esta reserva y todas las repeticiones siguientes de la serie?")) return;
  const updates = {};
  // Se revisan hasta 52 semanas hacia adelante, en las mismas canchas y horas;
  // solo se borran los bloques de la misma serie.
  const fechas = Array.from({ length: 53 }, (_, i) => sumarDias(fecha, 7 * i));
  const pares = fechas.flatMap(f => editando.items.map(it => ({ f, ...it })));
  const snaps = await Promise.all(pares.map(p => get(ref(db, rutaBloque(p.cancha, p.f, p.clave)))));
  snaps.forEach((s, i) => {
    if (s.val()?.serie !== serie) return;
    const { cancha, f, clave } = pares[i];
    updates[rutaBloque(cancha, f, clave)] = null;
    updates[rutaDetalle(cancha, f, clave)] = null;
  });
  try { await update(ref(db), updates); cerrarEditor(); }
  catch (err) { $("msg-bloque").textContent = `No se pudo liberar la serie: ${err.message}`; }
});

function alertaSuave(texto) {
  // Mensaje no bloqueante bajo la fecha
  let el = $("aviso");
  if (!el) {
    el = document.createElement("p");
    el.id = "aviso"; el.className = "msg error";
    el.style.marginBottom = "10px";
    $("leyenda").before(el);
  }
  el.textContent = texto;
  setTimeout(() => { if (el.textContent === texto) el.textContent = ""; }, 12000);
}

// ─── Configuración del club ──────────────────────────────────────────────
let canchasEdit = {};   // copia editable de club.canchas

function renderConfig() {
  $("cfg-nombre").value   = club.nombre;
  $("cfg-color").value    = club.color ?? "#1a4fa0";
  $("cfg-apertura").value = club.config.apertura;
  $("cfg-cierre").value   = club.config.cierre === "24:00" ? "23:59" : club.config.cierre;
  $("cfg-duracion").value = club.config.duracionMin;
  canchasEdit = structuredClone(club.canchas ?? {});
  renderTablaCanchas();
  $("msg-club").textContent = "";
  $("msg-club").className = "msg";
}

function renderTablaCanchas() {
  const filas = canchasOrdenadas(canchasEdit, false);
  $("tbody-canchas").innerHTML = filas.map(c => `
    <tr data-id="${esc(c.id)}">
      <td><input type="text" data-k="nombre" value="${esc(c.nombre)}" maxlength="40"></td>
      <td><input type="number" data-k="orden" value="${c.orden ?? ""}"></td>
      <td><input type="checkbox" data-k="activa" ${c.activa !== false ? "checked" : ""}></td>
      <td><code>${esc(c.id)}</code></td>
    </tr>`).join("") || `<tr><td colspan="4" class="vacio">Sin canchas todavía.</td></tr>`;
}

$("tbody-canchas").addEventListener("input", e => {
  const tr = e.target.closest("tr[data-id]");
  if (!tr) return;
  const c = canchasEdit[tr.dataset.id];
  const k = e.target.dataset.k;
  if (k === "activa") c.activa = e.target.checked;
  else if (k === "orden") c.orden = e.target.value === "" ? undefined : Number(e.target.value);
  else c.nombre = e.target.value;
});

$("btn-agregar-cancha").addEventListener("click", () => {
  const nombre = $("nueva-cancha").value.trim();
  if (!nombre) return;
  let id = slug(nombre) || "cancha";
  for (let n = 2; canchasEdit[id]; n++) id = `${slug(nombre)}_${n}`.slice(0, 30);
  const orden = Math.max(0, ...Object.values(canchasEdit).map(c => c.orden ?? 0)) + 1;
  canchasEdit[id] = { nombre, orden, activa: true };
  $("nueva-cancha").value = "";
  renderTablaCanchas();
});
$("nueva-cancha").addEventListener("keydown", e => {
  if (e.key === "Enter") { e.preventDefault(); $("btn-agregar-cancha").click(); }
});

$("btn-guardar-club").addEventListener("click", async () => {
  const msg = $("msg-club");
  if (!$("form-club").reportValidity()) return;
  const apertura = $("cfg-apertura").value;
  const cierre = $("cfg-cierre").value === "23:59" ? "24:00" : $("cfg-cierre").value;
  const duracionMin = Number($("cfg-duracion").value);
  if (apertura >= cierre) { msg.className = "msg error"; msg.textContent = "La apertura debe ser antes del cierre."; return; }
  for (const c of Object.values(canchasEdit)) {
    if (!c.nombre?.trim()) { msg.className = "msg error"; msg.textContent = "Todas las canchas necesitan nombre."; return; }
  }
  const canchas = {};
  for (const [id, c] of Object.entries(canchasEdit)) {
    canchas[id] = { nombre: c.nombre.trim(), activa: c.activa !== false };
    if (Number.isFinite(c.orden)) canchas[id].orden = c.orden;
  }
  try {
    await update(ref(db, `${RAIZ}/clubes/${CLUB}`), {
      nombre: $("cfg-nombre").value.trim(),
      color: $("cfg-color").value,
      config: { ...club.config, apertura, cierre, duracionMin },
      canchas,
    });
    msg.className = "msg ok"; msg.textContent = "Cambios guardados.";
  } catch (err) {
    msg.className = "msg error"; msg.textContent = `No se pudo guardar: ${err.message}`;
  }
});

// ─── Clientes: armar el directorio desde reservas ya hechas ──────────────
// Recorre detalle/{club}, toma el dato más reciente de cada nombre y lo agrega o
// completa en el directorio. No borra clientes existentes.
$("btn-importar-clientes").addEventListener("click", async () => {
  const msg = $("msg-clientes");
  const btn = $("btn-importar-clientes");
  btn.disabled = true;
  msg.className = "msg"; msg.textContent = "Leyendo reservas…";
  try {
    const todo = (await get(ref(db, `${RAIZ}/detalle/${CLUB}`))).val() || {};
    const filas = [];
    for (const porFecha of Object.values(todo))
      for (const [f, porHora] of Object.entries(porFecha))
        for (const [h, det] of Object.entries(porHora))
          for (const d of jugadoresDe(det)) filas.push({ orden: `${f} ${h}`, d });
    filas.sort((a, b) => (a.orden < b.orden ? -1 : 1));

    // Lo más reciente gana, pero sin borrar un teléfono/correo con un dato vacío
    const nuevos = {};
    for (const { d } of filas) {
      const clave = claveCliente(d.nombre);
      if (!clave) continue;
      const c = nuevos[clave] ?? { ...(clientes[clave] ?? {}) };
      c.nombre = d.nombre.trim().slice(0, 80);
      if (d.telefono) c.telefono = d.telefono;
      if (d.email) c.email = d.email;
      nuevos[clave] = c;
    }
    const updates = {};
    for (const [clave, c] of Object.entries(nuevos))
      updates[`${RAIZ}/clientes/${CLUB}/${clave}`] = { ...c, actualizado: serverTimestamp() };
    const n = Object.keys(updates).length;
    if (n) await update(ref(db), updates);
    msg.className = "msg ok";
    msg.textContent = n ? `Listo: ${n} cliente${n === 1 ? "" : "s"} agregado${n === 1 ? "" : "s"} o actualizado${n === 1 ? "" : "s"}.`
                        : "No hay reservas con nombre para importar.";
  } catch (err) {
    msg.className = "msg error"; msg.textContent = `No se pudo importar: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

if (EMULADOR) console.info("[reservas] usando emuladores locales");
