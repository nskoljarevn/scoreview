// Administración de reservas de un club: agenda de bloques por cancha y día,
// y configuración del club (horario, duración de bloque, canchas).
//
// Modelo en Realtime Database (todo bajo /reservas):
//   clubes/{club}                      nombre, color, config{apertura,cierre,duracionMin,zonaHoraria}, canchas{id:{nombre,orden,activa}}
//   admins/{club}/{uid}: true          quién administra el club (se asigna por consola/CLI)
//   superadmins/{uid}: true            administra todos los clubes (se asigna por consola/CLI)
//   bloques/{club}/{cancha}/{fecha}/{HHmm}   público: tipo, titulo, serie, base, actualizado, actualizadoPor
//   detalle/{club}/{cancha}/{fecha}/{HHmm}   solo admins: nombre, telefono, email, notas
//
// Concurrencia: cada escritura de un bloque manda `base` = `actualizado` que tenía
// cuando se abrió (0 si estaba libre). Las reglas rechazan la escritura si alguien
// lo modificó entremedio, así dos admins no pueden pisarse ni tomar el mismo bloque.
import { db, auth, RAIZ, EMULADOR } from "./firebase.js";
import { ref, get, onValue, update, push, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";
import { onAuthStateChanged, signInWithEmailAndPassword, signOut, sendPasswordResetEmail }
  from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";
import { TIPOS, esc, slotsDelDia, claveAHora, fechaISO, sumarDias, fechaLarga,
         canchasOrdenadas, clubDesdeUrl, slug } from "./util.js";

const $ = id => document.getElementById(id);
const CLUB = clubDesdeUrl();

let club = null;              // datos de /reservas/clubes/{CLUB}
let fecha = fechaISO(new Date());
let bloques = {};             // { canchaId: { HHmm: bloque } } del día visible
let detalles = {};            // { canchaId: { HHmm: detalle } }
let desuscribir = [];         // listeners del día visible
let editando = null;          // { cancha, clave, inicio, fin, bloque, detalle }

// ─── Pantallas ───────────────────────────────────────────────────────────
const PANTALLAS = ["pantalla-cargando", "pantalla-mensaje", "pantalla-login", "vista-agenda", "vista-club"];
function mostrar(id) {
  for (const p of PANTALLAS) $(p).classList.toggle("oculto", p !== id);
  const dentro = id === "vista-agenda" || id === "vista-club";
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
  mostrar("vista-agenda");
  irA(fecha);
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
    else { mostrar("vista-agenda"); renderGrilla(); }
  });
}

// ─── Agenda: navegación de fechas ────────────────────────────────────────
function irA(nueva) {
  fecha = nueva;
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
  for (const s of slots) {
    html += `<div class="hora${s.fueraDeGrilla ? " fuera" : ""}" title="${s.fueraDeGrilla ? "Fuera de la grilla actual" : ""}">
      ${s.inicio}<small>${s.fin}</small></div>`;
    for (const c of canchas) {
      const b = bloques[c.id]?.[s.clave];
      const d = detalles[c.id]?.[s.clave];
      const attrs = `data-cancha="${esc(c.id)}" data-clave="${s.clave}" data-inicio="${s.inicio}" data-fin="${s.fin}"`;
      if (!b) {
        html += `<div class="celda"><button ${attrs} aria-label="${esc(c.nombre)} ${s.inicio} libre"><span class="libre">Libre</span></button></div>`;
      } else {
        const t = TIPOS[b.tipo] ?? { etiqueta: b.tipo };
        html += `<div class="celda"><button class="ocupado" ${attrs} style="--c: var(--t-${b.tipo}); --cbg: var(--t-${b.tipo}-bg)">
          <span class="tipo">${esc(t.etiqueta)}</span>
          ${b.titulo ? `<span class="titulo">${esc(b.titulo)}</span>` : ""}
          ${d?.nombre ? `<span class="quien">${esc(d.nombre)}</span>` : ""}
          ${b.serie ? `<span class="serie">↻ semanal</span>` : ""}
        </button></div>`;
      }
    }
  }
  grilla.innerHTML = html;
}

$("grilla").addEventListener("click", e => {
  const btn = e.target.closest("button[data-cancha]");
  if (!btn) return;
  const { cancha, clave, inicio, fin } = btn.dataset;
  abrirEditor({
    cancha, clave, inicio, fin,
    bloque: bloques[cancha]?.[clave] ?? null,
    detalle: detalles[cancha]?.[clave] ?? null,
  });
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
  const { cancha, inicio, fin, bloque, detalle } = info;
  const nombreCancha = club.canchas?.[cancha]?.nombre ?? cancha;
  $("ed-titulo").textContent = bloque ? "Editar bloque" : "Nuevo bloque";
  $("ed-sub").textContent = `${nombreCancha} · ${fechaLarga(fecha)} · ${inicio}–${fin}`;

  const tipo = bloque?.tipo ?? "reserva";
  document.querySelectorAll('input[name="ed-tipo"]').forEach(r => { r.checked = r.value === tipo; });
  $("ed-texto").value    = bloque?.titulo ?? "";
  $("ed-nombre").value   = detalle?.nombre ?? "";
  $("ed-telefono").value = detalle?.telefono ?? "";
  $("ed-email").value    = detalle?.email ?? "";
  $("ed-notas").value    = detalle?.notas ?? "";
  $("ed-repetir-chk").checked = false;
  $("ed-repetir-n-wrap").classList.add("oculto");
  $("ed-repetir").classList.toggle("oculto", !!bloque);
  $("btn-liberar").classList.toggle("oculto", !bloque);
  $("btn-liberar-serie").classList.toggle("oculto", !bloque?.serie);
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

$("form-bloque").addEventListener("submit", async e => {
  e.preventDefault();
  if (!editando) return;
  const { cancha, clave, bloque: previo } = editando;
  const { bloque, detalle } = datosFormulario();
  if (!bloque.tipo) { $("msg-bloque").textContent = "Elige un tipo de bloque."; return; }

  const repetir = !previo && $("ed-repetir-chk").checked;
  const semanas = repetir ? Math.min(26, Math.max(1, parseInt($("ed-repetir-n").value, 10) || 0)) : 0;
  if (semanas) bloque.serie = push(ref(db, `${RAIZ}/bloques/${CLUB}`)).key;
  else if (previo?.serie) bloque.serie = previo.serie;

  $("btn-guardar").disabled = true;
  $("msg-bloque").textContent = "";
  try {
    // Bloque principal: base = versión que se abrió (0 si estaba libre)
    try {
      await update(ref(db), updatesBloque(cancha, fecha, clave, bloque, detalle, previo?.actualizado ?? 0));
    } catch (err) {
      $("msg-bloque").textContent = esConflicto(err)
        ? "Otro administrador modificó este bloque recién. Ciérralo y vuelve a abrirlo para ver la versión actual."
        : `No se pudo guardar: ${err.message}`;
      return;
    }
    // Repeticiones semanales: cada una solo se crea si ese bloque está libre
    const ocupadas = [];
    for (let i = 1; i <= semanas; i++) {
      const f = sumarDias(fecha, 7 * i);
      try { await update(ref(db), updatesBloque(cancha, f, clave, bloque, detalle, 0)); }
      catch (err) { if (esConflicto(err)) ocupadas.push(f); else throw err; }
    }
    if (ocupadas.length) {
      alertaSuave(`Se guardó, pero ${ocupadas.length} semana(s) ya estaban ocupadas y no se tocaron: ${ocupadas.map(fechaLarga).join(", ")}.`);
    }
    cerrarEditor();
  } catch (err) {
    $("msg-bloque").textContent = `No se pudo guardar: ${err.message}`;
  } finally {
    $("btn-guardar").disabled = false;
  }
});

$("btn-liberar").addEventListener("click", async () => {
  if (!editando) return;
  const { cancha, clave } = editando;
  try {
    await update(ref(db), { [rutaBloque(cancha, fecha, clave)]: null, [rutaDetalle(cancha, fecha, clave)]: null });
    cerrarEditor();
  } catch (err) { $("msg-bloque").textContent = `No se pudo liberar: ${err.message}`; }
});

$("btn-liberar-serie").addEventListener("click", async () => {
  if (!editando?.bloque?.serie) return;
  const { cancha, clave, bloque: { serie } } = editando;
  if (!confirm("¿Liberar este bloque y todas las repeticiones siguientes de la serie?")) return;
  const updates = {};
  // Se revisan hasta 52 semanas hacia adelante; solo se borran las de la misma serie.
  const fechas = Array.from({ length: 53 }, (_, i) => sumarDias(fecha, 7 * i));
  const snaps = await Promise.all(fechas.map(f => get(ref(db, rutaBloque(cancha, f, clave)))));
  snaps.forEach((s, i) => {
    if (s.val()?.serie === serie) {
      updates[rutaBloque(cancha, fechas[i], clave)] = null;
      updates[rutaDetalle(cancha, fechas[i], clave)] = null;
    }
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

if (EMULADOR) console.info("[reservas] usando emuladores locales");
