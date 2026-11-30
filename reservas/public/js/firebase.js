// Conexión a Firebase compartida por las vistas de reservas.
// Mismo proyecto que el marcador (scoreview-bfd7a): comparte Auth y Realtime Database.
// Todo lo de reservas vive bajo el nodo /reservas.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getDatabase, connectDatabaseEmulator }
  from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";
import { getAuth, connectAuthEmulator }
  from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";

const firebaseConfig = {
  apiKey:            "AIzaSyB-W42UCKe0smu8hvquOmVl4fGdtBgBiWY",
  authDomain:        "scoreview-bfd7a.firebaseapp.com",
  databaseURL:       "https://scoreview-bfd7a-default-rtdb.firebaseio.com/",
  projectId:         "scoreview-bfd7a",
  storageBucket:     "scoreview-bfd7a.firebasestorage.app",
  messagingSenderId: "535821883948",
  appId:             "1:535821883948:web:da1d271013dfacee4bcf89"
};

export const app  = initializeApp(firebaseConfig);
export const db   = getDatabase(app);
export const auth = getAuth(app);

// En localhost se usan los emuladores (firebase emulators:start).
export const EMULADOR = ["localhost", "127.0.0.1"].includes(location.hostname);
if (EMULADOR) {
  connectDatabaseEmulator(db, location.hostname, 9000);
  connectAuthEmulator(auth, `http://${location.hostname}:9099`, { disableWarnings: true });
}

export const RAIZ = "reservas";
