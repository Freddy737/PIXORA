/**
 * Archivos de Aseprite (.aseprite / .ase): leer y escribir.
 * Especificación: https://github.com/aseprite/aseprite/blob/main/docs/ase-file-specs.md
 *
 * Se conservan: tamaño, capas (nombre, visibilidad, opacidad, modo de fusión,
 * capas de referencia), fotogramas con su duración, etiquetas y la paleta.
 */

// Modos de fusión de Aseprite ↔ PIXORA
const BLEND_TO_ASE = { normal: 0, multiply: 1, screen: 2, overlay: 3, darken: 4, lighten: 5, difference: 10, add: 16 };
const ASE_TO_BLEND = { 0: 'normal', 1: 'multiply', 2: 'screen', 3: 'overlay', 4: 'darken', 5: 'lighten', 10: 'difference', 16: 'add', 6: 'lighten', 7: 'darken', 8: 'overlay', 9: 'overlay' };

const hasStreams = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

async function zlib(bytes, mode) {
  const stream = new Blob([bytes]).stream().pipeThrough(mode === 'in' ? new DecompressionStream('deflate') : new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/* ------------------------------------------------------------------
 * Escritura
 * ------------------------------------------------------------------ */
class Writer {
  constructor() { this.parts = []; this.len = 0; }
  bytes(u8) { this.parts.push(u8); this.len += u8.length; }
  u8(v) { this.bytes(Uint8Array.of(v & 255)); }
  u16(v) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, true); this.bytes(b); }
  i16(v) { const b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, v, true); this.bytes(b); }
  u32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); this.bytes(b); }
  zeros(n) { this.bytes(new Uint8Array(n)); }
  str(s) { const b = new TextEncoder().encode(s); this.u16(b.length); this.bytes(b); }
  out() {
    const r = new Uint8Array(this.len);
    let o = 0;
    for (const p of this.parts) { r.set(p, o); o += p.length; }
    return r;
  }
}

function chunk(type, body) {
  const w = new Writer();
  w.u32(body.length + 6); w.u16(type); w.bytes(body);
  return w.out();
}

/** Recorta un cel a la caja que contiene píxeles (Aseprite guarda cels recortados). */
function trimCel(cel, W, H) {
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (cel[y * W + x] !== 0) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return null;
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = cel[(y0 + y) * W + x0 + x], j = (y * w + x) * 4;
    rgba[j] = (v >>> 16) & 255; rgba[j + 1] = (v >>> 8) & 255; rgba[j + 2] = v & 255; rgba[j + 3] = (v >>> 24) & 255;
  }
  return { x: x0, y: y0, w, h, rgba };
}

/** Convierte un documento de PIXORA en un archivo .aseprite (Blob). */
export async function exportAseprite(doc) {
  const W = doc.width, H = doc.height, nF = doc.cels.length;
  const compress = hasStreams();
  const fpsMs = Math.max(1, Math.round(1000 / (doc.fps || 8)));
  const frames = [];
  for (let f = 0; f < nF; f++) {
    const chunks = [];
    if (f === 0) {
      // Paleta (colores usados, máx. 256) para que Aseprite la muestre
      const pal = doc.ipal && doc.ipal.length ? doc.ipal : usedColors(doc).slice(0, 256);
      if (pal.length) {
        const p = new Writer();
        p.u32(pal.length); p.u32(0); p.u32(pal.length - 1); p.zeros(8);
        for (const c of pal) { p.u16(0); p.u8(c >>> 16); p.u8(c >>> 8); p.u8(c); p.u8(255); }
        chunks.push(chunk(0x2019, p.out()));
      }
      // Capas
      for (const l of doc.layers) {
        const b = new Writer();
        b.u16((l.visible ? 1 : 0) | 2 | (l.ref ? 64 : 0));
        b.u16(0); b.u16(0); b.u16(0); b.u16(0);
        b.u16(BLEND_TO_ASE[l.blend || 'normal'] ?? 0);
        b.u8(Math.round((l.opacity ?? 1) * 255));
        b.zeros(3);
        b.str(l.name || 'Capa');
        chunks.push(chunk(0x2004, b.out()));
      }
      // Etiquetas de animación
      if (doc.tags && doc.tags.length) {
        const t = new Writer();
        t.u16(doc.tags.length); t.zeros(8);
        for (const tg of doc.tags) {
          const c = parseInt((tg.color || '#8b6cff').slice(1), 16);
          t.u16(tg.from); t.u16(tg.to); t.u8(doc.loop === 'pingpong' ? 2 : 0); t.u16(0); t.zeros(6);
          t.u8(c >>> 16); t.u8(c >>> 8); t.u8(c); t.u8(0);
          t.str(tg.name);
        }
        chunks.push(chunk(0x2018, t.out()));
      }
    }
    // Cels de este fotograma
    for (let l = 0; l < doc.layers.length; l++) {
      const tc = trimCel(doc.cels[f][l], W, H);
      if (!tc) continue;
      const b = new Writer();
      b.u16(l); b.i16(tc.x); b.i16(tc.y); b.u8(255);
      b.u16(compress ? 2 : 0); b.i16(0); b.zeros(5);
      b.u16(tc.w); b.u16(tc.h);
      b.bytes(compress ? await zlib(tc.rgba, 'out') : tc.rgba);
      chunks.push(chunk(0x2005, b.out()));
    }
    const body = new Writer();
    for (const c of chunks) body.bytes(c);
    const data = body.out();
    const fh = new Writer();
    fh.u32(data.length + 16); fh.u16(0xF1FA);
    fh.u16(Math.min(0xFFFF, chunks.length)); fh.u16((doc.durs && doc.durs[f]) || fpsMs); fh.zeros(2); fh.u32(chunks.length);
    fh.bytes(data);
    frames.push(fh.out());
  }
  const total = 128 + frames.reduce((a, b) => a + b.length, 0);
  const h = new Writer();
  h.u32(total); h.u16(0xA5E0); h.u16(nF); h.u16(W); h.u16(H); h.u16(32);
  h.u32(1);                 // la opacidad de las capas es válida
  h.u16(fpsMs); h.u32(0); h.u32(0);
  h.u8(0); h.zeros(3); h.u16(0);
  h.u8(1); h.u8(1);         // píxeles cuadrados
  h.i16(0); h.i16(0); h.u16(doc.tile ? doc.tile.w : 16); h.u16(doc.tile ? doc.tile.h : 16);
  h.zeros(84);
  const all = new Writer();
  all.bytes(h.out());
  for (const f of frames) all.bytes(f);
  return new Blob([all.out()], { type: 'application/octet-stream' });
}

function usedColors(doc) {
  const counts = new Map();
  for (const fc of doc.cels) for (const cel of fc) for (let i = 0; i < cel.length; i++) {
    const c = cel[i];
    if (c !== 0) counts.set(c, (counts.get(c) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
}

/* ------------------------------------------------------------------
 * Lectura
 * ------------------------------------------------------------------ */
export function isAseprite(buf) {
  const v = new DataView(buf);
  return buf.byteLength >= 128 && v.getUint16(4, true) === 0xA5E0;
}

/**
 * Lee un archivo .aseprite y devuelve un documento de PIXORA
 * { name, width, height, layers, cels, durs, fps, tags, warnings }.
 */
export async function importAseprite(buf, { maxSize = 1024, maxFrames = 120, maxLayers = 32 } = {}) {
  if (!isAseprite(buf)) throw new Error('No es un archivo de Aseprite');
  const v = new DataView(buf);
  const u8 = new Uint8Array(buf);
  const warnings = [];
  let nF = v.getUint16(6, true);
  const W = v.getUint16(8, true), H = v.getUint16(10, true), depth = v.getUint16(12, true);
  const transparentIdx = v.getUint8(28);
  if (W < 1 || H < 1 || W > maxSize || H > maxSize) throw new Error(`El lienzo mide ${W}×${H}; PIXORA admite hasta ${maxSize}×${maxSize}`);
  if (![8, 16, 32].includes(depth)) throw new Error('Profundidad de color no compatible');
  if (nF > maxFrames) { warnings.push(`Solo se abrieron los primeros ${maxFrames} fotogramas`); }
  const N = W * H;
  const pal = new Uint32Array(256);
  const aseLayers = [];      // todas las capas del archivo (incluye grupos)
  const durations = [];
  let tags = [];
  const rawCels = [];        // [frame] -> [{layer, x, y, w, h, px | link}]

  const readStr = (o) => { const n = v.getUint16(o, true); return [new TextDecoder().decode(u8.subarray(o + 2, o + 2 + n)), o + 2 + n]; };
  const toPixel = (arr, j, bg) => {
    if (depth === 32) { const a = arr[j + 3]; return a < 128 ? 0 : ((0xff000000 | (arr[j] << 16) | (arr[j + 1] << 8) | arr[j + 2]) >>> 0); }
    if (depth === 16) { const a = arr[j + 1], g = arr[j]; return a < 128 ? 0 : ((0xff000000 | (g << 16) | (g << 8) | g) >>> 0); }
    const i = arr[j];
    if (i === transparentIdx && !bg) return 0;
    const c = pal[i];
    return bg ? (c | 0xff000000) >>> 0 : c;
  };
  const bpp = depth / 8;

  let off = 128;
  const framesToRead = Math.min(nF, maxFrames);
  for (let f = 0; f < nF; f++) {
    const fLen = v.getUint32(off, true);
    if (v.getUint16(off + 4, true) !== 0xF1FA) throw new Error('Archivo de Aseprite dañado');
    const oldCount = v.getUint16(off + 6, true);
    durations.push(v.getUint16(off + 8, true));
    const newCount = v.getUint32(off + 12, true);
    const count = newCount || oldCount;
    const cels = [];
    let o = off + 16;
    for (let c = 0; c < count; c++) {
      const size = v.getUint32(o, true), type = v.getUint16(o + 4, true), d = o + 6, end = o + size;
      if (type === 0x2004) {
        const flags = v.getUint16(d, true), ltype = v.getUint16(d + 2, true), level = v.getUint16(d + 4, true);
        const blend = v.getUint16(d + 10, true), opacity = v.getUint8(d + 12);
        const [name] = readStr(d + 16);
        aseLayers.push({ name, flags, type: ltype, level, blend, opacity });
      } else if (type === 0x2005 && f < framesToRead) {
        const layer = v.getUint16(d, true), x = v.getInt16(d + 2, true), y = v.getInt16(d + 4, true);
        const celOp = v.getUint8(d + 6), ctype = v.getUint16(d + 7, true);
        const p = d + 16;
        if (ctype === 1) cels.push({ layer, link: v.getUint16(p, true) });
        else if (ctype === 0 || ctype === 2) {
          const w = v.getUint16(p, true), h = v.getUint16(p + 2, true);
          let data = u8.subarray(p + 4, end);
          if (ctype === 2) {
            if (!hasStreams()) throw new Error('Este navegador no puede descomprimir archivos de Aseprite');
            data = await zlib(data, 'in');
          }
          cels.push({ layer, x, y, w, h, data, celOp });
        }
      } else if (type === 0x2019) {
        const first = v.getUint32(d + 4, true), last = v.getUint32(d + 8, true);
        let q = d + 20;
        for (let k = first; k <= last && k < 256; k++) {
          const flags = v.getUint16(q, true);
          pal[k] = ((v.getUint8(q + 5) < 128 ? 0 : 0xff000000) | (v.getUint8(q + 2) << 16) | (v.getUint8(q + 3) << 8) | v.getUint8(q + 4)) >>> 0;
          q += 6;
          if (flags & 1) q = readStr(q)[1];
        }
      } else if (type === 0x0004 || type === 0x0011) {
        // Paletas antiguas
        const packets = v.getUint16(d, true);
        let q = d + 2, k = 0;
        for (let pk = 0; pk < packets; pk++) {
          k += v.getUint8(q); let n = v.getUint8(q + 1) || 256; q += 2;
          for (let m = 0; m < n && k < 256; m++, k++) {
            const sc = type === 0x0011 ? 4 : 1;
            pal[k] = (0xff000000 | (Math.min(255, v.getUint8(q) * sc) << 16) | (Math.min(255, v.getUint8(q + 1) * sc) << 8) | Math.min(255, v.getUint8(q + 2) * sc)) >>> 0;
            q += 3;
          }
        }
      } else if (type === 0x2018) {
        const n = v.getUint16(d, true);
        let q = d + 10;
        tags = [];
        for (let k = 0; k < n; k++) {
          const from = v.getUint16(q, true), to = v.getUint16(q + 2, true);
          const r = v.getUint8(q + 13), g = v.getUint8(q + 14), b = v.getUint8(q + 15);
          const [name, nq] = readStr(q + 17);
          tags.push({ name, from, to, color: '#' + ((r << 16) | (g << 8) | b).toString(16).padStart(6, '0') });
          q = nq;
        }
      }
      o = end;
    }
    if (f < framesToRead) rawCels.push(cels);
    off += fLen;
  }
  nF = framesToRead;

  // Visibilidad efectiva (un grupo oculto oculta a sus capas)
  const map = [];            // índice de capa del archivo -> índice en PIXORA (o -1)
  const layers = [];
  const hiddenAt = [];
  let skipped = 0;
  aseLayers.forEach((L, i) => {
    hiddenAt.length = L.level;
    const parentHidden = hiddenAt.some(Boolean);
    hiddenAt[L.level] = parentHidden || !(L.flags & 1);
    if (L.type !== 0) { map[i] = -1; if (L.type === 2) skipped++; return; }
    if (layers.length >= maxLayers) { map[i] = -1; skipped++; return; }
    map[i] = layers.length;
    layers.push({
      name: (L.name || `Capa ${layers.length + 1}`).slice(0, 40),
      visible: !parentHidden && !!(L.flags & 1),
      opacity: L.opacity / 255,
      ...(ASE_TO_BLEND[L.blend] && ASE_TO_BLEND[L.blend] !== 'normal' ? { blend: ASE_TO_BLEND[L.blend] } : {}),
      ref: !!(L.flags & 64),
    });
  });
  if (skipped) warnings.push('Se omitieron capas de mosaico o capas de más');
  if (!layers.length) throw new Error('El archivo no tiene capas de imagen');

  const cels = [];
  for (let f = 0; f < nF; f++) {
    const fc = layers.map(() => new Uint32Array(N));
    for (const c of rawCels[f]) {
      const li = map[c.layer];
      if (li === undefined || li < 0) continue;
      if (c.link !== undefined) {
        if (c.link < f && cels[c.link]) fc[li].set(cels[c.link][li]);
        continue;
      }
      const dst = fc[li];
      const bg = !!(aseLayers[c.layer].flags & 8);
      for (let y = 0; y < c.h; y++) {
        const ty = c.y + y;
        if (ty < 0 || ty >= H) continue;
        for (let x = 0; x < c.w; x++) {
          const tx = c.x + x;
          if (tx < 0 || tx >= W) continue;
          const px = toPixel(c.data, (y * c.w + x) * bpp, bg);
          if (px !== 0) dst[ty * W + tx] = px;
        }
      }
    }
    cels.push(fc);
  }

  // Velocidad: la duración más común define los FPS; las demás quedan como duración propia
  const durs = durations.slice(0, nF);
  const freq = new Map();
  for (const d of durs) freq.set(d, (freq.get(d) || 0) + 1);
  const common = [...freq.entries()].sort((a, b) => b[1] - a[1])[0][0] || 100;
  const fps = Math.max(1, Math.min(120, Math.round(1000 / common)));
  return {
    width: W, height: H, layers, cels, fps,
    durs: durs.map((d) => (d === common ? 0 : d)),
    tags: tags.filter((t) => t.from < nF).map((t) => ({ ...t, to: Math.min(t.to, nF - 1) })),
    loop: 'loop', warnings,
  };
}
