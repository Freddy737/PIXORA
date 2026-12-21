/**
 * Persistencia en localStorage.
 *
 * Claves:
 *   pxa:projects          → índice (metadatos) de proyectos de la galería
 *   pxa:project:<id>      → contenido serializado de cada proyecto
 *   pxa:session:draw|cbn  → trabajo en curso de cada modo (autoguardado)
 *   pxa:settings          → preferencias (tema, colores propios, etc.)
 */
import { rleEncode, rleDecode, intToHex, hexToInt, uid } from './utils.js';

const P = 'pxa:';

export function loadJSON(key, fallback = null) {
  try {
    const raw = localStorage.getItem(P + key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

/** Guarda un valor. Devuelve false si no hay espacio (QuotaExceededError). */
export function saveJSON(key, value) {
  try {
    localStorage.setItem(P + key, JSON.stringify(value));
    return true;
  } catch (e) {
    console.warn('No se pudo guardar', key, e && e.name);
    return false;
  }
}

export function removeKey(key) {
  try { localStorage.removeItem(P + key); } catch { /* sin acceso */ }
}

/** Bytes aproximados usados por la app en localStorage. */
export function storageUsage() {
  let total = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(P)) total += (k.length + (localStorage.getItem(k) || '').length) * 2;
    }
  } catch { /* nada */ }
  return total;
}

/* ------------------------------------------------------------------
 * Serialización de documentos
 * ------------------------------------------------------------------ */

/**
 * Dibujo libre: los píxeles se guardan como índices a una paleta común + RLE.
 * Con animación, "frames" guarda cada fotograma; "data" mantiene el primero
 * para que los proyectos sigan siendo compatibles con versiones anteriores.
 */
import { sanitizeTimelapse } from './timelapse.js';
import { compositeInto } from './layers.js';

export function serializeDraw(doc) {
  const map = new Map();
  const palette = [];
  const enc = (px) => {
    const idx = new Int16Array(px.length);
    for (let i = 0; i < px.length; i++) {
      const c = px[i];
      if (c === 0) { idx[i] = -1; continue; }
      let k = map.get(c);
      if (k === undefined) { k = palette.length; map.set(c, k); palette.push(intToHex(c)); }
      idx[i] = k;
    }
    return rleEncode(idx);
  };
  const frames = doc.frames && doc.frames.length ? doc.frames : [doc.pixels];
  const multiLayer = Array.isArray(doc.layers) && doc.layers.length > 1 && Array.isArray(doc.cels);
  const out = {
    v: 3, type: 'draw', id: doc.id || null, name: doc.name || '',
    width: doc.width, height: doc.height,
    palette, data: enc(frames[0]),          // imagen combinada del 1.er fotograma (miniaturas)
  };
  if (multiLayer) {
    // Con varias capas guardamos cada cel; la imagen combinada se recalcula al abrir
    out.layers = doc.layers.map((l) => ({ name: l.name, visible: !!l.visible }));
    out.cels = doc.cels.map((fc) => fc.map(enc));
  } else if (frames.length > 1) {
    out.frames = frames.map(enc);
  }
  if (Array.isArray(doc.layers) && doc.layers.length === 1 && doc.layers[0].name !== 'Capa 1') out.layers = [{ name: doc.layers[0].name, visible: true }];
  if (doc.durs && doc.durs.some((d) => d > 0)) out.durs = doc.durs.map((d) => d | 0);
  if (doc.fps) out.fps = doc.fps;
  if (doc.loop) out.loop = doc.loop;
  if (doc.tl && doc.tl.steps.length) out.tl = doc.tl;   // grabación de speed art
  return out;
}

export function deserializeDraw(obj) {
  const w = obj.width | 0, h = obj.height | 0;
  if (w < 1 || h < 1 || w > 512 || h > 512) throw new Error('Tamaño de lienzo no válido');
  const pal = (obj.palette || []).map((hx) => hexToInt(hx) || 0);
  const dec = (data) => {
    const idx = rleDecode(data, w * h);
    const px = new Uint32Array(w * h);
    for (let i = 0; i < idx.length; i++) px[i] = idx[i] >= 0 ? (pal[idx[i]] || 0) : 0;
    return px;
  };
  let layers = null, cels = null;
  if (Array.isArray(obj.cels) && Array.isArray(obj.layers) && obj.layers.length) {
    layers = obj.layers.slice(0, 32).map((l, i) => ({ name: String(l && l.name || `Capa ${i + 1}`).slice(0, 40), visible: !(l && l.visible === false) }));
    cels = obj.cels.slice(0, 200).map((fc) => layers.map((_, l) => (fc && fc[l] ? dec(fc[l]) : new Uint32Array(w * h))));
  }
  const list = Array.isArray(obj.frames) && obj.frames.length ? obj.frames.slice(0, 200) : [obj.data];
  const frames = cels ? cels.map((fc) => compositeInto(new Uint32Array(w * h), fc, layers)) : list.map(dec);
  if (!cels) {
    const name = Array.isArray(obj.layers) && obj.layers[0] && obj.layers[0].name ? String(obj.layers[0].name).slice(0, 40) : 'Capa 1';
    layers = [{ name, visible: true }];
    cels = frames.map((f) => [f.slice()]);
  }
  const durs = frames.map((_, i) => (Array.isArray(obj.durs) ? Math.max(0, Math.min(10000, obj.durs[i] | 0)) : 0));
  const fps = Math.min(30, Math.max(1, obj.fps | 0 || 8));
  return {
    type: 'draw', id: obj.id || null, name: obj.name || '', width: w, height: h,
    pixels: frames[0], frames, layers, cels, durs, fps, loop: obj.loop === 'pingpong' ? 'pingpong' : 'loop',
    tl: sanitizeTimelapse(obj.tl),
  };
}

/** Color por número: paleta, solución (target) y progreso del usuario (painted). */
export function serializeCbn(doc) {
  return {
    v: 1, type: 'cbn', id: doc.id || null, name: doc.name || '',
    cols: doc.cols, rows: doc.rows,
    palette: doc.palette.map(intToHex),
    target: rleEncode(doc.target),
    painted: rleEncode(doc.painted),
    ...(doc.tl && doc.tl.steps.length ? { tl: doc.tl } : {}),
  };
}

export function deserializeCbn(obj) {
  const cols = obj.cols | 0, rows = obj.rows | 0;
  if (cols < 1 || rows < 1 || cols > 512 || rows > 512) throw new Error('Tamaño de plantilla no válido');
  const palette = (obj.palette || []).map((hx) => hexToInt(hx) || 0xff000000);
  if (!palette.length) throw new Error('La plantilla no tiene colores');
  const n = cols * rows;
  const clampIdx = (a) => { for (let i = 0; i < a.length; i++) if (a[i] >= palette.length || a[i] < -1) a[i] = -1; return a; };
  return {
    type: 'cbn', id: obj.id || null, name: obj.name || '', cols, rows, palette,
    target: clampIdx(rleDecode(obj.target, n)),
    painted: clampIdx(rleDecode(obj.painted, n)),
    tl: sanitizeTimelapse(obj.tl),
  };
}

export function deserializeAny(obj) {
  if (!obj || typeof obj !== 'object') throw new Error('Archivo no válido');
  if (obj.type === 'draw') return deserializeDraw(obj);
  if (obj.type === 'cbn') return deserializeCbn(obj);
  throw new Error('Tipo de proyecto desconocido');
}

/* ------------------------------------------------------------------
 * Galería de proyectos
 * ------------------------------------------------------------------ */
export const Projects = {
  list() {
    const arr = loadJSON('projects', []);
    return Array.isArray(arr) ? arr.sort((a, b) => b.updated - a.updated) : [];
  },

  get(id) {
    return loadJSON('project:' + id, null);
  },

  /**
   * Guarda (crea o actualiza) un proyecto serializado.
   * Devuelve el id o null si no hubo espacio.
   */
  save(serialized) {
    const id = serialized.id || uid();
    const body = { ...serialized, id };
    if (!saveJSON('project:' + id, body)) return null;
    const list = this.list().filter((p) => p.id !== id);
    const now = Date.now();
    const prev = this.list().find((p) => p.id === id);
    list.push({
      id, type: body.type, name: body.name,
      w: body.width || body.cols, h: body.height || body.rows,
      created: prev ? prev.created : now, updated: now,
    });
    if (!saveJSON('projects', list)) return null;
    return id;
  },

  rename(id, name) {
    const body = this.get(id);
    if (body) { body.name = name; saveJSON('project:' + id, body); }
    const list = this.list();
    const m = list.find((p) => p.id === id);
    if (m) { m.name = name; saveJSON('projects', list); }
  },

  remove(id) {
    removeKey('project:' + id);
    saveJSON('projects', this.list().filter((p) => p.id !== id));
  },

  exists(id) {
    return !!id && this.list().some((p) => p.id === id);
  },
};
