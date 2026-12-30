/**
 * Persistencia (IndexedDB con caché en memoria; localStorage como respaldo).
 *
 * Claves:
 *   pxa:projects          → índice (metadatos) de proyectos de la galería
 *   pxa:project:<id>      → contenido serializado de cada proyecto
 *   pxa:session:draw|cbn  → trabajo en curso de cada modo (autoguardado)
 *   pxa:settings          → preferencias (tema, colores propios, etc.)
 */
import { rleEncode, rleDecode, intToHex, hexToInt, uid } from './utils.js';

const P = 'pxa:';

/*
 * Almacenamiento grande con IndexedDB.
 * localStorage solo admite unos 5 MB; IndexedDB permite cientos de MB, lo
 * necesario para animaciones largas con capas y audio. Para no complicar el
 * resto de la app, todo se carga al inicio en una caché en memoria: leer es
 * instantáneo (síncrono) y las escrituras se mandan a IndexedDB en segundo plano.
 * Si IndexedDB no está disponible, se sigue usando localStorage.
 */
const cache = new Map();       // clave → texto JSON
const pending = new Map();     // escrituras en cola (null = borrar)
let db = null;
let flushTimer = 0;
// Claves que se leen directamente de localStorage: no se migran a IndexedDB
const KEEP_IN_LOCAL = new Set(['theme', 'accent', 'stabilizer', 'pro', 'pro-code']);

function idbOpen() {
  return new Promise((res, rej) => {
    if (!('indexedDB' in window)) { rej(new Error('sin IndexedDB')); return; }
    const req = indexedDB.open('pixora', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
    req.onblocked = () => rej(new Error('IndexedDB bloqueado'));
  });
}

function idbReadAll(database) {
  return new Promise((res, rej) => {
    const out = [];
    const tx = database.transaction('kv', 'readonly');
    const req = tx.objectStore('kv').openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (c) { out.push([c.key, c.value]); c.continue(); } else res(out);
    };
    req.onerror = () => rej(req.error);
  });
}

function flush() {
  flushTimer = 0;
  if (!db || !pending.size) return;
  const tx = db.transaction('kv', 'readwrite');
  const store = tx.objectStore('kv');
  for (const [k, v] of pending) { if (v === null) store.delete(k); else store.put(v, k); }
  pending.clear();
  tx.onerror = () => console.warn('No se pudo guardar en IndexedDB', tx.error && tx.error.name);
}

function queue(key, value) {
  pending.set(key, value);
  if (!flushTimer) flushTimer = setTimeout(flush, 0);
}

/** Abre IndexedDB, carga todo en memoria y migra lo guardado en localStorage. */
export async function initStorage() {
  try {
    db = await idbOpen();
    for (const [k, v] of await idbReadAll(db)) cache.set(k, v);
    const migrate = [];
    for (let i = 0; i < localStorage.length; i++) {
      const lk = localStorage.key(i);
      if (!lk || !lk.startsWith(P)) continue;
      const k = lk.slice(P.length);
      if (KEEP_IN_LOCAL.has(k)) continue;
      if (!cache.has(k)) { cache.set(k, localStorage.getItem(lk)); queue(k, cache.get(k)); }
      migrate.push(lk);
    }
    flush();
    // Liberamos localStorage una vez copiado (se mantiene el tema)
    migrate.forEach((lk) => { try { localStorage.removeItem(lk); } catch { /* nada */ } });
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
    window.addEventListener('pagehide', flush);
  } catch (e) {
    console.warn('IndexedDB no disponible; se usa localStorage', e && e.message);
    db = null;
  }
}

export function storageBackend() { return db ? 'indexeddb' : 'localstorage'; }

export function loadJSON(key, fallback = null) {
  try {
    const raw = db ? cache.get(key) : localStorage.getItem(P + key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

/** Guarda un valor. Devuelve false si no hay espacio. */
export function saveJSON(key, value) {
  try {
    const str = JSON.stringify(value);
    if (db) { cache.set(key, str); queue(key, str); return true; }
    localStorage.setItem(P + key, str);
    return true;
  } catch (e) {
    console.warn('No se pudo guardar', key, e && e.name);
    return false;
  }
}

export function removeKey(key) {
  if (db) { cache.delete(key); queue(key, null); return; }
  try { localStorage.removeItem(P + key); } catch { /* sin acceso */ }
}

/** Bytes aproximados usados por la app. */
export function storageUsage() {
  let total = 0;
  if (db) { for (const [k, v] of cache) total += (k.length + (v ? v.length : 0)) * 2; return total; }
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
import { compositeInto, sanitizeTags } from './layers.js';

/** Color a texto: #rrggbb, o #rrggbbaa si es semitransparente. */
const colorToText = (c) => intToHex(c) + ((c >>> 24) < 255 ? (c >>> 24).toString(16).padStart(2, '0') : '');
function textToColor(t) {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(t);
  return m ? ((parseInt(m[2], 16) << 24) | parseInt(m[1], 16)) >>> 0 : hexToInt(t) || 0;
}

export function serializeDraw(doc) {
  const map = new Map();
  const palette = [];
  const enc = (px) => {
    const idx = new Int16Array(px.length);
    for (let i = 0; i < px.length; i++) {
      const c = px[i];
      if (c === 0) { idx[i] = -1; continue; }
      let k = map.get(c);
      if (k === undefined) { k = palette.length; map.set(c, k); palette.push(colorToText(c)); }
      idx[i] = k;
    }
    return rleEncode(idx);
  };
  const frames = doc.frames && doc.frames.length ? doc.frames : [doc.pixels];
  const multiLayer = Array.isArray(doc.layers) && Array.isArray(doc.cels) && (doc.layers.length > 1 || doc.layers.some((l) => (l.opacity !== undefined && l.opacity < 1) || !l.visible || l.ref || (l.blend && l.blend !== 'normal')));
  const out = {
    v: 3, type: 'draw', id: doc.id || null, name: doc.name || '',
    width: doc.width, height: doc.height,
    palette, data: enc(frames[0]),          // imagen combinada del 1.er fotograma (miniaturas)
  };
  if (multiLayer) {
    // Con varias capas guardamos cada cel; la imagen combinada se recalcula al abrir
    out.layers = doc.layers.map((l) => ({ name: l.name, visible: !!l.visible, ...(l.opacity !== undefined && l.opacity < 1 ? { opacity: +l.opacity.toFixed(3) } : {}), ...(l.blend && l.blend !== 'normal' ? { blend: l.blend } : {}), ...(l.ref ? { ref: true } : {}) }));
    out.cels = doc.cels.map((fc) => fc.map(enc));
  } else if (frames.length > 1) {
    out.frames = frames.map(enc);
  }
  if (Array.isArray(doc.layers) && doc.layers.length === 1 && doc.layers[0].name !== 'Capa 1') out.layers = [{ name: doc.layers[0].name, visible: true }];
  if (doc.durs && doc.durs.some((d) => d > 0)) out.durs = doc.durs.map((d) => d | 0);
  if (doc.tags && doc.tags.length) out.tags = doc.tags;
  if (doc.audioId) { out.audioId = doc.audioId; out.audioName = doc.audioName || ''; }
  if (doc.fps) out.fps = doc.fps;
  if (doc.ipal && doc.ipal.length) out.ipal = doc.ipal.map(intToHex);
  if (doc.tile) out.tile = { w: doc.tile.w, h: doc.tile.h };
  if (doc.loop) out.loop = doc.loop;
  if (doc.tl && doc.tl.steps.length) out.tl = doc.tl;   // grabación de speed art
  return out;
}

export function deserializeDraw(obj) {
  const w = obj.width | 0, h = obj.height | 0;
  if (w < 1 || h < 1 || w > 1024 || h > 1024) throw new Error('Tamaño de lienzo no válido');
  const pal = (obj.palette || []).map(textToColor);
  const dec = (data) => {
    const idx = rleDecode(data, w * h);
    const px = new Uint32Array(w * h);
    for (let i = 0; i < idx.length; i++) px[i] = idx[i] >= 0 ? (pal[idx[i]] || 0) : 0;
    return px;
  };
  let layers = null, cels = null;
  if (Array.isArray(obj.cels) && Array.isArray(obj.layers) && obj.layers.length) {
    layers = obj.layers.slice(0, 32).map((l, i) => ({ name: String(l && l.name || `Capa ${i + 1}`).slice(0, 40), visible: !(l && l.visible === false), opacity: l && l.opacity !== undefined ? Math.max(0, Math.min(1, +l.opacity || 0)) : 1, ...(l && typeof l.blend === 'string' ? { blend: l.blend } : {}), ref: !!(l && l.ref) }));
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
  const fps = Math.min(120, Math.max(1, obj.fps | 0 || 8));
  return {
    type: 'draw', id: obj.id || null, name: obj.name || '', width: w, height: h,
    pixels: frames[0], frames, layers, cels, durs, fps, loop: obj.loop === 'pingpong' ? 'pingpong' : 'loop',
    tags: sanitizeTags(obj.tags, frames.length),
    audioId: typeof obj.audioId === 'string' ? obj.audioId.slice(0, 40) : null,
    audioName: typeof obj.audioName === 'string' ? obj.audioName.slice(0, 80) : '',
    tl: sanitizeTimelapse(obj.tl),
    ipal: Array.isArray(obj.ipal) ? obj.ipal.slice(0, 256).map((hx) => hexToInt(hx)).filter((c) => c !== null) : null,
    tile: obj.tile && (obj.tile.w | 0) > 0 && (obj.tile.h | 0) > 0 ? { w: obj.tile.w | 0, h: obj.tile.h | 0 } : null,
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
