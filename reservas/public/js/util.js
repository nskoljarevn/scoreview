// Utilidades sin dependencias de Firebase (fechas, horarios, texto).

export const TIPOS = {
  reserva:    { etiqueta: "Reserva",    detalle: true  },
  clase:      { etiqueta: "Clase",      detalle: true  },
  torneo:     { etiqueta: "Torneo",     detalle: false },
  mantencion: { etiqueta: "Mantención", detalle: false },
  bloqueado:  { etiqueta: "Bloqueado",  detalle: false },
};

export const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// "HH:mm" -> minutos desde medianoche
export const aMin = hhmm => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
// minutos -> "HH:mm"
export const aHora = min => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
// "HHmm" (clave en la BD) <-> "HH:mm"
export const claveAHora = k => `${k.slice(0, 2)}:${k.slice(2)}`;
export const horaAClave = h => h.replace(":", "");

// Bloques de la grilla según la configuración del club.
// Devuelve [{ clave: "0800", inicio: "08:00", fin: "09:30" }, ...]
export function generarSlots({ apertura, cierre, duracionMin }) {
  const slots = [];
  const fin = aMin(cierre);
  for (let t = aMin(apertura); t + duracionMin <= fin; t += duracionMin) {
    slots.push({ clave: horaAClave(aHora(t)), inicio: aHora(t), fin: aHora(t + duracionMin) });
  }
  return slots;
}

// Une los slots de la grilla con bloques guardados que no calzan con ella
// (por ejemplo, si el club cambió la duración después de crearlos).
export function slotsDelDia(config, clavesExistentes) {
  const slots = generarSlots(config);
  const enGrilla = new Set(slots.map(s => s.clave));
  for (const k of clavesExistentes) {
    if (enGrilla.has(k)) continue;
    const ini = claveAHora(k);
    slots.push({ clave: k, inicio: ini, fin: aHora(aMin(ini) + config.duracionMin), fueraDeGrilla: true });
    enGrilla.add(k);
  }
  return slots.sort((a, b) => a.clave.localeCompare(b.clave));
}

// Fechas locales en formato YYYY-MM-DD (sin pasar por UTC)
export function fechaISO(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
export function desdeISO(s) {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}
export function sumarDias(iso, n) {
  const d = desdeISO(iso);
  d.setDate(d.getDate() + n);
  return fechaISO(d);
}
export function fechaLarga(iso) {
  return desdeISO(iso).toLocaleDateString("es-CL", { weekday: "long", day: "numeric", month: "long" });
}

export function canchasOrdenadas(canchas = {}, soloActivas = true) {
  return Object.entries(canchas)
    .map(([id, c]) => ({ id, ...c }))
    .filter(c => !soloActivas || c.activa !== false)
    .sort((a, b) => (a.orden ?? 999) - (b.orden ?? 999) || a.nombre.localeCompare(b.nombre, "es"));
}

// Club en la URL: /{club}/admin  o  ?club={club}
export function clubDesdeUrl() {
  const q = new URLSearchParams(location.search).get("club");
  if (q) return q.toLowerCase();
  const seg = location.pathname.split("/").filter(Boolean);
  return seg.length >= 2 && seg[1] === "admin" ? seg[0].toLowerCase() : null;
}

// Slug para IDs de cancha nuevos
export function slug(s) {
  return String(s).normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 30);
}

// Texto normalizado para comparar nombres: sin tildes, minúsculas, espacios simples
export const normTxt = s => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "")
  .toLowerCase().replace(/\s+/g, " ").trim();

// ID del cliente en reservas/clientes/{club}: derivado del nombre, así
// "Juan Pérez" y "juan perez" son el mismo cliente.
export const claveCliente = nombre =>
  normTxt(nombre).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
