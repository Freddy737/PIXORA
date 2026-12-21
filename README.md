# PIXORA · Editor de pixel art y Color por Número

Aplicación web progresiva (PWA) para crear pixel art y convertir cualquier imagen
en una hoja de **colorear por números** estilo pixel art. Funciona en móvil,
tablet y escritorio, también sin conexión. Toda la interfaz está en español.

Está hecha con HTML, CSS y JavaScript moderno (módulos ES), **sin dependencias
ni paso de compilación**.

---

## Cómo ejecutarla

Los módulos ES y el service worker necesitan servirse por HTTP (no funcionan
abriendo `index.html` con doble clic). Elige una opción:

**Con Node.js**
```bash
cd pixora
npx serve .
# abre la dirección que aparece, p. ej. http://localhost:3000
```

**Con Python 3**
```bash
cd pixora
python3 -m http.server 8080
# abre http://localhost:8080
```

**Publicarla en internet (para instalarla en el móvil)**
Sube la carpeta tal cual a cualquier hosting estático con HTTPS: GitHub Pages,
Netlify (arrastrar y soltar la carpeta), Vercel o Cloudflare Pages. Después,
en el móvil: menú del navegador → «Añadir a pantalla de inicio» / «Instalar
aplicación». En escritorio aparece la opción «Instalar aplicación» en el menú ⋮
de la propia app.

> Si publicas cambios, sube el número de `VERSION` en `sw.js` para que los
> usuarios reciban la versión nueva.

---

## Funciones

### Dibujo libre
- Lienzos de 16, 32, 48, 64, 128 o tamaño personalizado (hasta 256×256).
- Pincel (tamaños 1–6), borrador, relleno, cuentagotas y herramienta mover.
- Selector de color completo (rueda, HEX y RGB), paleta de 48 colores y
  «Mis colores» personalizados (se guardan).
- Zoom con rueda, botones o pellizco; desplazamiento con Espacio + arrastrar,
  botón central del ratón, herramienta Mover o dos dedos.
- Deshacer / rehacer (100 pasos), cuadrícula, espejo horizontal y vertical.
- Importar PNG/JPG/WEBP (las imágenes grandes se reducen a 128 px).
- Descarga PNG con escala entera (1×–32×), píxeles perfectamente nítidos.

### Color por número
1. Sube una imagen (JPG, PNG, WEBP; también arrastrando).
2. Elige el ancho del grid (16–128 celdas) y el número máximo de colores (6–32).
3. Vista previa al instante; pulsa **Crear plantilla**.
4. **Plantilla**: celdas blancas con el número centrado, líneas grises finas.
   **Coloreada**: la solución en pixel art.
5. Leyenda fija abajo (scroll horizontal) con número grande, código HEX y
   progreso de cada color; al tocar un color queda seleccionado para pintar.
6. Pinta tocando o arrastrando. Opciones: resaltar las celdas del número
   seleccionado, «Solo correctas» (impide errores), ocultar números,
   rellenar automáticamente todas las celdas de un número, reiniciar.
7. Indicador de % completado; aviso al terminar cada color y la hoja.
8. Descargas: plantilla en blanco, versión coloreada, leyenda, hoja completa
   imprimible (plantilla + leyenda) y tu progreso.

### General
- Galería local con miniaturas: abrir, renombrar, compartir (JSON) y eliminar.
- Autoguardado continuo: al recargar o cerrar el navegador no se pierde nada.
- Compartir proyectos como archivo `.pixora.json` e importarlos.
- Tema oscuro por defecto y tema claro (menú ⋮).
- Funciona sin conexión gracias al service worker.

### Atajos de teclado
| Tecla | Acción |
|---|---|
| Ctrl+Z / Ctrl+Y (o Ctrl+Mayús+Z) | Deshacer / rehacer |
| Ctrl+S | Guardar en la galería |
| Ctrl+O | Abrir galería |
| Espacio + arrastrar | Mover lienzo |
| + / − / 0 | Acercar / alejar / ajustar |
| B, E, F, I, H | Pincel, borrador, relleno, cuentagotas, mover |
| G, X, Y | Cuadrícula, espejo horizontal, espejo vertical |
| [ / ] | Tamaño del pincel |
| Alt + clic / clic derecho | Cuentagotas / borrar |
| 1–9, ← → | Elegir color (color por número) |
| N, V | Ocultar números, cambiar plantilla/coloreada |

---

## Estructura del código

```
pixora/
├── index.html            Interfaz (barra superior, modos, diálogos, iconos SVG)
├── manifest.webmanifest  Manifiesto PWA
├── sw.js                 Service worker (modo sin conexión)
├── css/styles.css        Estilos, temas claro/oscuro y responsive
├── icons/                Iconos de la app
└── js/
    ├── app.js            Arranque, modos, galería, tema, atajos, JSON, PWA
    ├── viewport.js       Lienzo canvas con zoom, pan, pellizco y entrada unificada
    ├── drawMode.js       Modo Dibujo libre (herramientas, paleta, historial)
    ├── cbnMode.js        Modo Color por número (plantilla, leyenda, progreso)
    ├── imageProcessing.js Pixelado, cuantización (Median Cut + k-means) y anti-ruido
    ├── exporter.js       Generación de PNG (plantilla, coloreada, leyenda, hoja)
    ├── storage.js        localStorage, serialización compacta y galería
    ├── history.js        Deshacer / rehacer
    ├── palettes.js       Paleta predefinida
    ├── ui.js             Diálogos, avisos y menús
    └── utils.js          Utilidades de color, RLE, descargas, etc.
```

### Decisiones técnicas
- **Canvas en lugar de grid de divs**: con 128×128 = 16 384 celdas, el canvas
  solo dibuja lo visible y pinta al instante incluso en móviles. Los números se
  pre-renderizan como glifos y se reutilizan.
- **Cuantización**: la imagen se reduce primero por mitades y luego se promedia
  por bloques (sin aliasing). Los colores se agrupan con *Median Cut*, se
  refinan con *k-means* usando una distancia perceptual («redmean») y se unen los
  casi idénticos. El número 1 es el color más usado.
- **Almacenamiento compacto**: los píxeles se guardan como índices de paleta con
  compresión RLE, así caben muchos proyectos en el límite de localStorage
  (≈5 MB). Si se llena, la app avisa.
- **Exportación nítida**: escalas enteras y `imageSmoothingEnabled = false`.

## Speed art

PIXORA graba cada trazo automáticamente (en Dibujo libre y en Color por número). En **Descargar → Speed art** puedes ver tu dibujo en cámara rápida, con el tiempo real de dibujo, y descargarlo como video (MP4 o WebM según el navegador) o como GIF. La grabación se guarda con el proyecto y viaja en el JSON compartido.

## Herramientas de animación

- **Capas**: añadir, duplicar, ocultar, reordenar, renombrar y combinar. Cada fotograma guarda su propio contenido por capa.
- **Selección y Mover** (M / V): selecciona un área y arrástrala; las flechas mueven 1 píxel. Copiar, cortar y pegar (Ctrl+C/X/V) entre fotogramas y capas, voltear y rotar 90°.
- **Formas**: línea (L), rectángulo (R) y elipse (C), con el tamaño de pincel y el espejo.
- **Duración por fotograma**: cada fotograma puede durar distinto (también en el GIF exportado).
- Lienzos de hasta 512×512.

## Herramientas pro (v1.9.0)
- **Almacenamiento grande (IndexedDB)**: los proyectos ya no dependen del límite de ~5 MB de localStorage; los datos antiguos se migran solos. Archivos **.pixora** para guardar y abrir proyectos completos (capas, etiquetas y audio incluidos).
- **Pixel perfect** y **presión del lápiz** (Apple Pencil / stylus) en el pincel.
- **Opacidad por capa** y **etiquetas** en la línea de tiempo (p. ej. «caminar», «saltar»), con reproducción y exportación por etiqueta.
- **Tramado** (T) y **Sombreado** (S): oscurecer o aclarar con desplazamiento de tono; clic derecho invierte.
- **Reemplazar color** (todo, capa o fotograma) y **paletas**: importar .hex/.gpl/.pal/.txt o imágenes, exportar .hex, extraer del dibujo.
- **Pista de audio** sincronizada con la animación.
- **Video de la animación** (MP4/WebM) con audio, escala y fondo configurables.
- **Hoja de sprites + JSON** (formato compatible con Aseprite) para Unity, Godot, Phaser, etc.
