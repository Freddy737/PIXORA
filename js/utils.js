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
  return (name || 'pixelarte').trim().replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '_').slice(0, 60) || 'pixelarte';
}

export function downloadBlob(blob, filename) {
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
