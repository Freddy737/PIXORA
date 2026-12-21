/**
 * Utilidades generales: colores, descargas, codificación compacta, etc.
 *
 * Formato interno de color: entero sin signo 0xAARRGGBB.
 *   - 0 representa "transparente".
 *   - Los colores opacos siempre llevan alfa 0xFF.
 */

export const TRANSPARENT = 0;

export const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

export function rgbToInt(r, g, b) {
  return ((0xff << 24) | (r << 16) | (g << 8) | b) >>> 0;
}

export function intToRgb(c) {
  return [(c >>> 16) & 255, (c >>> 8) & 255, c & 255];
}

export function intToHex(c) {
  return '#' + (c & 0xffffff).toString(16).padStart(6, '0');
}

/** Convierte "#abc", "abc", "#aabbcc" o "aabbcc" a entero. Devuelve null si no es válido. */
export function hexToInt(hex) {
  if (typeof hex !== 'string') return null;
  let h = hex.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(h)) h = h.split('').map((ch) => ch + ch).join('');
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return (0xff000000 | parseInt(h, 16)) >>> 0;
}

/** Luminancia relativa aproximada (0..1). */
export function luminance(r, g, b) {
  const f = (v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** Color de texto (negro o blanco) con mejor contraste sobre el color dado. */
export function contrastColor(c) {
  const [r, g, b] = intToRgb(c);
  return luminance(r, g, b) > 0.36 ? '#141414' : '#ffffff';
}

export function debounce(fn, ms) {
  let t = null;
  const d = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => { t = null; fn(...args); }, ms);
  };
  d.flush = (...args) => {
    if (t !== null) { clearTimeout(t); t = null; fn(...args); }
  };
  return d;
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function sanitizeFilename(name) {
  return (name || 'pixora').trim().replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '_').slice(0, 60) || 'pixora';
}

/** true cuando PIXORA corre como app nativa (Capacitor, versión de Google Play). */
export function isNativeApp() {
  const C = window.Capacitor;
  return !!(C && typeof C.isNativePlatform === 'function' && C.isNativePlatform());
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/**
 * En la app nativa el WebView de Android no descarga enlaces <a download>,
 * así que se guarda el archivo en la caché y se abre el menú «Compartir»
 * (desde ahí el usuario elige Guardar en Archivos, Drive, WhatsApp, etc.).
 */
async function shareNative(blob, filename) {
  const { Filesystem, Share } = window.Capacitor.Plugins;
  const data = await blobToBase64(blob);
  const res = await Filesystem.writeFile({ path: filename, data, directory: 'CACHE' });
  await Share.share({ title: filename, files: [res.uri], dialogTitle: 'Guardar o compartir' });
}

export function downloadBlob(blob, filename) {
  if (isNativeApp()) {
    shareNative(blob, filename).catch((err) => {
      if (err && /cancel/i.test(String(err.message || err))) return;
      console.warn('No se pudo compartir el archivo:', err);
      window.dispatchEvent(new CustomEvent('pixora:native-error', { detail: 'No se pudo guardar el archivo' }));
    });
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function canvasToBlob(canvas, type = 'image/png') {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('No se pudo generar la imagen'))), type);
  });
}

export function formatDate(ts) {
  try {
    return new Date(ts).toLocaleString('es', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/** Crea un canvas con un contexto 2D sin suavizado. */
export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  return { canvas: c, ctx };
}

/**
 * Pinta un array de colores (0xAARRGGBB) en un ImageData.
 * El ImageData usa bytes RGBA, así que desempaquetamos cada canal.
 */
export function pixelsToImageData(pixels, w, h, imgData) {
  const data = imgData ? imgData.data : new Uint8ClampedArray(w * h * 4);
  for (let i = 0, j = 0; i < pixels.length; i++, j += 4) {
    const c = pixels[i];
    data[j] = (c >>> 16) & 255;
    data[j + 1] = (c >>> 8) & 255;
    data[j + 2] = c & 255;
    data[j + 3] = (c >>> 24) & 255;
  }
  return imgData || new ImageData(data, w, h);
}

/* ------------------------------------------------------------------
 * Codificación RLE compacta para guardar arrays de enteros pequeños
 * (índices de paleta) en localStorage sin desperdiciar espacio.
 * Formato: "v" o "v*n" separados por comas, en base 36. v se desplaza +1
 * para admitir -1 (celda vacía).
 * ------------------------------------------------------------------ */
export function rleEncode(arr) {
  const out = [];
  let i = 0;
  while (i < arr.length) {
    const v = arr[i];
    let n = 1;
    while (i + n < arr.length && arr[i + n] === v) n++;
    const sv = (v + 1).toString(36);
    out.push(n > 1 ? sv + '*' + n.toString(36) : sv);
    i += n;
  }
  return out.join(',');
}

export function rleDecode(str, length, ArrayType = Int16Array) {
  const arr = new ArrayType(length);
  arr.fill(-1);
  if (!str) return arr;
  let i = 0;
  for (const tok of str.split(',')) {
    const star = tok.indexOf('*');
    const v = parseInt(star >= 0 ? tok.slice(0, star) : tok, 36) - 1;
    const n = star >= 0 ? parseInt(tok.slice(star + 1), 36) : 1;
    for (let k = 0; k < n && i < length; k++) arr[i++] = v;
  }
  return arr;
}

/** Línea de Bresenham entre dos celdas; llama a fn(x, y) en cada una. */
export function bresenham(x0, y0, x1, y1, fn) {
  const dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
  const dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    fn(x0, y0);
    if (x0 === x1 && y0 === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x0 += sx; }
    if (e2 <= dx) { err += dx; y0 += sy; }
  }
}

/** Lee un archivo de imagen y devuelve un ImageBitmap o HTMLImageElement decodificado. */
export async function loadImageFromFile(file) {
  if (!file || !/^image\//.test(file.type || 'image/')) throw new Error('El archivo no es una imagen válida');
  if (window.createImageBitmap) {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch { /* algunos navegadores no aceptan opciones; seguimos con <img> */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } catch {
    throw new Error('No se pudo leer la imagen');
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/* ---------------- Color: HSL y sombreado ---------------- */
export function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}

export function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

/**
 * Sombreado estilo pixel art: al oscurecer, el tono gira hacia el azul/violeta;
 * al aclarar, hacia el amarillo. Así las sombras no quedan "sucias".
 * dir = -1 oscurecer, +1 aclarar.
 */
export function shadeColor(c, dir) {
  const a = (c >>> 24) & 255;
  const [h, s, l] = rgbToHsl((c >>> 16) & 255, (c >>> 8) & 255, c & 255);
  const target = dir < 0 ? 245 : 55;
  let dh = ((target - h + 540) % 360) - 180;
  const nh = s < 0.05 ? h : h + Math.sign(dh) * Math.min(Math.abs(dh), 10);
  const nl = Math.max(0, Math.min(1, l + dir * 0.09));
  const ns = Math.max(0, Math.min(1, s + (dir < 0 ? 0.04 : -0.03)));
  const [r, g, b] = hslToRgb(nh, ns, nl);
  return ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
}
