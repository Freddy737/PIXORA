// Copia los archivos de la app web (raíz del repositorio) a native/www,
// que es la carpeta que Capacitor mete dentro del archivo de Android.
import { cpSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const out = join(here, '..', 'www');
const items = ['index.html', 'privacidad.html', 'manifest.webmanifest', 'css', 'js', 'icons'];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const it of items) {
  const src = join(root, it);
  if (!existsSync(src)) throw new Error(`Falta ${it}`);
  cpSync(src, join(out, it), { recursive: true });
}
console.log('Web copiada a', out);
