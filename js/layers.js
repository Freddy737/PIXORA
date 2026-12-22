/**
 * Capas: cada fotograma guarda un "cel" (array de píxeles) por capa.
 * La imagen visible de un fotograma es la combinación de sus capas visibles:
 * de abajo hacia arriba, cada píxel no transparente tapa al de debajo.
 */

/** Mezcla un color (con la opacidad de su capa) sobre otro. Colores 0xAARRGGBB. */
export function blendOver(dst, src, op) {
  const sa = ((src >>> 24) / 255) * op;
  if (sa <= 0) return dst;
  const da = (dst >>> 24) / 255;
  const oa = sa + da * (1 - sa);
  if (oa <= 0) return 0;
  const k = da * (1 - sa);
  const ch = (sh) => Math.round((((src >>> sh) & 255) * sa + ((dst >>> sh) & 255) * k) / oa);
  return ((Math.round(oa * 255) << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0;
}

const opacityOf = (l) => (l.opacity === undefined ? 1 : l.opacity);

/** Modos de fusión de capa (los mismos nombres que usa Aseprite). */
export const BLEND_MODES = [
  ['normal', 'Normal'], ['multiply', 'Multiplicar'], ['screen', 'Trama'], ['overlay', 'Superponer'],
  ['darken', 'Oscurecer'], ['lighten', 'Aclarar'], ['add', 'Sumar'], ['difference', 'Diferencia'],
];
const BLEND_FN = {
  multiply: (b, s) => (b * s) / 255,
  screen: (b, s) => 255 - ((255 - b) * (255 - s)) / 255,
  overlay: (b, s) => (b < 128 ? (2 * b * s) / 255 : 255 - (2 * (255 - b) * (255 - s)) / 255),
  darken: (b, s) => Math.min(b, s),
  lighten: (b, s) => Math.max(b, s),
  add: (b, s) => Math.min(255, b + s),
  difference: (b, s) => Math.abs(b - s),
};

/**
 * Mezcla "src" sobre "dst" con un modo de fusión y una opacidad.
 * Donde no hay nada debajo, el color se ve normal (como en Aseprite/Photoshop).
 */
export function blendPixel(dst, src, op, mode) {
  const fn = BLEND_FN[mode];
  if (!fn || (dst >>> 24) === 0) return blendOver(dst, src, op);
  const da = (dst >>> 24) / 255;
  const mix = (sh) => {
    const b = (dst >>> sh) & 255, s = (src >>> sh) & 255;
    return Math.round((1 - da) * s + da * fn(b, s)) & 255;
  };
  const m = ((src & 0xff000000) | (mix(16) << 16) | (mix(8) << 8) | mix(0)) >>> 0;
  return blendOver(dst, m, op);
}

/** ¿La capa forma parte de la imagen? (las capas de referencia no se exportan) */
export const isPaintLayer = (l) => l.visible && !l.ref;

/** Combina las capas visibles de un fotograma en "out" (Uint32Array). */
export function compositeInto(out, frameCels, layers) {
  out.fill(0);
  for (let l = 0; l < layers.length; l++) {
    const L = layers[l];
    if (!isPaintLayer(L)) continue;
    const cel = frameCels[l];
    const op = opacityOf(L);
    if (op <= 0) continue;
    const mode = L.blend || 'normal';
    if (op >= 1 && mode === 'normal') {
      for (let i = 0; i < cel.length; i++) {
        const v = cel[i];
        if (v !== 0) out[i] = v;
      }
    } else {
      for (let i = 0; i < cel.length; i++) {
        const v = cel[i];
        if (v !== 0) out[i] = blendPixel(out[i], v, op, mode);
      }
    }
  }
  return out;
}

/** Imagen de las capas de referencia visibles (se muestran, pero no se exportan). */
export function referenceInto(out, frameCels, layers) {
  out.fill(0);
  let any = false;
  for (let l = 0; l < layers.length; l++) {
    const L = layers[l];
    if (!L.visible || !L.ref) continue;
    any = true;
    const cel = frameCels[l];
    for (let i = 0; i < cel.length; i++) if (cel[i] !== 0) out[i] = cel[i];
  }
  return any;
}

/** Imagen combinada de todos los fotogramas. */
export function compositeFrames(cels, layers, n) {
  return cels.map((fc) => compositeInto(new Uint32Array(n), fc, layers));
}

/** Color visible de un píxel (de abajo hacia arriba, respetando opacidad y fusión). */
export function compositePixel(frameCels, layers, i) {
  let out = 0;
  for (let l = 0; l < layers.length; l++) {
    const L = layers[l];
    if (!isPaintLayer(L)) continue;
    const v = frameCels[l][i];
    if (v === 0) continue;
    const op = opacityOf(L), mode = L.blend || 'normal';
    out = op >= 1 && mode === 'normal' ? v : blendPixel(out, v, op, mode);
  }
  return out;
}

/** Normaliza un documento de dibujo: crea capas a partir de fotogramas si no las tiene. */
export function ensureLayers(doc) {
  const n = doc.width * doc.height;
  if (!doc.frames || !doc.frames.length) doc.frames = [doc.pixels || new Uint32Array(n)];
  if (!Array.isArray(doc.layers) || !doc.layers.length || !Array.isArray(doc.cels) || doc.cels.length !== doc.frames.length) {
    doc.layers = [{ name: 'Capa 1', visible: true }];
    doc.cels = doc.frames.map((f) => [f.slice()]);
  }
  doc.layers.forEach((l) => {
    l.opacity = l.opacity === undefined ? 1 : Math.max(0, Math.min(1, +l.opacity || 0));
    if (!BLEND_FN[l.blend]) delete l.blend;
    l.ref = !!l.ref;
  });
  // Modo indexado: paleta fija del dibujo (máx. 256 colores)
  if (Array.isArray(doc.ipal) && doc.ipal.length) doc.ipal = doc.ipal.slice(0, 256).map((c) => c >>> 0); else doc.ipal = null;
  // Modo mosaico (tilemaps): tamaño del mosaico
  doc.tile = doc.tile && doc.tile.w > 0 && doc.tile.h > 0 ? { w: Math.min(256, doc.tile.w | 0), h: Math.min(256, doc.tile.h | 0) } : null;
  if (!Array.isArray(doc.durs)) doc.durs = [];
  doc.durs.length = doc.cels.length;
  for (let i = 0; i < doc.durs.length; i++) doc.durs[i] = Math.max(0, doc.durs[i] | 0);
  // Etiquetas de animación: rangos de fotogramas con nombre (caminar, saltar…)
  doc.tags = sanitizeTags(doc.tags, doc.cels.length);
  doc.frames = compositeFrames(doc.cels, doc.layers, n);
  return doc;
}

export const TAG_COLORS = ['#8b6cff', '#ff6eb4', '#20c4b4', '#ffb020', '#4f8dff', '#ff5a5a'];

export function sanitizeTags(tags, nFrames) {
  if (!Array.isArray(tags)) return [];
  return tags.slice(0, 50).map((t, i) => {
    const from = Math.max(0, Math.min(nFrames - 1, t.from | 0));
    const to = Math.max(from, Math.min(nFrames - 1, t.to | 0));
    return { name: String(t.name || `Animación ${i + 1}`).slice(0, 30), from, to, color: /^#[0-9a-f]{6}$/i.test(t.color) ? t.color : TAG_COLORS[i % TAG_COLORS.length] };
  });
}
