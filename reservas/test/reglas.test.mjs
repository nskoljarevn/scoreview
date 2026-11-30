import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { ref, set, update, get, serverTimestamp } from "firebase/database";
import fs from "node:fs";

const rules = fs.readFileSync(new URL("../../database.rules.json", import.meta.url), "utf8");
const seed = JSON.parse(fs.readFileSync(new URL("../seed/bluepadel.json", import.meta.url), "utf8"));
const env = await initializeTestEnvironment({
  projectId: "demo-reservas",
  database: { host: "127.0.0.1", port: 9000, rules },
});

await env.withSecurityRulesDisabled(async ctx => {
  const db = ctx.database();
  await set(ref(db, "reservas/clubes/bluepadel"), seed);
  await set(ref(db, "reservas/clubes/otroclub"), { ...seed, nombre: "Otro" });
  await set(ref(db, "reservas/admins/bluepadel/adminBP"), true);
  await set(ref(db, "reservas/admins/otroclub/adminOtro"), true);
  await set(ref(db, "reservas/superadmins/root"), true);
});

const adminBP = env.authenticatedContext("adminBP").database();
const adminOtro = env.authenticatedContext("adminOtro").database();
const root = env.authenticatedContext("root").database();
const anon = env.unauthenticatedContext().database();
const rando = env.authenticatedContext("rando").database();

const B = (c, f, h) => `reservas/bloques/bluepadel/${c}/${f}/${h}`;
const D = (c, f, h) => `reservas/detalle/bluepadel/${c}/${f}/${h}`;
const nuevo = (uid, extra = {}) => ({ tipo: "reserva", base: 0, actualizado: serverTimestamp(), actualizadoPor: uid, ...extra });

let ok = 0, fail = 0;
async function t(nombre, p) {
  try { await p; ok++; console.log("  ✓", nombre); }
  catch (e) { fail++; console.log("  ✗", nombre, "-", e.message); }
}

console.log("Lectura");
await t("anónimo lee clubes", assertSucceeds(get(ref(anon, "reservas/clubes"))));
await t("anónimo lee bloques", assertSucceeds(get(ref(anon, "reservas/bloques/bluepadel"))));
await t("anónimo NO lee detalle", assertFails(get(ref(anon, "reservas/detalle/bluepadel"))));
await t("admin de otro club NO lee detalle", assertFails(get(ref(adminOtro, "reservas/detalle/bluepadel"))));
await t("admin lee detalle", assertSucceeds(get(ref(adminBP, "reservas/detalle/bluepadel"))));
await t("superadmin lee detalle", assertSucceeds(get(ref(root, "reservas/detalle/bluepadel"))));
await t("usuario lee su propio admin flag", assertSucceeds(get(ref(rando, "reservas/admins/bluepadel/rando"))));
await t("usuario NO lee lista de admins", assertFails(get(ref(rando, "reservas/admins/bluepadel"))));
await t("usuario lee su superadmin flag", assertSucceeds(get(ref(rando, "reservas/superadmins/rando"))));

console.log("Bloques");
await t("admin crea bloque + detalle", assertSucceeds(update(ref(adminBP), {
  [B("cancha_1", "2026-12-01", "0800")]: nuevo("adminBP", { titulo: "Partido" }),
  [D("cancha_1", "2026-12-01", "0800")]: { nombre: "Juan", telefono: "+56 9 1234" },
})));
await t("anónimo NO crea bloque", assertFails(set(ref(anon, B("cancha_1", "2026-12-01", "0930")), nuevo("x"))));
await t("usuario cualquiera NO crea bloque", assertFails(set(ref(rando, B("cancha_1", "2026-12-01", "0930")), nuevo("rando"))));
await t("admin de otro club NO crea", assertFails(set(ref(adminOtro, B("cancha_1", "2026-12-01", "0930")), nuevo("adminOtro"))));
await t("superadmin crea", assertSucceeds(set(ref(root, B("cancha_2", "2026-12-01", "0930")), nuevo("root"))));
await t("NO crear sobre bloque ocupado (base 0)", assertFails(set(ref(adminBP, B("cancha_1", "2026-12-01", "0800")), nuevo("adminBP"))));
// withSecurityRulesDisabled devuelve Promise<void>: el valor se captura dentro del callback.
let actual;
await env.withSecurityRulesDisabled(async ctx => { actual = (await get(ref(ctx.database(), B("cancha_1", "2026-12-01", "0800")))).val(); });
await t("editar con base correcta", assertSucceeds(set(ref(adminBP, B("cancha_1", "2026-12-01", "0800")), nuevo("adminBP", { base: actual.actualizado, tipo: "clase" }))));
await t("editar con base vieja falla (conflicto)", assertFails(set(ref(adminBP, B("cancha_1", "2026-12-01", "0800")), nuevo("adminBP", { base: actual.actualizado }))));
await t("cancha inexistente falla", assertFails(set(ref(adminBP, B("cancha_9", "2026-12-01", "0800")), nuevo("adminBP"))));
await t("fecha inválida falla", assertFails(set(ref(adminBP, B("cancha_1", "2026-13-01", "0800")), nuevo("adminBP"))));
await t("hora inválida falla", assertFails(set(ref(adminBP, B("cancha_1", "2026-12-01", "2500")), nuevo("adminBP"))));
await t("tipo inválido falla", assertFails(set(ref(adminBP, B("cancha_1", "2026-12-02", "0800")), nuevo("adminBP", { tipo: "fiesta" }))));
await t("actualizadoPor ajeno falla", assertFails(set(ref(adminBP, B("cancha_1", "2026-12-02", "0800")), nuevo("otro"))));
await t("timestamp falso falla", assertFails(set(ref(adminBP, B("cancha_1", "2026-12-02", "0800")), nuevo("adminBP", { actualizado: 123 }))));
await t("campo extra falla", assertFails(set(ref(adminBP, B("cancha_1", "2026-12-02", "0800")), nuevo("adminBP", { precio: 1 }))));
await t("detalle campo extra falla", assertFails(set(ref(adminBP, D("cancha_1", "2026-12-02", "0800")), { rut: "1-9" })));
await t("admin libera bloque", assertSucceeds(update(ref(adminBP), { [B("cancha_2", "2026-12-01", "0930")]: null, [D("cancha_2", "2026-12-01", "0930")]: null })));
await t("admin NO borra día completo", assertFails(set(ref(adminBP, "reservas/bloques/bluepadel/cancha_1/2026-12-01"), null)));

console.log("Varios bloques a la vez");
const G = (uid, grupo) => nuevo(uid, { grupo });
await t("admin toma 3 bloques seguidos + otra cancha en un update", assertSucceeds(update(ref(adminBP), {
  [B("cancha_1", "2026-12-03", "1000")]: G("adminBP", "g1"),
  [B("cancha_1", "2026-12-03", "1030")]: G("adminBP", "g1"),
  [B("cancha_1", "2026-12-03", "1100")]: G("adminBP", "g1"),
  [B("cancha_2", "2026-12-03", "1000")]: G("adminBP", "g1"),
  [D("cancha_1", "2026-12-03", "1000")]: { nombre: "Ana" },
})));
await t("grupo que pisa un bloque ocupado falla", assertFails(update(ref(adminBP), {
  [B("cancha_1", "2026-12-03", "0930")]: G("adminBP", "g2"),
  [B("cancha_1", "2026-12-03", "1000")]: G("adminBP", "g2"),
})));
let libre;
await env.withSecurityRulesDisabled(async ctx => { libre = (await get(ref(ctx.database(), B("cancha_1", "2026-12-03", "0930")))).exists(); });
await t("…y no deja ningún bloque a medias", Promise.resolve().then(() => { if (libre) throw new Error("0930 quedó escrito"); }));
await t("grupo inválido falla", assertFails(set(ref(adminBP, B("cancha_1", "2026-12-04", "0800")), nuevo("adminBP", { grupo: 5 }))));
await t("admin libera el grupo completo", assertSucceeds(update(ref(adminBP), {
  [B("cancha_1", "2026-12-03", "1000")]: null, [B("cancha_1", "2026-12-03", "1030")]: null,
  [B("cancha_1", "2026-12-03", "1100")]: null, [B("cancha_2", "2026-12-03", "1000")]: null,
  [D("cancha_1", "2026-12-03", "1000")]: null,
})));

console.log("Clubes");
await t("admin edita config", assertSucceeds(update(ref(adminBP, "reservas/clubes/bluepadel"), { config: { apertura: "07:00", cierre: "24:00", duracionMin: 60, zonaHoraria: "America/Santiago" } })));
await t("admin agrega cancha", assertSucceeds(update(ref(adminBP, "reservas/clubes/bluepadel"), { "canchas/cancha_4": { nombre: "Cancha 4", orden: 4, activa: true } })));
await t("config apertura >= cierre falla", assertFails(update(ref(adminBP, "reservas/clubes/bluepadel"), { config: { apertura: "23:00", cierre: "08:00", duracionMin: 60 } })));
await t("admin NO borra club", assertFails(set(ref(adminBP, "reservas/clubes/bluepadel"), null)));
await t("admin NO edita otro club", assertFails(update(ref(adminBP, "reservas/clubes/otroclub"), { nombre: "Hack" })));
await t("admin NO crea club", assertFails(set(ref(adminBP, "reservas/clubes/nuevo"), seed)));
await t("superadmin crea club", assertSucceeds(set(ref(root, "reservas/clubes/nuevo"), seed)));
await t("admin NO se da admin de otro club", assertFails(set(ref(adminBP, "reservas/admins/otroclub/adminBP"), true)));
await t("admin NO se hace superadmin", assertFails(set(ref(adminBP, "reservas/superadmins/adminBP"), true)));
await t("superadmin asigna admin", assertSucceeds(set(ref(root, "reservas/admins/nuevo/rando"), true)));

console.log("Clientes");
const C = id => `reservas/clientes/bluepadel/${id}`;
const cli = (extra = {}) => ({ nombre: "Juan Pérez", telefono: "+56 9 1234", actualizado: serverTimestamp(), ...extra });
await t("admin guarda cliente", assertSucceeds(set(ref(adminBP, C("juan-perez")), cli())));
await t("admin guarda reserva + cliente juntos", assertSucceeds(update(ref(adminBP), {
  [B("cancha_3", "2026-12-05", "0800")]: nuevo("adminBP"),
  [D("cancha_3", "2026-12-05", "0800")]: { nombre: "Ana" },
  [C("ana")]: { nombre: "Ana", actualizado: serverTimestamp() },
})));
await t("admin lee clientes", assertSucceeds(get(ref(adminBP, "reservas/clientes/bluepadel"))));
await t("superadmin lee y escribe clientes", assertSucceeds(set(ref(root, C("pedro")), cli({ nombre: "Pedro" }))));
await t("anónimo NO lee clientes", assertFails(get(ref(anon, "reservas/clientes/bluepadel"))));
await t("usuario cualquiera NO lee clientes", assertFails(get(ref(rando, "reservas/clientes/bluepadel"))));
await t("admin de otro club NO lee clientes", assertFails(get(ref(adminOtro, "reservas/clientes/bluepadel"))));
await t("admin de otro club NO escribe clientes", assertFails(set(ref(adminOtro, C("x")), cli())));
await t("anónimo NO escribe clientes", assertFails(set(ref(anon, C("x")), cli())));
await t("clave inválida falla", assertFails(set(ref(adminBP, C("Juan Pérez")), cli())));
await t("campo extra falla", assertFails(set(ref(adminBP, C("juan-perez")), cli({ rut: "1-9" }))));
await t("nombre vacío falla", assertFails(set(ref(adminBP, C("juan-perez")), cli({ nombre: "" }))));
await t("sin actualizado falla", assertFails(set(ref(adminBP, C("juan-perez")), { nombre: "Juan" })));
await t("reserva que choca no deja cliente a medias", assertFails(update(ref(adminBP), {
  [B("cancha_3", "2026-12-05", "0800")]: nuevo("adminBP"),
  [C("colado")]: { nombre: "Colado", actualizado: serverTimestamp() },
})));

await t("admin de otro club NO borra cliente", assertFails(set(ref(adminOtro, C("juan-perez")), null)));
await t("anónimo NO borra cliente", assertFails(set(ref(anon, C("juan-perez")), null)));
await t("admin renombra cliente (nueva clave + borra vieja)", assertSucceeds(update(ref(adminBP), {
  [C("juan-perez-soto")]: cli({ nombre: "Juan Pérez Soto" }),
  [C("juan-perez")]: null,
})));
await t("admin elimina cliente", assertSucceeds(set(ref(adminBP, C("juan-perez-soto")), null)));

console.log("Jugadores por reserva");
await t("detalle con titular + 3 jugadores", assertSucceeds(update(ref(adminBP), {
  [B("cancha_3", "2026-12-06", "0800")]: nuevo("adminBP"),
  [D("cancha_3", "2026-12-06", "0800")]: { nombre: "Ana", jugadores: [{ nombre: "Bea", telefono: "+56 9 1" }, { nombre: "Caro" }, { nombre: "Dani" }] },
})));
await t("NO más de 4 jugadores", assertFails(set(ref(adminBP, D("cancha_3", "2026-12-06", "0800")),
  { nombre: "Ana", jugadores: [{ nombre: "B" }, { nombre: "C" }, { nombre: "D" }, { nombre: "E" }] })));
await t("jugador sin nombre falla", assertFails(set(ref(adminBP, D("cancha_3", "2026-12-06", "0800")),
  { nombre: "Ana", jugadores: [{ telefono: "123" }] })));
await t("jugador con campo extra falla", assertFails(set(ref(adminBP, D("cancha_3", "2026-12-06", "0800")),
  { nombre: "Ana", jugadores: [{ nombre: "B", rut: "1-9" }] })));

console.log("Marcador intacto");
await t("anónimo sigue leyendo canchas del marcador", assertSucceeds(get(ref(anon, "canchas"))));

console.log(`\n${ok} ok, ${fail} fallidos`);
await env.cleanup();
process.exit(fail ? 1 : 0);
