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

/** Combina las capas visibles de un fotograma en "out" (Uint32Array). */
export function compositeInto(out, frameCels, layers) {
  out.fill(0);
  for (let l = 0; l < layers.length; l++) {
    if (!layers[l].visible) continue;
    const cel = frameCels[l];
    const op = opacityOf(layers[l]);
    if (op <= 0) continue;
    if (op >= 1) {
      for (let i = 0; i < cel.length; i++) {
        const v = cel[i];
        if (v !== 0) out[i] = v;
      }
    } else {
      for (let i = 0; i < cel.length; i++) {
        const v = cel[i];
        if (v !== 0) out[i] = blendOver(out[i], v, op);
      }
    }
  }
  return out;
}

/** Imagen combinada de todos los fotogramas. */
export function compositeFrames(cels, layers, n) {
  return cels.map((fc) => compositeInto(new Uint32Array(n), fc, layers));
}

/** Color visible de un píxel (de abajo hacia arriba, respetando la opacidad). */
export function compositePixel(frameCels, layers, i) {
  let out = 0;
  for (let l = 0; l < layers.length; l++) {
    if (!layers[l].visible) continue;
    const v = frameCels[l][i];
    if (v === 0) continue;
    const op = opacityOf(layers[l]);
    out = op >= 1 ? v : blendOver(out, v, op);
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
  doc.layers.forEach((l) => { l.opacity = l.opacity === undefined ? 1 : Math.max(0, Math.min(1, +l.opacity || 0)); });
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
