/**
 * Capas: cada fotograma guarda un "cel" (array de píxeles) por capa.
 * La imagen visible de un fotograma es la combinación de sus capas visibles:
 * de abajo hacia arriba, cada píxel no transparente tapa al de debajo.
 */

/** Combina las capas visibles de un fotograma en "out" (Uint32Array). */
export function compositeInto(out, frameCels, layers) {
  out.fill(0);
  for (let l = 0; l < layers.length; l++) {
    if (!layers[l].visible) continue;
    const cel = frameCels[l];
    for (let i = 0; i < cel.length; i++) {
      const v = cel[i];
      if (v !== 0) out[i] = v;
    }
  }
  return out;
}

/** Imagen combinada de todos los fotogramas. */
export function compositeFrames(cels, layers, n) {
  return cels.map((fc) => compositeInto(new Uint32Array(n), fc, layers));
}

/** Color visible de un píxel (la capa visible más alta que no esté vacía). */
export function compositePixel(frameCels, layers, i) {
  for (let l = layers.length - 1; l >= 0; l--) {
    if (!layers[l].visible) continue;
    const v = frameCels[l][i];
    if (v !== 0) return v;
  }
  return 0;
}

/** Normaliza un documento de dibujo: crea capas a partir de fotogramas si no las tiene. */
export function ensureLayers(doc) {
  const n = doc.width * doc.height;
  if (!doc.frames || !doc.frames.length) doc.frames = [doc.pixels || new Uint32Array(n)];
  if (!Array.isArray(doc.layers) || !doc.layers.length || !Array.isArray(doc.cels) || doc.cels.length !== doc.frames.length) {
    doc.layers = [{ name: 'Capa 1', visible: true }];
    doc.cels = doc.frames.map((f) => [f.slice()]);
  }
  if (!Array.isArray(doc.durs)) doc.durs = [];
  doc.durs.length = doc.cels.length;
  for (let i = 0; i < doc.durs.length; i++) doc.durs[i] = Math.max(0, doc.durs[i] | 0);
  doc.frames = compositeFrames(doc.cels, doc.layers, n);
  return doc;
}
