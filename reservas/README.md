# Reservas de canchas

Sistema de agendamiento multi-club. Vive en el mismo proyecto Firebase que el marcador
(`scoreview-bfd7a`), pero como **sitio de hosting aparte**. Comparte Auth y Realtime Database;
todos sus datos están bajo el nodo `/reservas`.

```
reservas/
├── public/              ← lo que se publica en el sitio de reservas
│   ├── index.html       ← lista de clubes
│   ├── admin.html       ← /{club}/admin: agenda y configuración del club
│   ├── css/reservas.css
│   └── js/ firebase.js · util.js · admin.js
├── seed/bluepadel.json  ← datos iniciales de Bluepadel (3 canchas)
└── test/reglas.test.mjs ← pruebas de las reglas de /reservas
```

## Modelo de datos

| Ruta | Quién lee | Quién escribe | Contenido |
|---|---|---|---|
| `reservas/clubes/{club}` | todos | admin del club (editar), superadmin (crear/borrar) | nombre, color, `config` (apertura, cierre, duracionMin, zonaHoraria), `canchas` |
| `reservas/admins/{club}/{uid}` | el propio usuario, superadmin | superadmin | `true` |
| `reservas/superadmins/{uid}` | el propio usuario | solo consola / CLI | `true` |
| `reservas/bloques/{club}/{cancha}/{YYYY-MM-DD}/{HHmm}` | todos | admin del club | tipo, titulo, serie, grupo, base, actualizado, actualizadoPor |
| `reservas/detalle/{club}/{cancha}/{YYYY-MM-DD}/{HHmm}` | admin del club | admin del club | nombre, telefono, email (titular), notas, `jugadores: [{nombre, telefono?}]` (hasta 3 más) |
| `reservas/clientes/{club}/{claveCliente}` | admin del club | admin del club | nombre, telefono, email, actualizado |

- **Bloques públicos, detalle privado.** La ocupación se puede mostrar a cualquiera; los datos
  personales (nombre, teléfono, correo) quedan en `detalle`, que solo ven los admins del club.
- **Sin pisarse.** Cada escritura de un bloque lleva `base` = el `actualizado` que tenía al abrirlo
  (0 si estaba libre). Las reglas rechazan la escritura si cambió entremedio, así que dos admins no
  pueden tomar el mismo bloque ni sobrescribirse.
- **Varios bloques a la vez.** En la agenda se eligen varias celdas libres (de distintas canchas y
  horas) y se reservan juntas en un solo update multi-ruta, que es atómico: si alguna ya se ocupó,
  no se guarda ninguna. Quedan unidas por `grupo`, se muestran como una sola reserva y se editan o
  liberan juntas.
- **Directorio de clientes por club.** Al guardar una reserva con nombre, el cliente se agrega o
  actualiza en `clientes`, en la misma escritura atómica que la reserva. En las reservas siguientes el
  nombre se autocompleta y también se rellenan el teléfono y el correo. La clave sale del nombre
  normalizado (`claveCliente` en `util.js`), así que "Juan Pérez" y "juan perez" son el mismo
  cliente. Es privado y está separado del catálogo `/jugadores` del marcador (público, de tenis). La
  pestaña Clientes muestra el directorio con un buscador. Desde ahí cada cliente se puede editar
  (si se cambia el nombre a uno que ya existe, se ofrece unir ambos) o eliminar, sin tocar las
  reservas ya guardadas, y "Armar desde reservas anteriores" lo llena con lo que ya hay en `detalle`.
- **Grilla por club.** Los bloques se generan desde `apertura`, `cierre` y `duracionMin`. Si se
  cambia la duración, los bloques ya creados que no calzan se siguen mostrando (hora en ámbar).
- **Canchas**: no se borran desde la UI, se desactivan, para no perder el historial.

## Puesta en marcha (una vez)

1. **Sitio de hosting**: se usa `reservas-admin` (ya creado en el proyecto). Si se cambia por otro,
   créalo y apunta el target a él:
   ```bash
   firebase hosting:sites:create <sitio>
   firebase target:apply hosting reservas <sitio>
   ```
2. **Activar Email/Password** en Firebase Console → Authentication → Sign-in method.
3. **Publicar reglas y crear el club**:
   ```bash
   firebase deploy --only database
   firebase database:set /reservas/clubes/bluepadel reservas/seed/bluepadel.json
   ```
   > `firebase deploy --only database` publica **todo** `database.rules.json`, incluidas las
   > reglas del marcador. Es el mismo archivo de siempre con el bloque `reservas` agregado.
4. **Crear la cuenta del admin** de Bluepadel en Authentication → Users → Add user, copiar su
   UID y darle acceso:
   ```bash
   firebase database:set /reservas/admins/bluepadel/<UID> --data true
   ```
   Para ti, como encargado de la plataforma, en todos los clubes:
   ```bash
   firebase database:set /reservas/superadmins/<TU_UID> --data true
   ```
   Si alguien entra sin permiso, la pantalla le muestra su UID para que se lo envíe al encargado.
5. **Publicar el sitio**:
   ```bash
   firebase deploy --only hosting:reservas
   ```
   Admin de Bluepadel: `https://reservas-admin.web.app/bluepadel/admin`

## Agregar otro club

```bash
# copiar seed/bluepadel.json, ajustar nombre, color, horario y canchas
firebase database:set /reservas/clubes/<club-id> reservas/seed/<club-id>.json
firebase database:set /reservas/admins/<club-id>/<UID> --data true
```
El ID del club va en la URL: minúsculas, números y guiones (`/^[a-z0-9-]{2,40}$/`).

## Desarrollo local

```bash
firebase emulators:start          # auth :9099, database :9000, hosting :5000, UI :4000
```
En `localhost` la app se conecta sola a los emuladores. Carga el seed y crea un usuario desde la
UI de emuladores (http://localhost:4000), y entra a `http://localhost:5000/bluepadel/admin`.

Pruebas de reglas (levantan el emulador de base de datos):
```bash
npm install
npm run test:reglas
```

## Deploy de cada sitio

```bash
firebase deploy --only hosting:marcadores
firebase deploy --only hosting:reservas
```
Un `firebase deploy` sin `--only` publica ambos sitios **y** las reglas.

## Pendiente / próximos pasos

- Vista pública de disponibilidad por club (`/{club}`), leyendo solo `bloques`.
- Reserva por parte de socios (requiere decidir: cuentas de socios, confirmación, pagos).
- Vínculo con el marcador: asociar cada cancha del club con una cancha de `/canchas` del
  marcador para abrir el partido desde la reserva.
- Los datos de `detalle` y `clientes` son datos personales (Ley 21.719): definir retención y aviso de privacidad.
