// Utilidades de jugadores compartidas (marcador, cuadros, admin).
// El nombre de pila es opcional: hay jugadores cargados solo con apellido.

export const normJ = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/\s+/g, ' ').trim();

// "Juan Pérez" o solo "Pérez" si no tiene nombre
export function nombreCompleto(j) {
  return `${j?.nombre || ''} ${j?.apellidos || ''}`.replace(/\s+/g, ' ').trim();
}

// Asigna a cada jugador una `etiqueta` ÚNICA para el autocompletado, ya que el jugador
// se reconoce por el texto exacto. Si el nombre se repite, agrega en orden lo justo
// para distinguir: club → categoría vigente → número (#1, #2… por orden de alta).
//   lista:     [{ id, nombre, apellidos, club, categoria_id }]
//   nombreCat: id → nombre de la categoría (o '' si no se conoce)
export function asignarEtiquetas(lista, nombreCat = () => '') {
  const extras = [j => j.club || '', j => (j.categoria_id && nombreCat(j.categoria_id)) || ''];
  const grupos = new Map();
  lista.forEach(j => {
    const k = normJ(nombreCompleto(j));
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(j);
  });

  for (const grupo of grupos.values()) {
    const partes = new Map(grupo.map(j => [j, []]));
    const clave = j => normJ(partes.get(j).join(' · '));
    const conteo = () => {
      const c = new Map();
      grupo.forEach(j => c.set(clave(j), (c.get(clave(j)) || 0) + 1));
      return c;
    };
    const hayChoque = () => [...conteo().values()].some(n => n > 1);

    for (const extra of extras) {
      if (!hayChoque()) break;
      grupo.forEach(j => { const v = extra(j); if (v) partes.get(j).push(v); });
    }
    if (hayChoque()) {
      const c = conteo();
      const n = new Map();
      [...grupo].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).forEach(j => {
        const k = clave(j);
        if (c.get(k) < 2) return;
        n.set(k, (n.get(k) || 0) + 1);
        partes.get(j).push(`#${n.get(k)}`);
      });
    }
    grupo.forEach(j => {
      const p = partes.get(j);
      j.etiqueta = p.length ? `${nombreCompleto(j)} (${p.join(' · ')})` : nombreCompleto(j);
    });
  }
  return lista;
}
