/**
 * Exportación de animaciones: GIF animado y hoja de sprites (sprite sheet).
 *
 * El codificador GIF está escrito a mano (sin librerías) para que la app siga
 * funcionando sin conexión:
 *   1. Se construye una paleta global (máx. 255 colores + 1 transparente).
 *      Si la animación usa más colores, se cuantiza con Median Cut.
 *   2. Cada fotograma se escala por un factor entero (píxeles nítidos).
 *   3. Los índices se comprimen con LZW de longitud de código variable,
 *      como exige el formato GIF89a.
 */
import { makeCanvas } from './utils.js';
import { quantize, colorDist } from './imageProcessing.js';
import { pixelsToCanvas } from './exporter.js';

/** Secuencia de fotogramas según el modo de repetición. */
export function playSequence(n, mode) {
  const seq = [];
  for (let i = 0; i < n; i++) seq.push(i);
  if (mode === 'pingpong') for (let i = n - 2; i > 0; i--) seq.push(i);
  return seq;
}

/* ------------------------------------------------------------------
 * GIF animado
 * ------------------------------------------------------------------ */

/**
 * @param {Uint32Array[]} frames  píxeles 0xAARRGGBB (0 = transparente)
 * @param {number} w, h           tamaño del lienzo
 * @param {{scale?:number, fps?:number, mode?:string}} opts
 * @returns {Blob} image/gif
 */
export function encodeGIF(frames, w, h, { scale = 1, fps = 8, mode = 'loop', delays = null } = {}) {
  // 1) Paleta global
  const counts = new Map();
  let hasTransparent = false;
  for (const f of frames) {
    for (let i = 0; i < f.length; i++) {
      const c = f[i];
      if (c === 0) { hasTransparent = true; continue; }
      const rgb = c & 0xffffff;
      counts.set(rgb, (counts.get(rgb) || 0) + 1);
    }
  }
  let palette = [...counts.keys()];               // enteros 0xRRGGBB
  const maxColors = 255;
  let mapColor;
  if (palette.length > maxColors) {
    // Demasiados colores: cuantizamos una muestra representativa
    const keys = [...counts.keys()];
    const rgba = new Uint8ClampedArray(keys.length * 4);
    keys.forEach((k, i) => { rgba[i * 4] = (k >> 16) & 255; rgba[i * 4 + 1] = (k >> 8) & 255; rgba[i * 4 + 2] = k & 255; rgba[i * 4 + 3] = 255; });
    const q = quantize(rgba, maxColors);
    palette = q.palette.map((c) => c & 0xffffff);
    const cache = new Map();
    keys.forEach((k, i) => cache.set(k, q.indices[i]));
    mapColor = (rgb) => {
      let v = cache.get(rgb);
      if (v === undefined) v = nearestIdx(palette, rgb);
      return v;
    };
  } else {
    const idx = new Map(palette.map((c, i) => [c, i]));
    mapColor = (rgb) => idx.get(rgb);
  }
  if (!palette.length) palette = [0];
  const transIdx = hasTransparent ? palette.length : -1;
  const used = palette.length + (hasTransparent ? 1 : 0);
  let bits = 1;
  while ((1 << bits) < used) bits++;
  const tableSize = 1 << bits;

  const W = w * scale, H = h * scale;
  const out = new ByteWriter();
  out.str('GIF89a');
  out.u16(W); out.u16(H);
  out.byte(0x80 | ((bits - 1) << 4) | (bits - 1)); // tabla global, resolución, tamaño
  out.byte(hasTransparent ? transIdx : 0);         // color de fondo
  out.byte(0);
  for (let i = 0; i < tableSize; i++) {
    const c = i < palette.length ? palette[i] : 0;
    out.byte((c >> 16) & 255); out.byte((c >> 8) & 255); out.byte(c & 255);
  }
  // Repetir indefinidamente (extensión NETSCAPE2.0)
  out.bytes([0x21, 0xff, 0x0b]); out.str('NETSCAPE2.0'); out.bytes([0x03, 0x01, 0x00, 0x00, 0x00]);

  // Línea de tiempo: [fotograma, duración en centésimas]. Los navegadores
  // ralentizan los GIF con retardos menores a 2 cs (20 ms), así que a más de
  // 50 FPS se remuestrea a pasos de 20 ms conservando la velocidad real.
  const seq = playSequence(frames.length, mode);
  const ms = seq.map((fi) => (delays && delays[fi]) || 1000 / fps);
  let timeline;
  if (Math.min(...ms) >= 20) {
    timeline = seq.map((fi, k) => [fi, Math.max(2, Math.round(ms[k] / 10))]);
  } else {
    timeline = [];
    const total = ms.reduce((a, b) => a + b, 0);
    let k = 0, acc = ms[0];
    for (let t = 0; t < total - 0.5; t += 20) {
      while (k < seq.length - 1 && t >= acc) acc += ms[++k];
      const last = timeline[timeline.length - 1];
      if (last && last[0] === seq[k]) last[1] += 2; else timeline.push([seq[k], 2]);
    }
    if (timeline.length > 1 && timeline[0][0] === timeline[timeline.length - 1][0]) timeline[0][1] += timeline.pop()[1];
  }
  const minCode = Math.max(2, bits);
  const indices = new Uint8Array(W * H);
  for (const [fi, cs] of timeline) {
    const f = frames[fi];
    // Índices escalados
    for (let y = 0; y < H; y++) {
      const row = ((y / scale) | 0) * w;
      for (let x = 0; x < W; x++) {
        const c = f[row + ((x / scale) | 0)];
        indices[y * W + x] = c === 0 ? transIdx : mapColor(c & 0xffffff);
      }
    }
    // Extensión de control gráfico: retardo, transparencia y "restaurar fondo"
    out.bytes([0x21, 0xf9, 0x04, (2 << 2) | (hasTransparent ? 1 : 0)]);
    // Duración propia del fotograma (ms) o la general según los FPS
    out.u16(cs);
    out.byte(hasTransparent ? transIdx : 0);
    out.byte(0);
    // Descriptor de imagen
    out.byte(0x2c); out.u16(0); out.u16(0); out.u16(W); out.u16(H); out.byte(0);
    out.byte(minCode);
    lzwEncode(indices, minCode, out);
  }
  out.byte(0x3b);
  return new Blob([out.result()], { type: 'image/gif' });
}

function nearestIdx(palette, rgb) {
  const r = (rgb >> 16) & 255, g = (rgb >> 8) & 255, b = rgb & 255;
  let best = 0, bd = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const c = palette[i];
    const d = colorDist(r, g, b, (c >> 16) & 255, (c >> 8) & 255, c & 255);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

/**
 * Compresión LZW del formato GIF (códigos de 3 a 12 bits) escrita en
 * sub-bloques de hasta 255 bytes.
 */
function lzwEncode(indices, minCodeSize, out) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let table = new Map();

  const buf = [];
  let cur = 0, curBits = 0;
  const emit = (code) => {
    cur |= code << curBits;
    curBits += codeSize;
    while (curBits >= 8) { buf.push(cur & 255); cur >>>= 8; curBits -= 8; }
  };

  emit(clearCode);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (prefix << 8) | k;
    const found = table.get(key);
    if (found !== undefined) { prefix = found; continue; }
    emit(prefix);
    if (nextCode === 4096) {
      // Tabla llena: código de limpieza y reinicio
      emit(clearCode);
      table = new Map();
      nextCode = eoiCode + 1;
      codeSize = minCodeSize + 1;
    } else {
      if (nextCode >= (1 << codeSize)) codeSize++;
      table.set(key, nextCode++);
    }
    prefix = k;
  }
  emit(prefix);
  emit(eoiCode);
  if (curBits > 0) buf.push(cur & 255);

  for (let i = 0; i < buf.length; i += 255) {
    const n = Math.min(255, buf.length - i);
    out.byte(n);
    for (let j = 0; j < n; j++) out.byte(buf[i + j]);
  }
  out.byte(0); // fin de los datos de imagen
}

class ByteWriter {
  constructor() { this.buf = new Uint8Array(1 << 16); this.len = 0; }
  _grow(n) {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const nb = new Uint8Array(size); nb.set(this.buf.subarray(0, this.len)); this.buf = nb;
  }
  byte(b) { this._grow(1); this.buf[this.len++] = b & 255; }
  bytes(arr) { for (const b of arr) this.byte(b); }
  u16(v) { this.byte(v & 255); this.byte((v >> 8) & 255); }
  str(s) { for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i)); }
  result() { return this.buf.subarray(0, this.len); }
}

/* ------------------------------------------------------------------
 * Hoja de sprites: todos los fotogramas en una cuadrícula
 * (en una fila si son 8 o menos).
 * ------------------------------------------------------------------ */
export function spriteSheetCanvas(frames, w, h, scale = 1) {
  const n = frames.length;
  const cols = n <= 8 ? n : Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const { canvas, ctx } = makeCanvas(cols * w * scale, rows * h * scale);
  ctx.imageSmoothingEnabled = false;
  frames.forEach((f, i) => {
    const c = pixelsToCanvas(f, w, h, 1);
    ctx.drawImage(c, (i % cols) * w * scale, Math.floor(i / cols) * h * scale, w * scale, h * scale);
  });
  return { canvas, cols, rows };
}
