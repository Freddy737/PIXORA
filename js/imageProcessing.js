/**
 * Procesamiento de imagen para "Color por número" (y la importación de PNG).
 *
 *  1. pixelate():  reduce la imagen a un grid de cols×rows celdas promediando
 *                  bloques (calidad alta, sin aliasing).
 *  2. quantize():  reduce los colores a N con Median Cut + refinado k-means,
 *                  usando una distancia de color perceptual ("redmean").
 *  3. denoise():   opcional, elimina celdas sueltas que dificultan colorear.
 *
 * El resultado es una paleta y un array de índices (uno por celda), donde
 * -1 significa "celda vacía" (zonas transparentes de la imagen).
 */
import { clamp, rgbToInt } from './utils.js';

/** Tamaño máximo del grid (celdas por lado) en Color por número. */
export const MAX_GRID = 300;

/** Calcula filas a partir del ancho en celdas respetando la proporción. */
export function gridSizeFor(srcW, srcH, cols) {
  const rows = clamp(Math.round((cols * srcH) / srcW), 1, MAX_GRID);
  return { cols, rows };
}

/**
 * Redimensiona/pixeliza la imagen.
 * Devuelve RGBA (Uint8ClampedArray) de longitud cols*rows*4.
 *
 * Para imágenes grandes primero se reduce a la mitad sucesivamente (el
 * escalado del navegador pierde calidad con factores muy grandes) y después
 * cada celda se calcula como la media de un bloque k×k, ponderada por alfa.
 */
export function pixelate(src, cols, rows) {
  const sw = src.width, sh = src.height;
  const k = clamp(Math.floor(Math.min(sw / cols, sh / rows)), 1, 8);
  const tw = cols * k, th = rows * k;

  let cur = src, cw = sw, ch = sh;
  while (cw / 2 >= tw && ch / 2 >= th) {
    const nw = Math.max(tw, Math.floor(cw / 2)), nh = Math.max(th, Math.floor(ch / 2));
    const c = document.createElement('canvas');
    c.width = nw; c.height = nh;
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(cur, 0, 0, nw, nh);
    cur = c; cw = nw; ch = nh;
  }
  const c = document.createElement('canvas');
  c.width = tw; c.height = th;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingEnabled = k > 1 || cw !== tw;
  g.imageSmoothingQuality = 'high';
  g.drawImage(cur, 0, 0, tw, th);
  const data = g.getImageData(0, 0, tw, th).data;

  const out = new Uint8ClampedArray(cols * rows * 4);
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      let r = 0, gg = 0, b = 0, a = 0;
      for (let y = cy * k; y < cy * k + k; y++) {
        let p = (y * tw + cx * k) * 4;
        for (let x = 0; x < k; x++, p += 4) {
          const al = data[p + 3];
          r += data[p] * al; gg += data[p + 1] * al; b += data[p + 2] * al; a += al;
        }
      }
      const o = (cy * cols + cx) * 4;
      if (a > 0) {
        out[o] = r / a; out[o + 1] = gg / a; out[o + 2] = b / a;
      }
      out[o + 3] = a / (k * k);
    }
  }
  return out;
}

/**
 * Distancia de color perceptual aproximada ("redmean").
 * Mucho más fiel al ojo humano que la distancia euclídea RGB y muy barata.
 */
export function colorDist(r1, g1, b1, r2, g2, b2) {
  const rm = (r1 + r2) / 2;
  const dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
  return (2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db;
}

/**
 * Cuantiza los colores.
 * @param {Uint8ClampedArray} rgba  colores por celda
 * @param {number} maxColors
 * @returns {{palette:number[], indices:Int16Array}}  palette en formato 0xAARRGGBB
 */
export function quantize(rgba, maxColors, { alphaThreshold = 128 } = {}) {
  const n = rgba.length / 4;
  const indices = new Int16Array(n).fill(-1);

  // 1) Histograma de colores únicos (solo celdas opacas)
  const hist = new Map();
  for (let i = 0; i < n; i++) {
    if (rgba[i * 4 + 3] < alphaThreshold) continue;
    const key = (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
    hist.set(key, (hist.get(key) || 0) + 1);
  }
  if (!hist.size) return { palette: [], indices };

  const U = hist.size;
  const ur = new Uint8Array(U), ug = new Uint8Array(U), ub = new Uint8Array(U), uw = new Float64Array(U);
  let u = 0;
  for (const [key, cnt] of hist) {
    ur[u] = (key >> 16) & 255; ug[u] = (key >> 8) & 255; ub[u] = key & 255; uw[u] = cnt; u++;
  }

  let centers; // [[r,g,b], ...]
  if (U <= maxColors) {
    centers = [];
    for (let i = 0; i < U; i++) centers.push([ur[i], ug[i], ub[i]]);
  } else {
    centers = medianCut(ur, ug, ub, uw, maxColors);
    centers = kmeans(ur, ug, ub, uw, centers, 10);
    centers = mergeClose(centers, 90);
  }

  // 2) Asignación de cada celda al color más cercano de la paleta
  const counts = new Array(centers.length).fill(0);
  const cache = new Map();
  for (let i = 0; i < n; i++) {
    if (rgba[i * 4 + 3] < alphaThreshold) continue;
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    const key = (r << 16) | (g << 8) | b;
    let best = cache.get(key);
    if (best === undefined) {
      best = nearest(centers, r, g, b);
      cache.set(key, best);
    }
    indices[i] = best;
    counts[best]++;
  }

  // 3) Numeración: ordenamos por frecuencia (el nº 1 es el color más usado)
  //    y eliminamos colores que no se usan.
  const order = centers.map((c, i) => i).filter((i) => counts[i] > 0).sort((a, b) => counts[b] - counts[a]);
  const remap = new Int16Array(centers.length).fill(-1);
  order.forEach((old, nw) => { remap[old] = nw; });
  for (let i = 0; i < n; i++) if (indices[i] >= 0) indices[i] = remap[indices[i]];
  const palette = order.map((i) => rgbToInt(Math.round(centers[i][0]), Math.round(centers[i][1]), Math.round(centers[i][2])));
  return { palette, indices };
}

function nearest(centers, r, g, b) {
  let best = 0, bd = Infinity;
  for (let k = 0; k < centers.length; k++) {
    const c = centers[k];
    const d = colorDist(r, g, b, c[0], c[1], c[2]);
    if (d < bd) { bd = d; best = k; }
  }
  return best;
}

/**
 * Median Cut: divide recursivamente el cubo RGB en cajas. En cada paso se
 * parte la caja con mayor (rango² × peso) por la mediana ponderada de su
 * canal más amplio. El color de cada caja es su media ponderada.
 */
function medianCut(r, g, b, w, maxColors) {
  const chans = [r, g, b];
  const all = new Uint32Array(r.length);
  for (let i = 0; i < all.length; i++) all[i] = i;

  const makeBox = (idx) => {
    let min = [255, 255, 255], max = [0, 0, 0], weight = 0;
    for (const i of idx) {
      for (let c = 0; c < 3; c++) {
        const v = chans[c][i];
        if (v < min[c]) min[c] = v;
        if (v > max[c]) max[c] = v;
      }
      weight += w[i];
    }
    // Ponderamos el verde algo más (el ojo es más sensible a él)
    const ranges = [(max[0] - min[0]) * 1.0, (max[1] - min[1]) * 1.2, (max[2] - min[2]) * 0.9];
    const ch = ranges.indexOf(Math.max(...ranges));
    return { idx, weight, ch, range: ranges[ch], score: ranges[ch] * ranges[ch] * weight };
  };

  const boxes = [makeBox(all)];
  while (boxes.length < maxColors) {
    // caja más "importante" que aún se pueda dividir
    let bi = -1, bs = -1;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].idx.length > 1 && boxes[i].range > 0 && boxes[i].score > bs) { bs = boxes[i].score; bi = i; }
    }
    if (bi < 0) break;
    const box = boxes[bi];
    const ch = chans[box.ch];
    const sorted = Array.from(box.idx).sort((a, b) => ch[a] - ch[b]);
    let acc = 0, cut = 1;
    const half = box.weight / 2;
    for (let i = 0; i < sorted.length - 1; i++) {
      acc += w[sorted[i]];
      if (acc >= half) { cut = i + 1; break; }
      cut = i + 1;
    }
    cut = clamp(cut, 1, sorted.length - 1);
    boxes.splice(bi, 1, makeBox(sorted.slice(0, cut)), makeBox(sorted.slice(cut)));
  }

  return boxes.map((box) => {
    let sr = 0, sg = 0, sb = 0, sw = 0;
    for (const i of box.idx) { sr += r[i] * w[i]; sg += g[i] * w[i]; sb += b[i] * w[i]; sw += w[i]; }
    return [sr / sw, sg / sw, sb / sw];
  });
}

/** Refinado k-means (Lloyd) partiendo de los centros del Median Cut. */
function kmeans(r, g, b, w, centers, iterations) {
  const K = centers.length;
  const assign = new Int16Array(r.length);
  for (let it = 0; it < iterations; it++) {
    const sr = new Float64Array(K), sg = new Float64Array(K), sb = new Float64Array(K), sw = new Float64Array(K);
    let changed = 0;
    for (let i = 0; i < r.length; i++) {
      const k = nearest(centers, r[i], g[i], b[i]);
      if (k !== assign[i]) { changed++; assign[i] = k; }
      sr[k] += r[i] * w[i]; sg[k] += g[i] * w[i]; sb[k] += b[i] * w[i]; sw[k] += w[i];
    }
    for (let k = 0; k < K; k++) {
      if (sw[k] > 0) centers[k] = [sr[k] / sw[k], sg[k] / sw[k], sb[k] / sw[k]];
    }
    if (it > 0 && changed === 0) break;
  }
  return centers;
}

/** Une colores casi idénticos para no tener dos números con el "mismo" color. */
function mergeClose(centers, threshold) {
  const out = [];
  for (const c of centers) {
    if (!out.some((o) => colorDist(o[0], o[1], o[2], c[0], c[1], c[2]) < threshold)) out.push(c);
  }
  return out;
}

/**
 * Reducción de ruido: una celda aislada (ningún vecino comparte su color)
 * rodeada mayoritariamente por otro color se sustituye por ese color.
 * Facilita colorear sin perder detalle real.
 */
export function denoise(indices, cols, rows) {
  const out = indices.slice();
  const counts = new Map();
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const v = indices[i];
      if (v < 0) continue;
      counts.clear();
      let same = 0, total = 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
        const nv = indices[ny * cols + nx];
        total++;
        if (nv === v) same++;
        else if (nv >= 0) counts.set(nv, (counts.get(nv) || 0) + 1);
      }
      if (same > 0 || total < 3) continue;
      let best = -1, bc = 0;
      for (const [k, c] of counts) if (c > bc) { bc = c; best = k; }
      if (best >= 0 && bc >= total - 1) out[i] = best;
    }
  }
  return out;
}

/**
 * Tras eliminar ruido puede quedar algún color sin usar: lo quitamos y
 * renumeramos manteniendo el orden por frecuencia.
 */
export function compactPalette(palette, indices) {
  const counts = new Array(palette.length).fill(0);
  for (const v of indices) if (v >= 0) counts[v]++;
  const order = palette.map((_, i) => i).filter((i) => counts[i] > 0).sort((a, b) => counts[b] - counts[a]);
  const remap = new Int16Array(palette.length).fill(-1);
  order.forEach((old, nw) => { remap[old] = nw; });
  const out = new Int16Array(indices.length);
  for (let i = 0; i < indices.length; i++) out[i] = indices[i] >= 0 ? remap[indices[i]] : -1;
  return { palette: order.map((i) => palette[i]), indices: out };
}
