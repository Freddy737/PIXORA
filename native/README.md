# PIXORA para Android (Capacitor)

Esta carpeta empaqueta la app web de la raíz del repositorio como app nativa de Android para Google Play.

- `scripts/copy-web.mjs` copia `index.html`, `privacidad.html`, `css/`, `js/`, `icons/` y el manifest a `www/`.
- `android/` es el proyecto nativo generado por Capacitor (id `io.github.freddy737.pixora`).
- La compilación la hace GitHub Actions (`.github/workflows/android.yml`) en cada cambio de la app:
  - siempre un **APK de prueba** (debug);
  - y, con los secretos `PIXORA_KEYSTORE_BASE64` y `PIXORA_KEYSTORE_PASSWORD`, el **.aab firmado** para subir a Google Play.
- La llave de subida **nunca** se guarda en el repositorio.

Compilar a mano (requiere Node 24, JDK 21 y Android SDK):

```bash
cd native
npm ci
npm run sync
cd android && ./gradlew bundleRelease
```
